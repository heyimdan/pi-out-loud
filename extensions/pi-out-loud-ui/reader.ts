import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type KeyId, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";

import { showClarification, showLatestChat } from "./clarification.ts";
import { cleanMarkdown, formattedCaptions } from "./formatted-captions.ts";
import { failureLog, requireRuntime, type LocalRuntime } from "./local-runtime.ts";
import type { Clarify } from "./main-clarifier.ts";
import type { Preferences } from "./preferences.ts";
import { onboardingOverlay, panelWidth, readerPanel, type Feedback } from "./settings-panel.ts";
import { forSpeech } from "./speech-text.ts";

const PRACTICE_ANSWER = `This is a sample answer for the playground. No model was called.

Outside the tutorial, Ask about this sends your question to the Pi session you’re already in. You can read the answer here without losing your place.

Exit the reader to see the exchange at the end of chat.`;
const practiceOverlay = { ...onboardingOverlay, width: 92 };
const practicePausedHints = (space: "resume" | "replay") => `Arrows move · Shift+arrows select · P fix · ? ask · Space ${space} · Esc quit`;

export type ReaderSettings = { voice: string; speed: number; captionRows: number };

/** State the reader shares with the /out-loud commands. */
export type ReaderSession = {
	/** Playback speed for this Pi session. */
	speed: number;
	/** The open Pi Out Loud dialog. Only one is open at a time. */
	dialog?: AbortController;
};

export type ReaderHost = {
	/** Key for the caption widget and the status line. */
	id: string;
	data: string;
	dictionary: string;
	preferences: Preferences;
	session: ReaderSession;
	/** The reply picker's shortcut stays live while a reply plays. */
	historyHotkey: KeyId;
	clarifyInSession: Clarify;
	settingsMenu(ctx: ExtensionContext, worker: LocalRuntime, signal: AbortSignal, settings: ReaderSettings, onChange: () => void): Promise<void>;
};

type Captions = ReturnType<typeof formattedCaptions>;

/** One reply being read: its speech worker, where the voice and the cursor are, and what is on screen. */
type Playback = {
	ctx: ExtensionContext;
	reply: string;
	practice: boolean;
	floating: boolean;
	worker: LocalRuntime;
	child: ChildProcessWithoutNullStreams;
	settings: ReaderSettings;
	dictionary: string;
	words: string[];
	/** The word being spoken, or the cursor while paused. */
	current: number;
	spokenEnd: number;
	/** Where a Shift+arrow selection started. */
	anchor?: number;
	preferredColumn?: number;
	paused: boolean;
	/** The practice reply has played to its end and waits for a replay. */
	complete: boolean;
	/** A dialog owns the keyboard. */
	editing: boolean;
	saving: boolean;
	revealChat: boolean;
	layout?: Captions;
	render?: () => void;
	tui?: TUI;
	panel?: OverlayHandle;
	closePanel?: () => void;
	feedback?: Feedback;
	dialog?: AbortController;
	speedTimer?: ReturnType<typeof setTimeout>;
};

function editPracticePronunciation(ctx: ExtensionContext, signal: AbortSignal, title: string, placeholder: string) {
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const field = new Input({ prompt: "Say: ", placeholder, placeholderStyle: (text) => theme.fg("muted", text) });
		const cancel = () => done(undefined);
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) queueMicrotask(cancel);
		return {
			get focused() { return field.focused; },
			set focused(value: boolean) { field.focused = value; },
			capturesViewportInput: true,
			render(width) {
				return readerPanel(theme, width, title, field.render(panelWidth(width, true)), "Enter try it · Esc back", undefined, true);
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) cancel();
				else if (keys.matches(data, "tui.select.confirm")) done(field.getValue());
				else { field.handleInput(data); tui.requestRender(); }
			},
			invalidate() { field.invalidate(); },
			dispose() { signal.removeEventListener("abort", cancel); },
		};
	}, { overlay: true, overlayOptions: onboardingOverlay, blocked: { kind: "question", message: "Try a pronunciation" } });
}

export function createReader(host: ReaderHost) {
	const { id, preferences, session } = host;
	let player: ChildProcess | undefined;
	let staleNoticed = false;
	let removeControls: (() => void) | undefined;
	let restoreEditor: (() => void) | undefined;

	function clear(ctx: ExtensionContext) {
		removeControls?.();
		removeControls = undefined;
		restoreEditor?.();
		restoreEditor = undefined;
		ctx.ui.setWidget(id, undefined);
		ctx.ui.setStatus(id, undefined);
	}

	function stop(ctx: ExtensionContext) {
		const child = player;
		if (!child) return;
		player = undefined;
		child.kill();
		clear(ctx);
	}

	const live = (p: Playback) => player === p.child;
	const send = (p: Playback, message: unknown) => p.child.stdin.write(`${JSON.stringify(message)}\n`, "utf8");
	const selection = (p: Playback) => [Math.min(p.anchor ?? p.current, p.current), Math.max(p.anchor ?? p.current, p.current) + 1] as const;

	function moveCursor(p: Playback, next: number) {
		const word = Math.min(p.words.length - 1, Math.max(0, next));
		if (word !== p.current) p.complete = false;
		p.current = word;
		p.render?.();
	}

	function updateStatus(p: Playback) {
		if (!p.practice) p.ctx.ui.setStatus(id, `${p.paused ? "Paused" : "Reading"} · Kokoro ${p.settings.speed}×`);
	}

	function keyHints(p: Playback) {
		if (p.editing) return "";
		if (p.saving) return "Saving pronunciation… · Esc stop";
		if (p.practice) {
			if (!p.paused) return "Practice · Space pause · Esc quit tour";
			return practicePausedHints(p.complete ? "replay" : "resume");
		}
		if (!p.paused) return `Space pause · ↑/↓ speed ${p.settings.speed}× · Esc stop`;
		if (p.anchor !== undefined && p.anchor !== p.current) {
			return `? ask about this · P fix pronunciation · Shift+arrows adjust · Arrows clear selection · M menu · Space resume · Esc stop`;
		}
		return `? ask about this · ←/→ word · ↑/↓ line · Shift+arrows select · P fix word · M menu · Space resume · Esc stop`;
	}

	// The draft stays in the editor, hidden, while captions take its place above the prompt.
	function hideEditor(ctx: ExtensionContext) {
		const previous = ctx.ui.getEditorComponent();
		const playbackEditor: NonNullable<typeof previous> = (tui, theme, keys) => {
			const editor = previous?.(tui, theme, keys) ?? new CustomEditor(tui, theme, keys);
			editor.render = () => [];
			return editor;
		};
		ctx.ui.setEditorComponent(playbackEditor);
		restoreEditor = () => {
			if (ctx.ui.getEditorComponent() === playbackEditor) ctx.ui.setEditorComponent(previous);
		};
	}

	function showCaptions(p: Playback, captions: Captions) {
		p.ctx.ui.setWidget(id, (tui, theme) => {
			p.tui = tui;
			p.render = () => tui.requestRender();
			return {
				render(width) {
					const [start, end] = p.paused ? selection(p) : [p.current, p.spokenEnd];
					const rowsThatFit = Math.max(1, tui.terminal.rows - 6);
					const lines = captions.render(width, Math.min(p.settings.captionRows, rowsThatFit), p.current, start, end);
					const hints = keyHints(p);
					return hints ? ["", ...lines, "", ...wrapTextWithAnsi(theme.fg("muted", ` ${hints}`), width)] : ["", ...lines];
				},
				invalidate() { captions.invalidate(); },
			};
		});
	}

	function showPracticePanel(p: Playback) {
		const { ctx, floating } = p;
		void ctx.ui.custom<void>((tui, theme, _keys, done) => {
			p.closePanel = done;
			p.render = () => tui.requestRender();
			return {
				capturesViewportInput: true,
				render(width) {
					const [start, end] = p.paused ? selection(p) : [p.current, p.spokenEnd];
					const inner = panelWidth(width, floating);
					// Reserve the paused controls' height even while reading, so pausing
					// cannot move the panel or change the number of visible caption lines.
					const hintRows = wrapTextWithAnsi(practicePausedHints("resume"), inner).length;
					const overhead = hintRows + (p.feedback ? 6 : 4);
					const rows = Math.max(1, Math.min(p.settings.captionRows, tui.terminal.rows - overhead));
					const lines = p.layout?.render(inner, rows, p.current, start, end) ?? [theme.fg("muted", "Preparing practice reply…")];
					return readerPanel(theme, width, "Pi Out Loud · Practice reply", lines, keyHints(p), p.feedback, floating, hintRows);
				},
				handleInput(data) { onKey(p, data); },
				invalidate() { p.layout?.invalidate(); },
				dispose() { if (live(p)) stop(ctx); },
			};
		}, { overlay: floating, overlayOptions: practiceOverlay, onHandle: (handle) => { p.panel = handle; } }).catch(() => {
			if (live(p)) stop(ctx);
			ctx.ui.notify("Could not open the practice reader.", "warning");
		});
	}

	// The worker reports the words it will read, then each word as it is spoken (JSONL on stdout).
	function onWorkerEvent(p: Playback, line: string) {
		if (!live(p)) return;
		const { ctx, practice } = p;
		let event: { document?: unknown; word?: number; end?: number; saved?: number; saveError?: string; practiceComplete?: boolean };
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		if (!event || typeof event !== "object") return;
		if (Array.isArray(event.document) && event.document.every((word) => typeof word === "string")) {
			p.words = event.document.map((word) => replaceControlCharacters(stripTerminalSequences(word)));
			p.layout = formattedCaptions(p.reply, p.words);
			if (!practice) showCaptions(p, p.layout);
		} else if (typeof event.saved === "number") {
			p.saving = false;
			p.anchor = undefined;
			moveCursor(p, event.saved);
			if (practice) p.feedback = { text: "Space to hear it. This edit resets when you quit the tour." };
			else ctx.ui.notify("Pronunciation saved locally. Space to hear it.", "info");
		} else if (typeof event.saveError === "string") {
			p.saving = false;
			if (practice) p.feedback = { text: event.saveError, kind: "warning" };
			else ctx.ui.notify(event.saveError, "warning");
		} else if (practice && event.practiceComplete) {
			clearTimeout(p.speedTimer);
			p.paused = p.complete = true;
			p.anchor = undefined;
			p.preferredColumn = undefined;
			p.current = Math.max(0, p.words.length - 1);
			p.feedback = { text: "Practice complete. Press Esc to return to Pi.", kind: "muted" };
		} else if (!p.paused && typeof event.word === "number") {
			p.current = event.word;
			p.spokenEnd = event.end ?? p.current + 1;
		}
		p.render?.();
	}

	function setPaused(p: Playback, next: boolean) {
		clearTimeout(p.speedTimer);
		p.paused = next;
		p.feedback = undefined;
		if (next) {
			send(p, "pause");
		} else {
			p.anchor = undefined;
			p.preferredColumn = undefined;
			if (p.complete) p.current = 0;
			p.complete = false;
			p.spokenEnd = p.current + 1;
			send(p, { resume: p.current, voice: p.settings.voice, speed: p.settings.speed });
		}
		updateStatus(p);
		p.render?.();
	}

	function bumpSpeed(p: Playback, direction: 1 | -1) {
		const next = Math.max(0.5, Math.min(2, p.settings.speed + direction * 0.25));
		if (next === p.settings.speed) return;
		p.settings.speed = next;
		if (!p.practice) session.speed = next;
		updateStatus(p);
		p.render?.();
		// Coalesce quick taps so they don't queue several locally synthesized clips.
		clearTimeout(p.speedTimer);
		p.speedTimer = setTimeout(() => {
			if (live(p) && !p.paused) send(p, { restart: p.current, speed: p.settings.speed });
		}, 100);
	}

	// Every dialog hides the practice panel and takes the keyboard; this hands both back.
	function closeDialog(p: Playback) {
		p.editing = false;
		if (!live(p)) return;
		p.panel?.setHidden(false);
		p.panel?.focus();
		p.render?.();
	}

	async function openSettings(p: Playback) {
		if (session.dialog || !p.paused) return;
		const controller = new AbortController();
		session.dialog = p.dialog = controller;
		p.editing = true;
		p.render?.();
		try {
			// Stopping the reader aborts this signal, so the menu never outlives its playback.
			await host.settingsMenu(p.ctx, p.worker, controller.signal, p.settings, () => updateStatus(p));
		} finally {
			if (session.dialog === controller) session.dialog = undefined;
			p.dialog = undefined;
			if (live(p)) updateStatus(p);
			closeDialog(p);
		}
	}

	function playExplanation(p: Playback, text: string, finished: () => void) {
		const audio = spawn(p.worker.command, p.worker.args(String(p.settings.speed), p.dictionary, p.settings.voice), {
			env: p.worker.env,
			stdio: ["pipe", "ignore", "pipe"],
		});
		const failure = failureLog(host.data, audio, "explanation playback");
		let active = true;
		const done = (failed: boolean) => {
			if (!active) return;
			active = false;
			if (failed) p.ctx.ui.notify(`Could not play the explanation locally.${failure()}`, "warning");
			finished();
		};
		audio.once("error", () => done(true));
		audio.once("close", (code) => done(code !== 0));
		audio.stdin.on("error", () => {});
		audio.stdin.write(`${JSON.stringify(text)}\n`, "utf8");
		return () => { active = false; audio.kill(); };
	}

	async function askAboutSelection(p: Playback) {
		if (session.dialog) return;
		const { ctx, practice, words } = p;
		const [start, end] = selection(p);
		const selected = words.slice(start, end).join(" ");
		if (selected.length > 1600) {
			ctx.ui.notify("Select a shorter excerpt (up to 1,600 characters). Nothing was sent.", "warning");
			return;
		}
		const controller = new AbortController();
		session.dialog = controller;
		if (practice) p.dialog = controller;
		p.editing = true;
		p.panel?.setHidden(true);
		p.render?.();
		try {
			const answer = practice ? async () => PRACTICE_ANSWER : host.clarifyInSession;
			const appended = await showClarification(ctx, selected, controller.signal, answer, forSpeech,
				(text, finished) => playExplanation(p, text, finished), practice, !practice || p.floating);
			if (appended) {
				if (live(p)) p.revealChat = true;
				else if (p.tui) showLatestChat(p.tui);
			}
		} catch {
			if (!controller.signal.aborted && live(p)) ctx.ui.notify("Could not open the question.", "warning");
		} finally {
			if (session.dialog === controller) session.dialog = undefined;
			if (p.dialog === controller) p.dialog = undefined;
			closeDialog(p);
		}
	}

	async function fixPronunciation(p: Playback) {
		const { ctx, practice } = p;
		const [start, end] = selection(p);
		if (end - start > 16) {
			ctx.ui.notify("Select up to 16 words per pronunciation.", "warning");
			return;
		}
		const source = truncateToWidth(p.words.slice(start, end).join(" "), 45);
		const title = `${practice ? "Practice only · " : ""}How should Kokoro say “${source}”?`;
		const placeholder = "Type a phonetic spelling or an expansion";
		const controller = practice ? new AbortController() : undefined;
		if (controller) p.dialog = controller;
		p.editing = true;
		p.panel?.setHidden(true);
		p.render?.();
		try {
			const value = controller && p.floating
				? await editPracticePronunciation(ctx, controller.signal, title, placeholder)
				: await ctx.ui.input(title, placeholder, { signal: controller?.signal });
			const spoken = value?.trim();
			if (spoken && live(p)) {
				p.saving = true;
				send(p, { pronunciation: { start, end, spoken } });
			}
		} catch {
			if (live(p)) ctx.ui.notify("Could not open the pronunciation editor.", "warning");
		} finally {
			if (p.dialog === controller) p.dialog = undefined;
			closeDialog(p);
		}
	}

	function moveSelection(p: Playback, data: string) {
		const direction = (["left", "right", "up", "down"] as const).find((key) => matchesKey(data, key) || matchesKey(data, `shift+${key}`));
		if (!direction) return;
		p.anchor = matchesKey(data, `shift+${direction}`) ? p.anchor ?? p.current : undefined;
		if (direction === "left" || direction === "right") {
			p.preferredColumn = undefined;
			moveCursor(p, p.current + (direction === "left" ? -1 : 1));
		} else {
			const next = p.layout?.adjacentWord(p.current, direction === "up" ? -1 : 1, p.preferredColumn);
			if (next) p.preferredColumn = next.column;
			moveCursor(p, next?.word ?? p.current);
		}
	}

	function onKey(p: Playback, data: string) {
		if (!live(p) || p.editing) return;
		const { ctx, practice, paused } = p;
		const hasWords = p.words.length > 0;
		if (matchesKey(data, "escape") || ((!paused || practice) && matchesKey(data, "ctrl+c"))) {
			stop(ctx);
		} else if (matchesKey(data, "space")) {
			if (!p.saving) setPaused(p, !paused);
		} else if (!paused && matchesKey(data, "up")) {
			bumpSpeed(p, 1);
		} else if (!paused && matchesKey(data, "down")) {
			bumpSpeed(p, -1);
		} else if (paused && !practice && matchesKey(data, "m")) {
			if (!p.saving) void openSettings(p).catch(() => ctx.ui.notify("Could not open Pi Out Loud settings.", "warning"));
		} else if (paused && hasWords && (matchesKey(data, "?") || matchesKey(data, "shift+/") || matchesKey(data, "shift+?"))) {
			if (!p.saving) void askAboutSelection(p);
		} else if (paused && hasWords && matchesKey(data, "p")) {
			if (!p.saving) void fixPronunciation(p);
		} else if (!practice && matchesKey(data, host.historyHotkey)) {
			return;
		} else if (paused && hasWords && !p.saving) {
			moveSelection(p, data);
		}
		// During reading and pause, only reader controls are active. Dedicated
		// dialogs get their own input; the main draft cannot be edited or sent.
		return { consume: true };
	}

	function play(ctx: ExtensionContext, reply: string, practice = false, floating = false) {
		const worker = requireRuntime(ctx, host.data);
		if (!worker) return;
		const speech = forSpeech(cleanMarkdown(reply));
		if (!speech) {
			ctx.ui.notify("No speakable text in that reply.", "info");
			return;
		}
		// An older runtime still plays. Say once per session that this version has newer pins.
		if (worker.stale && !staleNoticed) {
			staleNoticed = true;
			ctx.ui.notify("Pi Out Loud voices need an update. Run /out-loud update.", "info");
		}
		const settings: ReaderSettings = {
			voice: preferences.voice(worker),
			speed: session.speed,
			captionRows: preferences.captionRows(),
		};
		const dictionary = practice ? ":memory:" : host.dictionary;
		// Fail closed if the sandbox cannot start. Reply text travels only via stdin.
		const child = spawn(worker.command, worker.args(String(settings.speed), dictionary, settings.voice, ...(practice ? ["--practice"] : [])), {
			env: worker.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const failure = failureLog(host.data, child, "playback");
		const p: Playback = {
			ctx, reply, practice, floating, worker, child, settings, dictionary,
			words: [], current: 0, spokenEnd: 1,
			paused: false, complete: false, editing: false, saving: false, revealChat: false,
			// Show the practice text at its final size before the worker sends timings.
			layout: practice ? formattedCaptions(reply, []) : undefined,
		};
		player = child;
		if (!practice) hideEditor(ctx);
		updateStatus(p);
		createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => onWorkerEvent(p, line));
		const finish = (failed: boolean) => {
			if (!live(p)) return;
			player = undefined;
			clear(ctx);
			if (failed) ctx.ui.notify(`Local Kokoro playback failed; no cloud fallback is configured.${worker.stale ? " Run /out-loud update." : ""}${failure()}`, "error");
		};
		child.once("error", () => finish(true));
		child.once("close", (code) => finish(code !== 0));
		// Avoid unhandled EPIPE on cancellation or startup failure.
		child.stdin.on("error", () => {});
		const unsubscribe = practice ? undefined : ctx.ui.onTerminalInput((data) => onKey(p, data));
		removeControls = () => {
			clearTimeout(p.speedTimer);
			p.dialog?.abort();
			unsubscribe?.();
			p.closePanel?.();
			if (p.revealChat && p.tui) showLatestChat(p.tui);
		};
		if (practice) showPracticePanel(p);
		send(p, speech);
	}

	return {
		play,
		stop,
		/** A reply is being read or is paused. */
		get playing() { return player !== undefined; },
	};
}
