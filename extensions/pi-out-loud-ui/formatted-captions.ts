import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

// Match the sequences emitted by the Markdown renderer, including OSC 8 links.
const ansi = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x1b]*\x1b\\)/g;
const sgr = /\x1b\[[0-?]*m/g;
const highlight = "\x1b[7m";
const unhighlight = "\x1b[27m";

type Span = { row: number; start: number; end: number; left: number; right: number; key: string };

export function cleanMarkdown(source: string) {
	return stripTerminalSequences(source).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

function wordKey(text: string) {
	const normalized = text.normalize("NFKC").replace(/[’‘]/g, "'").toLowerCase();
	return normalized.replace(/^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu, "") || normalized;
}

function lineSpans(text: string, row: number) {
	let plain = "";
	const offsets: number[] = [];
	let i = 0;
	for (const escape of text.matchAll(ansi)) {
		for (; i < escape.index; i++) { plain += text[i]; offsets.push(i); }
		i += escape[0].length;
	}
	for (; i < text.length; i++) { plain += text[i]; offsets.push(i); }
	return Array.from(plain.matchAll(/[^\s│┆|]+/g), (word): Span => {
		const left = visibleWidth(plain.slice(0, word.index));
		return { row, start: offsets[word.index], end: offsets[word.index + word[0].length - 1] + 1,
			left, right: left + visibleWidth(word[0]), key: wordKey(word[0]) };
	});
}

function align(words: string[], spans: Span[]) {
	const keys = words.map(wordKey);
	const positions = new Map<string, number[]>();
	for (let i = 0; i < spans.length; i++) {
		const key = spans[i].key;
		const seen = positions.get(key);
		if (seen) seen.push(i);
		else positions.set(key, [i]);
	}
	function next(key: string, from: number) {
		const list = positions.get(key) ?? [];
		let lo = 0;
		let hi = list.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (list[mid] < from) lo = mid + 1;
			else hi = mid;
		}
		return list[lo];
	}
	const result: (Span | undefined)[] = Array(words.length);
	let j = 0;
	for (let i = 0; i < keys.length && j < spans.length; i++) {
		if (keys[i] === spans[j].key) { result[i] = spans[j++]; continue; }
		// Bullets, code, and link decorations are display-only; speech may skip
		// them entirely. Resync at a nearby match, preferring matching phrases.
		let best: { spoken: number; shown: number; cost: number } | undefined;
		for (let k = i; k < Math.min(i + 8, keys.length); k++) {
			const found = next(keys[k], j);
			if (found === undefined) continue;
			const pair = k + 1 < keys.length && keys[k + 1] === spans[found + 1]?.key;
			const cost = (k - i) * 4 + Math.min(found - j, 24) + (pair ? 0 : 8);
			if (!best || cost < best.cost) best = { spoken: k, shown: found, cost };
		}
		if (best) {
			result[best.spoken] = spans[best.shown];
			i = best.spoken;
			j = best.shown + 1;
		}
	}
	return result;
}

export function formattedCaptions(reply: string, words: string[]) {
	const markdown = new Markdown(cleanMarkdown(reply), 1, 0, getMarkdownTheme());
	let source: readonly string[] | undefined;
	let spans: (Span | undefined)[] = [];
	let anchors: number[] = [];
	const rowWords = new Map<number, number[]>();
	return {
		invalidate() { markdown.invalidate(); source = undefined; rowWords.clear(); },
		adjacentWord(current: number, direction: -1 | 1, preferredColumn?: number) {
			const span = spans[current];
			const column = preferredColumn ?? (span ? (span.left + span.right) / 2 : 0);
			for (let row = (anchors[current] ?? 0) + direction; source && row >= 0 && row < source.length; row += direction) {
				const candidates = rowWords.get(row);
				if (!candidates?.length) continue;
				let word = candidates[0];
				let distance = Infinity;
				for (const index of candidates) {
					const { left, right } = spans[index]!;
					const gap = Math.max(left - column, 0, column - right);
					if (gap < distance) { word = index; distance = gap; }
				}
				return { word, column };
			}
		},
		render(width: number, rows: number, current: number, start: number, end: number) {
			const rendered = markdown.render(width);
			if (rendered !== source) {
				source = rendered;
				spans = align(words, rendered.flatMap(lineSpans));
				anchors = Array(words.length);
				rowWords.clear();
				let nearest = 0;
				for (let i = 0; i < words.length; i++) {
					const span = spans[i];
					anchors[i] = nearest = span?.row ?? nearest;
					if (!span) continue;
					const indices = rowWords.get(span.row);
					if (indices) indices.push(i);
					else rowWords.set(span.row, [i]);
				}
			}
			const active = anchors[current] ?? 0;
			const first = Math.max(0, Math.min(active - Math.floor(rows / 2), rendered.length - rows));
			const output = rendered.slice(first, first + rows);
			const ranges = new Map<number, Span[]>();
			for (let i = start; i < end; i++) {
				const span = spans[i];
				if (!span || span.row < first || span.row >= first + rows) continue;
				const row = span.row - first;
				const list = ranges.get(row);
				if (list) list.push(span);
				else ranges.set(row, [span]);
			}
			for (const [row, list] of ranges) {
				const original = output[row];
				let result = "";
				let pos = 0;
				for (const span of list) {
					result += original.slice(pos, span.start) + highlight + original.slice(span.start, span.end).replace(sgr, (code) => code + highlight) + unhighlight;
					pos = span.end;
				}
				output[row] = result + original.slice(pos);
			}
			return output;
		},
	};
}
