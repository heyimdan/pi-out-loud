import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi, type OverlayOptions, type SelectItem } from "@earendil-works/pi-tui";

export type Feedback = { text: string; kind?: "warning" | "muted" };

export const onboardingOverlay = { anchor: "center", width: 74, margin: 1 } satisfies OverlayOptions;

export function useFloatingOnboarding() {
	return process.stdout.isTTY && process.stdout.rows >= 22 && process.stdout.columns >= 58;
}

export function panelWidth(width: number, floating = false) { return Math.max(1, width - (floating ? 4 : 2)); }

export function readerPanel(theme: Theme, width: number, title: string, body: string[], hints: string, feedback?: Feedback, floating = false, minHintRows = 0) {
	const inner = panelWidth(width, floating);
	const border = theme.fg("border", "─".repeat(width));
	const hintLines = wrapTextWithAnsi(theme.fg("muted", hints), inner);
	while (hintLines.length < minHintRows) hintLines.push("");
	const lines = [
		truncateToWidth(theme.fg("accent", theme.bold(title)), inner),
		...body,
		...(feedback ? wrapTextWithAnsi(theme.fg(feedback.kind ?? "success", feedback.text), inner) : []),
		...hintLines,
	];
	if (!floating || width < 5) return [border, ...lines.map((line) => width >= 3 ? ` ${line}` : line), border];
	const edge = (text: string) => theme.fg("border", text);
	const rule = "─".repeat(width - 2);
	return [edge(`╭${rule}╮`), ...lines.map((line) => {
		const text = truncateToWidth(line, inner);
		const padding = " ".repeat(Math.max(0, width - 3 - visibleWidth(text)));
		return edge("│") + theme.bg("customMessageBg", ` ${text}${padding}`) + edge("│");
	}), edge(`╰${rule}╯`)];
}

export function readerListTheme(theme: Theme) {
	return {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.fg("accent", text),
		description: (text: string) => theme.fg("muted", text),
		scrollInfo: (text: string) => theme.fg("muted", text),
		noMatch: (text: string) => theme.fg("muted", text),
	};
}

export const currentItem = (value: string, label: string, current: string): SelectItem => ({
	value, label: value === current ? `${label} (current)` : label,
});

type PreviewState = { label: string; state: "loading" | "playing" | "failed" };

type MenuOptions = {
	intro?: string[];
	floating?: boolean;
	blockedKind?: "question" | "permission";
	selected?: string;
	action?: string;
	back?: string;
	feedback?: Feedback;
	preview?: (item: SelectItem, started: () => void, ended: (failed: boolean) => void) => () => void;
};

export async function chooseMenuItem(ctx: ExtensionContext, signal: AbortSignal, title: string, items: SelectItem[], options: MenuOptions = {}) {
	if (signal.aborted || !items.length) return;
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		let sample: PreviewState | undefined;
		let stopAudio: (() => void) | undefined;
		let spin = 0;
		let spinner: ReturnType<typeof setInterval> | undefined;
		const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
		let rowLimit = 0;
		let list: SelectList | undefined;
		const cancel = () => done(undefined);
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) queueMicrotask(cancel);
		function stopSpinner() {
			clearInterval(spinner);
			spinner = undefined;
		}
		function silence() {
			stopSpinner();
			stopAudio?.();
			stopAudio = undefined;
			sample = undefined;
		}
		return {
			capturesViewportInput: true,
			render(width) {
				const rows = Math.min(7, Math.max(1, tui.terminal.rows - 15));
				if (!list || rowLimit !== rows) {
					const selected = list?.getSelectedItem()?.value ?? options.selected;
					rowLimit = rows;
					list = new SelectList(items, rows, readerListTheme(theme));
					list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === selected)));
					list.onSelectionChange = silence;
					list.onSelect = (item) => done(item.value);
					list.onCancel = cancel;
				}
				const hints = ["↑/↓ browse", options.preview ? "Space preview/stop" : "", `Enter ${options.action ?? "choose"}`, `Esc ${options.back ?? "back"}`].filter(Boolean).join(" · ");
				const inner = panelWidth(width, options.floating);
				const intro = options.intro?.flatMap((line) => wrapTextWithAnsi(theme.fg("muted", line), inner)) ?? [];
				const lines = list.render(inner);
				if (options.preview) {
					// Reuse SelectList's position row, and reserve it even if every voice fits.
					if (items.length <= rowLimit) lines.push("");
					if (sample) {
						const text = sample.state === "loading" ? `${frames[spin]} Loading preview…`
							: sample.state === "playing" ? `♪ Previewing ${sample.label}` : "Voice preview failed. No cloud fallback.";
						lines[lines.length - 1] = truncateToWidth(theme.fg(sample.state === "failed" ? "warning" : "muted", `  ${text}`), inner);
					}
				}
				return readerPanel(theme, width, title, [...intro, ...lines], hints, options.feedback, options.floating);
			},
			handleInput(data) {
				if (options.preview && matchesKey(data, "space")) {
					const item = list?.getSelectedItem();
					if (stopAudio) silence();
					else if (item) {
						const current: PreviewState = { label: item.label, state: "loading" };
						sample = current;
						spin = 0;
						spinner = setInterval(() => {
							spin = (spin + 1) % frames.length;
							tui.requestRender();
						}, 100);
						stopAudio = options.preview(item, () => {
							if (sample !== current) return;
							stopSpinner();
							current.state = "playing";
							tui.requestRender();
						}, (failed) => {
							if (sample !== current) return;
							stopSpinner();
							stopAudio = undefined;
							if (failed) current.state = "failed";
							else sample = undefined;
							tui.requestRender();
						});
					}
				} else if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
					cancel();
					return;
				} else list?.handleInput(data);
				tui.requestRender();
			},
			invalidate() { list?.invalidate(); },
			dispose() { signal.removeEventListener("abort", cancel); silence(); },
		};
	}, { overlay: options.floating, overlayOptions: onboardingOverlay, blocked: { kind: options.blockedKind ?? "question", message: title } });
}
