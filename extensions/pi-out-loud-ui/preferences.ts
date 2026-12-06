import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_HOTKEYS, normalizeHotkey, type ReaderHotkeys } from "./hotkeys.ts";
import type { LocalRuntime } from "./local-runtime.ts";

const DEFAULT_VOICE = "kokoro:af_heart";
const DEFAULT_CAPTION_ROWS = 5;
export const MAX_CAPTION_ROWS = 10;

/** Replace a file in the data directory in one step, readable only by the user. */
export function writePrivateFile(path: string, text: string) {
	const temporary = `${path}.${randomUUID()}`;
	try {
		writeFileSync(temporary, `${text}\n`, { mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Each preference is one small file in the data directory. A missing or invalid file means the default. */
export function createPreferences(data: string) {
	function read(name: string) {
		try { return readFileSync(join(data, name), "utf8").trim(); }
		catch { return undefined; }
	}
	const save = (name: string, value: string | number) => writePrivateFile(join(data, name), String(value));
	return {
		voice(worker: LocalRuntime) {
			const saved = read("selected-voice");
			if (saved && worker.profiles.includes(saved)) return saved;
			return worker.profiles.includes(DEFAULT_VOICE) ? DEFAULT_VOICE : worker.profiles[0];
		},
		saveVoice: (id: string) => save("selected-voice", id),
		captionRows() {
			const rows = Number(read("caption-lines"));
			return Number.isInteger(rows) && rows >= 1 && rows <= MAX_CAPTION_ROWS ? rows : DEFAULT_CAPTION_ROWS;
		},
		saveCaptionRows: (rows: number) => save("caption-lines", rows),
		hotkeys(): ReaderHotkeys {
			try {
				const saved = JSON.parse(read("hotkeys.json") ?? "");
				const latest = normalizeHotkey(saved?.latest) ?? DEFAULT_HOTKEYS.latest;
				const history = normalizeHotkey(saved?.history) ?? DEFAULT_HOTKEYS.history;
				if (latest !== history) return { latest, history };
			} catch {
				// Missing or invalid settings don't disable the default shortcuts.
			}
			return DEFAULT_HOTKEYS;
		},
		saveHotkeys: (bindings: ReaderHotkeys) => save("hotkeys.json", JSON.stringify(bindings, null, 2)),
	};
}

export type Preferences = ReturnType<typeof createPreferences>;
