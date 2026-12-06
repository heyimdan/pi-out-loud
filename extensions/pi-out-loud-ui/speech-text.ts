import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Marked, replaceControlCharacters, stripTerminalSequences, truncateToWidth, type Token } from "@earendil-works/pi-tui";

const markdown = new Marked({ gfm: true });

/** Reduce a Markdown reply to the words a voice should say. Code blocks are announced, not read. */
export function forSpeech(source: string): string {
	const inline = (tokens: Token[]) => tokens.map(render).join("");
	const blocks = (tokens: Token[]): string => tokens.map(render).filter((text) => text.trim()).join("\n\n");
	function render(token: Token): string {
		switch (token.type) {
			case "heading":
			case "paragraph":
			case "text":
			case "strong":
			case "em":
			case "del":
			case "link":
				return token.tokens ? inline(token.tokens) : token.text;
			case "codespan":
			case "escape":
			case "image":
				return token.text;
			case "blockquote":
				return blocks(token.tokens ?? []);
			case "list":
				return token.items.map((item: { tokens: Token[] }, index: number) => {
					const text = blocks(item.tokens);
					return token.ordered ? `${Number(token.start) + index}. ${text}` : text;
				}).join("\n\n");
			case "table":
				return [token.header, ...token.rows].map((row) => row.map((cell: { tokens: Token[] }) => inline(cell.tokens)).join(", ")).join("\n\n");
			case "code":
				return "Code block.";
			case "br":
				return " ";
			case "html":
				return token.text.replace(/<!--[\s\S]*?(?:-->|$)|<\/?[a-zA-Z][^>]*>/g, "").trim();
			default:
				return "";
		}
	}
	return blocks(markdown.lexer(source)).trim();
}

function completedReply(entry: SessionEntry): string | undefined {
	if (entry.type !== "message" || entry.message.role !== "assistant") return;
	const { content, stopReason } = entry.message;
	if (stopReason !== "stop" && stopReason !== "length") return;
	if (content.some((block) => block.type === "toolCall")) return;
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
	return text.trim() ? text : undefined;
}

export function lastReply(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const text = completedReply(branch[i]);
		if (text) return text;
	}
}

/** Completed replies on this branch, newest first, each labelled with the prompt that led to it. */
export function replyChoices(ctx: ExtensionContext) {
	function preview(text: string, width: number) {
		const firstLine = stripTerminalSequences(text).trim().split(/\r?\n/, 1)[0];
		return stripTerminalSequences(truncateToWidth(replaceControlCharacters(firstLine).trim(), width));
	}
	const choices: { label: string; text: string }[] = [];
	let prompt = "No user prompt";
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "user") {
			const { content } = entry.message;
			const text = typeof content === "string" ? content : content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
			prompt = preview(text, 29) || "Non-text prompt";
			continue;
		}
		const text = completedReply(entry);
		if (text) choices.push({ label: `${choices.length + 1}. ${prompt} → ${preview(text, 45)}`, text });
	}
	return choices.reverse();
}
