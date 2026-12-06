import { getMarkdownTheme, getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, Markdown, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import { cleanMarkdown } from "./formatted-captions.ts";
import { clarificationPrompt, ClarificationError, NO_MODEL, sessionModel, type Clarify } from "./main-clarifier.ts";

type LocalAudio = (text: string, finished: () => void) => () => void;

export function showLatestChat(tui: TUI) {
	// In fullscreen Pi owns the viewport; regular mode uses terminal scrollback.
	if ("scrollToBottom" in tui && typeof tui.scrollToBottom === "function") tui.scrollToBottom();
}

function questionKey(data: string) {
	return matchesKey(data, "?") || matchesKey(data, "shift+/") || matchesKey(data, "shift+?");
}

export async function showClarification(
	ctx: ExtensionContext,
	selection: string,
	lifetime: AbortSignal,
	clarify: Clarify,
	toSpeech: (text: string) => string,
	play: LocalAudio,
	practice = false,
	floating = true,
) {
	if (!practice && !sessionModel(ctx)) {
		ctx.ui.notify(NO_MODEL, "warning");
		return false;
	}
	if (!practice && (!ctx.isIdle() || ctx.hasPendingMessages())) {
		ctx.ui.notify("Pi is busy. Wait for the current turn, then ask again.", "warning");
		return false;
	}
	const selected = truncateToWidth(replaceControlCharacters(selection), 65);
	const title = `Ask about “${selected}”`;

	if (lifetime.aborted) return false;
	return ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
		const controller = new AbortController();
		const editor = new Editor(tui, { borderColor: (text) => theme.fg("borderMuted", text), selectList: getSelectListTheme() });
		const thread: { question: string; answer: Markdown }[] = [];
		let focused = false;
		let composing = true;
		let waiting = false;
		let submitted = false;
		let answer = "";
		let status = "";
		let error = false;
		let offsetFromEnd = 0;
		let stopAudio: (() => void) | undefined;
		const close = () => done(!practice && submitted);
		lifetime.addEventListener("abort", close, { once: true });

		function silence() {
			stopAudio?.();
			stopAudio = undefined;
		}

		function compose(next: boolean) {
			composing = next;
			editor.focused = focused && composing;
			if (next) {
				silence();
				status = "";
				error = false;
				offsetFromEnd = 0;
			}
		}

		editor.onSubmit = (input) => {
			const followUp = thread.length > 0;
			const question = cleanMarkdown(input).trim() || (followUp ? "" : "Explain the selected text in simpler terms.");
			if (!question || question.length > 500) {
				status = question ? "Keep the question under 500 characters." : "Type a follow-up question first.";
				error = true;
				editor.setText(input);
				tui.requestRender();
				return;
			}
			compose(false);
			waiting = submitted = true;
			error = false;
			offsetFromEnd = 0;
			status = practice ? "Opening the sample answer…" : "Waiting for Pi… Esc returns to the highlight; Pi can finish in chat.";
			tui.requestRender();
			void clarify(ctx, clarificationPrompt(selection, question, followUp), controller.signal).then((result) => {
				if (controller.signal.aborted) return;
				const text = cleanMarkdown(result).trim();
				if (text) {
					answer = text;
					thread.push({ question, answer: new Markdown(text, 0, 0, getMarkdownTheme()) });
					status = "";
				} else {
					status = "The model returned no explanation.";
					error = true;
				}
			}).catch((reason) => {
				if (controller.signal.aborted) return;
				status = reason instanceof ClarificationError ? reason.message : "Could not answer your question. Try again.";
				error = true;
			}).finally(() => {
				if (controller.signal.aborted) return;
				waiting = false;
				if (error) editor.setText(input);
				tui.requestRender();
			});
		};

		return {
			get focused() { return focused; },
			set focused(value: boolean) { focused = value; editor.focused = value && composing; },
			capturesViewportInput: true,
			render(width) {
				const framed = width >= 8 && tui.terminal.rows >= 12;
				const inner = framed ? width - 4 : width;
				const footer = (hints: string) => wrapTextWithAnsi(theme.fg("muted", hints), inner);
				const input = composing ? editor.render(inner) : [];
				const context = practice ? footer("Practice answer · No model request or chat change")
					: composing ? footer("Submits a turn to this Pi session and saves the exchange in chat.") : [];
				const info = status ? wrapTextWithAnsi(theme.fg(error ? "warning" : "muted", status), inner) : [];
				const history = thread.flatMap(({ question, answer }, index) => [
					...(index ? [""] : []), ...wrapTextWithAnsi(theme.fg("accent", `Q: ${question}`), inner), ...answer.render(inner),
				]);
				const back = composing && thread.length ? "Esc back to answers" : "Esc back to highlight";
				const hints = composing
					? [thread.length ? "Enter ask" : "Enter ask · Blank Enter simplifies", back]
					: [answer && !waiting ? (stopAudio ? "Space stop audio" : "Space listen") : "", !waiting ? (thread.length ? "? follow-up" : "? try again") : "", back];
				const hintsWithoutScroll = footer(hints.filter(Boolean).join(" · "));
				const room = Math.max(1, Math.min(12, tui.terminal.rows - (framed ? 4 : 2) - input.length - context.length - info.length - hintsWithoutScroll.length));
				const scrollable = !composing && history.length > room;
				if (scrollable) hints.splice(hints.length - 1, 0, "↑/↓ scroll");
				const hintLines = scrollable ? footer(hints.filter(Boolean).join(" · ")) : hintsWithoutScroll;
				const available = Math.max(1, room - (hintLines.length - hintsWithoutScroll.length));
				offsetFromEnd = Math.max(0, Math.min(offsetFromEnd, history.length - available));
				const end = history.length - offsetFromEnd;
				const lines = [truncateToWidth(theme.bold(title), inner), ...context, ...history.slice(Math.max(0, end - available), end), ...info, ...input, ...hintLines];
				if (!framed) return lines;
				const border = (s: string) => theme.fg("border", s);
				const rule = "─".repeat(width - 2);
				return [border(`╭${rule}╮`), ...lines.map((line) => {
					const padding = " ".repeat(Math.max(0, width - 3 - visibleWidth(line)));
					return border("│") + theme.bg("customMessageBg", ` ${line}${padding}`) + border("│");
				}), border(`╰${rule}╯`)];
			},
			handleInput(data) {
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
					if (!composing || !thread.length) { close(); return; }
					editor.setText("");
					compose(false);
					status = "";
					error = false;
				} else if (composing) editor.handleInput(data);
				else if (!waiting && questionKey(data)) compose(true);
				else if (matchesKey(data, "space") && answer && !waiting) {
					if (stopAudio) silence();
					else stopAudio = play(toSpeech(answer), () => {
						stopAudio = undefined;
						if (!controller.signal.aborted) tui.requestRender();
					});
				} else if (matchesKey(data, "up")) offsetFromEnd++;
				else if (matchesKey(data, "down")) offsetFromEnd--;
				else return;
				tui.requestRender();
			},
			invalidate() { editor.invalidate(); for (const turn of thread) turn.answer.invalidate(); },
			dispose() {
				controller.abort();
				lifetime.removeEventListener("abort", close);
				silence();
			},
		};
	}, { overlay: floating, overlayOptions: { anchor: "center", width: 74, margin: { left: 1, right: 1 } } });
}
