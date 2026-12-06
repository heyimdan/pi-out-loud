import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, replaceControlCharacters, SelectList, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { panelWidth, readerListTheme, readerPanel, type Feedback } from "./settings-panel.ts";

export type Pronunciation = { key: string; original: string; spoken: string };
export type DictionaryRequest =
	| { operation: "list" }
	| { operation: "edit"; key: string; previous: string; spoken: string }
	| { operation: "delete"; key: string; previous: string };

type Mode =
	| { kind: "browse" }
	| { kind: "edit"; row: Pronunciation; field: Input }
	| { kind: "delete"; row: Pronunciation }
	| { kind: "saving" };

const PAGE_SIZE = 5;
const display = (text: string) => replaceControlCharacters(stripTerminalSequences(text));
const searchable = (text: string) => text.normalize("NFKC").toLowerCase();

export async function showPronunciations(
	ctx: ExtensionContext,
	request: (operation: DictionaryRequest) => Promise<Pronunciation[]>,
	signal: AbortSignal,
	inSettings = false,
) {
	let entries = await request({ operation: "list" });
	if (signal.aborted) return;
	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		let mode: Mode = { kind: "browse" };
		let focused = false;
		let feedback: Feedback | undefined;
		const search = new Input({ prompt: "Search: ", placeholder: "Optional: type to filter", placeholderStyle: (text) => theme.fg("muted", text) });
		const listTheme = readerListTheme(theme);
		let visibleRows = PAGE_SIZE;
		function filteredList(keep?: string) {
			const terms = searchable(search.getValue()).trim().split(/\s+/).filter(Boolean);
			const items = entries.filter((row) => {
				const text = searchable(`${row.original} ${row.key} ${row.spoken}`);
				return terms.every((term) => text.includes(term));
			}).map((row) => ({ value: row.key, label: display(row.original), description: display(row.spoken) }));
			const list = new SelectList(items, visibleRows, listTheme);
			if (keep) list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === keep)));
			return list;
		}
		let list = filteredList();
		const cancel = () => done();
		signal.addEventListener("abort", cancel, { once: true });

		async function change(operation: DictionaryRequest, key: string, failureMode: Mode) {
			mode = { kind: "saving" };
			feedback = undefined;
			tui.requestRender();
			try {
				entries = await request(operation);
				if (signal.aborted) return;
				list = filteredList(key);
				mode = { kind: "browse" };
				feedback = { text: operation.operation === "delete" ? "Pronunciation deleted." : "Pronunciation updated." };
			} catch (error) {
				if (signal.aborted) return;
				mode = failureMode;
				feedback = { text: error instanceof Error ? error.message : "Could not update the dictionary.", kind: "warning" };
			}
			tui.requestRender();
		}

		return {
			get focused() { return focused; },
			set focused(value) { focused = value; },
			capturesViewportInput: true,
			render(width) {
				const innerWidth = panelWidth(width);
				const rows = Math.min(PAGE_SIZE, Math.max(1, tui.terminal.rows - 15));
				if (visibleRows !== rows) {
					visibleRows = rows;
					list = filteredList(list.getSelectedItem()?.value);
				}
				const lines: string[] = [];
				let hints: string;
				switch (mode.kind) {
					case "edit":
						lines.push(truncateToWidth(`Editing: ${display(mode.row.original)}`, innerWidth));
						mode.field.focused = focused;
						lines.push(...mode.field.render(innerWidth));
						hints = "Enter save · Esc back";
						break;
					case "delete":
						lines.push(...wrapTextWithAnsi(theme.fg("warning", `Delete the pronunciation for “${display(mode.row.original)}”?`), innerWidth));
						hints = "Y delete · Esc back";
						break;
					case "saving":
						hints = "Updating local dictionary…";
						break;
					default:
						search.focused = focused;
						lines.push(...search.render(innerWidth));
						if (list.getSelectedItem()) lines.push(...list.render(innerWidth));
						else {
							const empty = entries.length ? "No matching pronunciations" : "No saved pronunciations. To add one, pause a reply and press P.";
							lines.push(...wrapTextWithAnsi(theme.fg("muted", empty), innerWidth));
						}
						hints = (list.getSelectedItem() ? "↑/↓ browse · Enter edit · Ctrl+D delete · " : "") + `Type to filter · Esc ${inSettings ? "back" : "close"}`;
				}
				return readerPanel(theme, width, "Pronunciation dictionary", lines, hints, feedback);
			},
			handleInput(data) {
				if (mode.kind === "saving") return;
				feedback = undefined;
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
					if (mode.kind === "browse") { cancel(); return; }
					mode = { kind: "browse" };
				} else if (mode.kind === "edit") {
					const { row, field } = mode;
					if (matchesKey(data, "enter")) void change({ operation: "edit", key: row.key, previous: row.spoken, spoken: field.getValue() }, row.key, mode);
					else field.handleInput(data);
				} else if (mode.kind === "delete") {
					const { row } = mode;
					if (matchesKey(data, "y")) void change({ operation: "delete", key: row.key, previous: row.spoken }, row.key, mode);
				} else if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
					list.handleInput(data);
				} else if (matchesKey(data, "enter") || matchesKey(data, "ctrl+d")) {
					const selected = list.getSelectedItem();
					const row = entries.find((entry) => entry.key === selected?.value);
					if (row && matchesKey(data, "ctrl+d")) mode = { kind: "delete", row };
					else if (row) {
						const field = new Input({ prompt: "Say: " });
						field.setValue(display(row.spoken));
						field.handleInput("\x1b[F"); // End: append to the prefilled spelling by default.
						mode = { kind: "edit", row, field };
					}
				} else {
					const prior = search.getValue();
					search.handleInput(data);
					if (search.getValue() !== prior) list = filteredList();
				}
				tui.requestRender();
			},
			invalidate() { search.invalidate(); list.invalidate(); if (mode.kind === "edit") mode.field.invalidate(); },
			dispose() { signal.removeEventListener("abort", cancel); },
		};
	}, {
		overlay: !inSettings,
		overlayOptions: { anchor: "center", width: 74, margin: { left: 1, right: 1 } },
		blocked: { kind: "question", message: "Pronunciation dictionary" },
	});
}
