import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createMainClarifier } from "./pi-out-loud-ui/main-clarifier.ts";
import { captureReaderHotkey, hotkeyLabel, hotkeyNames, type ReaderHotkeys } from "./pi-out-loud-ui/hotkeys.ts";
import { chooseMenuItem, currentItem, useFloatingOnboarding, type Feedback } from "./pi-out-loud-ui/settings-panel.ts";
import { failureLog, installedLanguages, readRuntime, requireRuntime, setupRuntime, updateRuntime, type LocalRuntime } from "./pi-out-loud-ui/local-runtime.ts";
import { createPreferences, MAX_CAPTION_ROWS } from "./pi-out-loud-ui/preferences.ts";
import { showPronunciations, type DictionaryRequest, type Pronunciation } from "./pi-out-loud-ui/pronunciations.ts";
import { createReader, type ReaderSession, type ReaderSettings } from "./pi-out-loud-ui/reader.ts";
import { lastReply, replyChoices } from "./pi-out-loud-ui/speech-text.ts";

const PRACTICE_REPLY = `Remember the raccoon who approved your pull request? His name is kubectl, and he’s just been promoted to head of engineering.\n\nOn his first day, he canceled stand-up, raided the snack drawer, and tried to resolve a merge conflict by sitting on both branches.\n\nBoth branches are now protected. Nobody can get close enough to merge them.`;
const ASK_LABEL = "Ask about this";
type Voice = { id: string; label: string };

export default function (pi: ExtensionAPI) {
	const data = join(getAgentDir(), "pi-out-loud");
	const preferences = createPreferences(data);
	const dictionary = join(data, "pronunciations.sqlite3");
	// Shortcuts are registered once, when the extension loads. A saved change applies after /reload.
	const hotkeys = preferences.hotkeys();
	// Kokoro shortens and softens some opening syllables at 1.5×. Start at its natural pace.
	const session: ReaderSession = { speed: 1 };
	const reader = createReader({
		id: "pi-out-loud", data, dictionary, preferences, session,
		historyHotkey: hotkeys.history,
		clarifyInSession: createMainClarifier(pi),
		settingsMenu,
	});

	async function editHotkeys(ctx: ExtensionContext, signal: AbortSignal, inSettings = false) {
		const actions = ["latest", "history"] as const;
		let selected: keyof ReaderHotkeys | undefined;
		let feedback: Feedback | undefined;
		let saved: Feedback | undefined;
		while (!signal.aborted) {
			const bindings = preferences.hotkeys();
			const choice = await chooseMenuItem(ctx, signal, "Pi Out Loud · Hotkeys", actions.map((value) => ({
				value, label: `${hotkeyNames[value]} · ${hotkeyLabel(bindings[value])}`,
			})), { selected, feedback, action: "change", back: inSettings ? "back" : "close" });
			if (choice !== "latest" && choice !== "history") break;
			selected = choice;
			const binding = await captureReaderHotkey(ctx, bindings, choice, signal);
			if (!binding || signal.aborted) continue;
			const updated = { ...preferences.hotkeys(), [choice]: binding };
			if (updated.latest === updated.history) {
				feedback = { text: "That combo is already used by the other Pi Out Loud shortcut.", kind: "warning" };
				continue;
			}
			preferences.saveHotkeys(updated);
			feedback = saved = { text: `Saved ${hotkeyLabel(binding)}. Run /reload to activate it.` };
		}
		return saved;
	}

	async function openHotkeys(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || session.dialog || !requireRuntime(ctx, data)) return;
		reader.stop(ctx);
		const controller = new AbortController();
		session.dialog = controller;
		try {
			await editHotkeys(ctx, controller.signal);
		} catch {
			if (!controller.signal.aborted) ctx.ui.notify("Could not change Pi Out Loud hotkeys.", "warning");
		} finally {
			if (session.dialog === controller) session.dialog = undefined;
		}
	}

	async function listVoices(worker: LocalRuntime, signal: AbortSignal): Promise<Voice[]> {
		const { stdout } = await promisify(execFile)(worker.command, worker.args("--voices"), {
			env: worker.env, timeout: 5000, maxBuffer: 65536, signal,
		});
		return JSON.parse(stdout);
	}

	async function chooseVoice(ctx: ExtensionContext, worker: LocalRuntime, signal: AbortSignal, options: {
		current: string; rate: number; title?: string; back?: string; floating?: boolean;
	}) {
		const voices = await listVoices(worker, signal);
		if (!voices.length || signal.aborted) return;
		const selected = await chooseMenuItem(ctx, signal, options.title ?? "Choose a playback voice", voices.map((voice) => currentItem(voice.id, voice.label, options.current)), {
			selected: options.current,
			floating: options.floating,
			action: "save",
			back: options.back,
			preview(item, started, ended) {
				const child = spawn(worker.command, worker.args("--preview", item.value, String(options.rate)), {
					env: worker.env, stdio: ["ignore", "pipe", "pipe"],
				});
				const failure = failureLog(data, child, `preview ${item.value}`);
				const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
				let active = true;
				lines.on("line", (line) => {
					if (!active) return;
					try { if (JSON.parse(line).preview === "playing") started(); }
					catch { /* Ignore unexpected stdout from native libraries. */ }
				});
				const finish = (failed: boolean) => {
					if (!active) return;
					active = false;
					lines.close();
					if (failed) ctx.ui.notify(`Voice preview failed.${failure()}`, "warning");
					ended(failed);
				};
				child.once("error", () => finish(true));
				child.once("close", (code) => finish(code !== 0));
				return () => { active = false; lines.close(); child.kill(); };
			},
		});
		return voices.find((voice) => voice.id === selected);
	}

	async function pickVoice(ctx: ExtensionContext, requested: string) {
		if (ctx.mode !== "tui" || session.dialog) return;
		const worker = requireRuntime(ctx, data);
		if (!worker) return;
		const controller = new AbortController();
		const { signal } = controller;
		session.dialog = controller;
		try {
			let voice: Voice | undefined;
			if (requested) {
				voice = (await listVoices(worker, signal)).find((candidate) => candidate.id === requested);
				if (!voice) ctx.ui.notify("Voice unavailable. Use /out-loud voice to see the available voices.", "warning");
			} else {
				reader.stop(ctx);
				voice = await chooseVoice(ctx, worker, signal, { current: preferences.voice(worker), rate: session.speed, title: "Voice for future playback", back: "close" });
			}
			if (!voice || signal.aborted) return;
			preferences.saveVoice(voice.id);
			ctx.ui.notify(`${voice.label} selected for future playback.`, "info");
		} catch {
			if (!signal.aborted) ctx.ui.notify("Could not load or save the local voice selection.", "error");
		} finally {
			if (session.dialog === controller) session.dialog = undefined;
		}
	}

	function dictionaryRequest(worker: LocalRuntime, request: DictionaryRequest, signal: AbortSignal) {
		return new Promise<Pronunciation[]>((resolve, reject) => {
			const child = execFile(worker.command, worker.args("--pronunciations", dictionary), {
				env: worker.env, timeout: 5000, maxBuffer: 2 * 1024 * 1024, signal,
			}, (error, stdout) => {
				if (error) { reject(new Error("Could not access the local pronunciation database.")); return; }
				try {
					const result: { entries?: Pronunciation[]; error?: string } = JSON.parse(stdout);
					if (!result.entries) throw new Error(result.error ?? "Invalid response from the local pronunciation database.");
					resolve(result.entries);
				} catch (parseError) { reject(parseError); }
			});
			child.stdin?.on("error", () => {});
			child.stdin?.end(JSON.stringify(request), "utf8");
		});
	}

	async function manageDictionary(ctx: ExtensionContext, worker: LocalRuntime, signal: AbortSignal, inSettings = false) {
		try {
			await showPronunciations(ctx, (request) => dictionaryRequest(worker, request, signal), signal, inSettings);
		} catch {
			if (!signal.aborted) {
				const text = "Could not open the local pronunciation dictionary.";
				if (inSettings) return { text, kind: "warning" } as const;
				ctx.ui.notify(text, "warning");
			}
		}
	}

	async function openDictionary(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || session.dialog) return;
		const worker = requireRuntime(ctx, data);
		if (!worker) return;
		reader.stop(ctx);
		const controller = new AbortController();
		session.dialog = controller;
		try {
			await manageDictionary(ctx, worker, controller.signal);
		} finally {
			if (session.dialog === controller) session.dialog = undefined;
		}
	}

	async function pickReply(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || session.dialog) return;
		const choices = replyChoices(ctx);
		if (!choices.length) {
			ctx.ui.notify("No completed replies in this branch.", "info");
			return;
		}
		reader.stop(ctx);
		const controller = new AbortController();
		session.dialog = controller;
		try {
			const label = await ctx.ui.select("Pick a reply to read · newest first", choices.map((choice) => choice.label), { signal: controller.signal });
			const selected = choices.find((choice) => choice.label === label);
			if (selected && !controller.signal.aborted) reader.play(ctx, selected.text);
		} finally {
			if (session.dialog === controller) session.dialog = undefined;
		}
	}

	function startLatest(ctx: ExtensionContext, speedArg = "") {
		if (ctx.mode !== "tui" || session.dialog || (reader.playing && !speedArg)) return;
		if (speedArg) {
			const nextSpeed = Number(speedArg);
			if (!Number.isFinite(nextSpeed) || nextSpeed < 0.5 || nextSpeed > 2) {
				ctx.ui.notify("Use /out-loud with a speed between 0.5 and 2 (for example, /out-loud 2).", "warning");
				return;
			}
			session.speed = nextSpeed;
		}
		const reply = lastReply(ctx);
		if (!reply) {
			ctx.ui.notify("No completed assistant reply to read.", "info");
			return;
		}
		reader.stop(ctx);
		reader.play(ctx, reply);
	}

	async function offerTutorial(ctx: ExtensionContext, signal: AbortSignal, bindings: ReaderHotkeys, floating: boolean) {
		return await chooseMenuItem(ctx, signal, "Pi Out Loud · 30-second tour", [
			{ value: "play", label: "Play practice reply" },
			{ value: "skip", label: "Skip for now" },
		], { intro: [
			"This is a practice space. Nothing changes in your dictionary or chat.",
			"1. Space pauses and resumes. Esc exits the tour.",
			"2. While paused, use arrows to move or Shift+arrows to select.",
			"3. Press P to try ‘cube control’ for kubectl. Edits reset when you quit.",
			`4. Press ? to ${ASK_LABEL.toLowerCase()} with an offline sample answer.`,
			`Latest reply: ${hotkeyLabel(bindings.latest)} or /out-loud.`,
			`Past replies: ${hotkeyLabel(bindings.history)} or /out-loud pick.`,
			...(bindings.latest !== hotkeys.latest || bindings.history !== hotkeys.history ? ["Run /reload to activate your new shortcuts."] : []),
		], floating, action: "choose", back: "skip" }) === "play";
	}

	/** The paused reader's menu. Each choice updates `settings` for this playback and saves it for the next. */
	async function settingsMenu(ctx: ExtensionContext, worker: LocalRuntime, signal: AbortSignal, settings: ReaderSettings, onChange: () => void) {
		const chooseValue = (title: string, values: (string | number)[], current: string | number, label: (value: string) => string) =>
			chooseMenuItem(ctx, signal, title, values.map((value) => currentItem(String(value), label(String(value)), String(current))),
				{ selected: String(current), action: "save" });
		let selected: string | undefined;
		let feedback: Feedback | undefined;
		while (!signal.aborted) {
			const choice = await chooseMenuItem(ctx, signal, "Pi Out Loud · Settings", [
				{ value: "voice", label: `Voice · ${settings.voice}` },
				{ value: "speed", label: `Speed · ${settings.speed}×` },
				{ value: "dictionary", label: "Pronunciation dictionary" },
				{ value: "captions", label: `Caption lines · ${settings.captionRows}` },
				{ value: "hotkeys", label: "Hotkeys" },
			], { selected, feedback, action: "open", back: "close" });
			if (!choice || signal.aborted) break;
			selected = choice;
			feedback = undefined;
			try {
				switch (choice) {
					case "voice": {
						const next = await chooseVoice(ctx, worker, signal, { current: settings.voice, rate: settings.speed });
						if (!next || signal.aborted) break;
						preferences.saveVoice(next.id);
						settings.voice = next.id;
						feedback = { text: `Voice set to ${next.label}.` };
						break;
					}
					case "speed": {
						const rates = [...new Set([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, settings.speed])].sort((a, b) => a - b);
						const next = await chooseValue("Playback speed", rates, settings.speed, (value) => `${value}×`);
						if (!next || signal.aborted) break;
						session.speed = settings.speed = Number(next);
						onChange();
						feedback = { text: `Playback speed set to ${next}×.` };
						break;
					}
					case "captions": {
						const counts = Array.from({ length: MAX_CAPTION_ROWS }, (_, index) => index + 1);
						const next = await chooseValue("Maximum caption lines", counts, settings.captionRows, (value) => `${value} ${value === "1" ? "line" : "lines"}`);
						if (!next || signal.aborted) break;
						preferences.saveCaptionRows(Number(next));
						settings.captionRows = Number(next);
						feedback = { text: `Caption limit set to ${next} ${next === "1" ? "line" : "lines"}.` };
						break;
					}
					case "hotkeys": feedback = await editHotkeys(ctx, signal, true); break;
					case "dictionary": feedback = await manageDictionary(ctx, worker, signal, true); break;
				}
			} catch {
				feedback = { text: "Could not change that setting. Try again.", kind: "warning" };
			}
		}
	}

	pi.registerShortcut(hotkeys.latest, {
		description: "Read the last Pi reply (local speech)",
		handler: async (ctx) => startLatest(ctx),
	});
	pi.registerShortcut(hotkeys.history, {
		description: "Pick an earlier Pi reply to read (local speech)",
		handler: pickReply,
	});
	async function runSetup(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || session.dialog) return;
		const floating = useFloatingOnboarding();
		reader.stop(ctx);
		const controller = new AbortController();
		const { signal } = controller;
		session.dialog = controller;
		let practice = false;
		try {
			if (!await setupRuntime(ctx, data, signal, floating) || signal.aborted) return;
			const worker = requireRuntime(ctx, data);
			if (!worker) return;
			const voice = await chooseVoice(ctx, worker, signal, { current: preferences.voice(worker), rate: session.speed, title: "Pi Out Loud setup · Choose a voice", floating });
			if (signal.aborted) return;
			if (voice) preferences.saveVoice(voice.id);
			const bindings = preferences.hotkeys();
			let latest = bindings.latest;
			const choice = await chooseMenuItem(ctx, signal, "Pi Out Loud setup · Read-last-reply shortcut", [
				{ value: "keep", label: `Keep ${hotkeyLabel(latest)}` },
				{ value: "change", label: "Choose my own shortcut" },
			], { floating, intro: ["If the terminal intercepts your shortcut, /out-loud always works."], back: "keep current" });
			if (choice === "change" && !signal.aborted) {
				latest = await captureReaderHotkey(ctx, bindings, "latest", signal, floating) ?? latest;
				if (!signal.aborted) preferences.saveHotkeys({ ...bindings, latest });
			}
			if (signal.aborted) return;
			const reload = latest !== hotkeys.latest;
			practice = await offerTutorial(ctx, signal, { ...bindings, latest }, floating);
			if (!signal.aborted) ctx.ui.notify(reload
				? `Setup complete. Run /reload to activate ${hotkeyLabel(latest)}. Replay the tour with /out-loud tutorial.`
				: `Setup complete. Press ${hotkeyLabel(latest)} after a reply. Replay the tour with /out-loud tutorial.`, "info");
		} catch { if (!signal.aborted) ctx.ui.notify("Could not finish Pi Out Loud setup. Try /out-loud setup again.", "warning"); }
		finally { if (session.dialog === controller) session.dialog = undefined; }
		if (practice && !signal.aborted) reader.play(ctx, PRACTICE_REPLY, true, floating);
	}

	// Refreshes what a new Pi Out Loud version changed, with the languages already installed and none of setup's other screens.
	async function runUpdate(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || session.dialog) return;
		reader.stop(ctx);
		const controller = new AbortController();
		const { signal } = controller;
		session.dialog = controller;
		try {
			if (await updateRuntime(ctx, data, signal, useFloatingOnboarding()) && !signal.aborted) ctx.ui.notify("Pi Out Loud voices updated.", "info");
		} catch { if (!signal.aborted) ctx.ui.notify("Could not finish the Pi Out Loud update. Try /out-loud update again.", "warning"); }
		finally { if (session.dialog === controller) session.dialog = undefined; }
	}

	async function runTutorial(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || session.dialog || !requireRuntime(ctx, data)) return;
		const floating = useFloatingOnboarding();
		reader.stop(ctx);
		const controller = new AbortController();
		session.dialog = controller;
		let practice: boolean;
		try {
			practice = await offerTutorial(ctx, controller.signal, preferences.hotkeys(), floating);
		} finally { if (session.dialog === controller) session.dialog = undefined; }
		if (practice && !controller.signal.aborted) reader.play(ctx, PRACTICE_REPLY, true, floating);
	}

	const actions = [
		{ value: "pick", label: "pick", description: "Browse past replies" },
		{ value: "voice", label: "voice", description: "Choose or preview a voice" },
		{ value: "pronunciations", label: "pronunciations", description: "Manage the pronunciation dictionary" },
		{ value: "hotkeys", label: "hotkeys", description: "Change read-aloud shortcuts" },
		{ value: "tutorial", label: "tutorial", description: "Play the offline practice tour" },
		{ value: "setup", label: "setup", description: "Install local voices or change languages" },
		{ value: "update", label: "update", description: "Refresh or rebuild local voices, keeping your languages" },
	];
	pi.registerCommand("out-loud", {
		description: "Read the latest reply, or set up local voices on first use",
		getArgumentCompletions(prefix) {
			const items = actions.filter(({ value }) => value.startsWith(prefix));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" || session.dialog) return;
			const arg = args.trim();
			if (!arg) {
				if (readRuntime(data)) startLatest(ctx);
				// Voices that were installed but can no longer start need a rebuild, not onboarding.
				else if (installedLanguages(data).length) await runUpdate(ctx);
				else await runSetup(ctx);
			} else if (arg === "setup") await runSetup(ctx);
			else if (arg === "update") await runUpdate(ctx);
			else if (arg === "pick") await pickReply(ctx);
			else if (arg === "voice" || arg.startsWith("voice ")) await pickVoice(ctx, arg.slice(5).trim());
			else if (arg === "pronunciations") await openDictionary(ctx);
			else if (arg === "hotkeys") await openHotkeys(ctx);
			else if (arg === "tutorial") await runTutorial(ctx);
			else if (Number.isFinite(Number(arg))) startLatest(ctx, arg);
			else ctx.ui.notify("Use /out-loud, or type a space after it to see available actions.", "warning");
		},
	});
	pi.on("session_shutdown", (_event, ctx) => {
		session.dialog?.abort();
		reader.stop(ctx);
	});
}
