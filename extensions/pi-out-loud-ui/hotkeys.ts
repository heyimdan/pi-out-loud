import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { onboardingOverlay, panelWidth, readerPanel } from "./settings-panel.ts";

export type ReaderHotkeys = { latest: KeyId; history: KeyId };
export const DEFAULT_HOTKEYS: ReaderHotkeys = { latest: "shift+ctrl+r", history: "shift+ctrl+l" };
const modifiers = ["shift", "ctrl", "alt", "super"];
export const hotkeyNames = { latest: "Read last reply", history: "Pick a reply" } as const;

export function normalizeHotkey(value: unknown): KeyId | undefined {
	if (typeof value !== "string" || value.length > 40) return;
	const parts = value.toLowerCase().split("+");
	const key = parts.pop()!;
	if (!/^(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/.test(key)) return;
	const set = new Set(parts);
	if (set.size !== parts.length || parts.some((part) => !modifiers.includes(part))) return;
	if (!key.match(/^f\d/) && !parts.some((part) => part !== "shift")) return;
	return [...modifiers.filter((modifier) => set.has(modifier)), key].join("+") as KeyId;
}

export function hotkeyLabel(binding: KeyId) {
	const parts = binding.split("+");
	const key = parts.pop()!;
	const names = { ctrl: "Ctrl", super: "Cmd", alt: "Option", shift: "Shift" };
	return [...Object.entries(names).filter(([modifier]) => parts.includes(modifier)).map(([, label]) => label), key.toUpperCase()].join("+");
}

export async function captureReaderHotkey(ctx: ExtensionContext, bindings: ReaderHotkeys, action: keyof ReaderHotkeys, signal: AbortSignal, floating = false) {
	if (signal.aborted) return;
	const other = action === "latest" ? "history" : "latest";
	return ctx.ui.custom<KeyId | undefined>((tui, theme, keybindings, done) => {
		let warning = "";
		const cancel = () => done(undefined);
		signal.addEventListener("abort", cancel, { once: true });
		const reserved = Object.entries(keybindings.getResolvedBindings());
		return {
			capturesViewportInput: true,
			render(width) {
				return readerPanel(theme, width, `New hotkey: ${hotkeyNames[action]}`,
					wrapTextWithAnsi(`Current: ${hotkeyLabel(bindings[action])}`, panelWidth(width, floating)),
					"Press a new combo · Esc back", warning ? { text: warning, kind: "warning" } : undefined, floating);
			},
			handleInput(data) {
				if (isKeyRelease(data) || isKeyRepeat(data)) return;
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { cancel(); return; }
				const candidate = normalizeHotkey(parseKey(data));
				if (!candidate || !matchesKey(data, candidate)) {
					warning = "Use Ctrl, Cmd, or Alt with a letter or number, or press F1–F12.";
				} else if (matchesKey(data, bindings[other])) {
					warning = `That combo already opens “${hotkeyNames[other]}”.`;
				} else if (reserved.some(([, keys]) => (Array.isArray(keys) ? keys : keys ? [keys] : []).some((key) => matchesKey(data, key)))) {
					warning = "That combo is already assigned in Pi. Choose another.";
				} else {
					done(candidate);
					return;
				}
				tui.requestRender();
			},
			invalidate() {},
			dispose() { signal.removeEventListener("abort", cancel); },
		};
	}, { overlay: floating, overlayOptions: onboardingOverlay, blocked: { kind: "question", message: "Press a new Pi Out Loud hotkey" } });
}
