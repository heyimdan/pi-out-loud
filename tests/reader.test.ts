import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeHotkey } from "../extensions/pi-out-loud-ui/hotkeys.ts";
import { clarificationPrompt, createMainClarifier } from "../extensions/pi-out-loud-ui/main-clarifier.ts";
import { forSpeech } from "../extensions/pi-out-loud-ui/speech-text.ts";

const answer = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
const signedIn = { hasConfiguredAuth: () => true };
const { signal } = new AbortController();

test("spoken text keeps the words and drops markup, code, and HTML", () => {
	const reply = [
		"# Plan",
		"1. Run **tests** with `npm test`\n2. Read [the docs](https://example.com)",
		"```sh\nrm -rf build\n```",
		"| Name | Role |\n|---|---|\n| Ada | Lead |",
		"<details>Done<!-- hidden --></details>",
	].join("\n\n");
	assert.equal(forSpeech(reply), [
		"Plan", "1. Run tests with npm test", "2. Read the docs", "Code block.", "Name, Role", "Ada, Lead", "Done",
	].join("\n\n"));
});

test("saved hotkeys are put in one order, and combos the reader cannot use are rejected", () => {
	assert.equal(normalizeHotkey("CTRL+Shift+R"), "shift+ctrl+r");
	assert.equal(normalizeHotkey("f5"), "f5");
	for (const unusable of ["r", "shift+r", "ctrl+ctrl+r", "ctrl+enter", "f13", 5]) {
		assert.equal(normalizeHotkey(unusable), undefined, String(unusable));
	}
});

test("a chat answer ends the question at once, so a message queued behind it keeps its tools", async () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const restored: string[][] = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		getActiveTools: () => ["read", "bash"],
		setActiveTools: (tools: string[]) => restored.push(tools),
		sendUserMessage: () => {},
	} as unknown as ExtensionAPI;
	const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, {});
	const ctx = { model: { provider: "any" }, modelRegistry: signedIn, isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;

	const reply = createMainClarifier(pi)(ctx, "What is kubectl?", signal);
	const prompt = { selectedTools: ["read", "bash"] };
	emit("before_agent_start", { messageType: "user", prompt: "What is kubectl?", systemPromptOptions: prompt });
	assert.deepEqual(prompt.selectedTools, []);
	assert.deepEqual(emit("tool_call"), { block: true, reason: "This is an explanation only. Use the conversation context and do not call tools." });

	emit("turn_end", { message: answer("The Kubernetes command line.") });
	assert.equal(await reply, "The Kubernetes command line.");
	assert.deepEqual(restored, [["read", "bash"]]);
	assert.equal(emit("tool_call"), undefined);
	assert.equal(emit("session_before_compact"), undefined);
});

test("questions and follow-ups are sent to the host session, without a provider allowlist", async () => {
	const handlers = new Map<string, (event: unknown) => void>();
	const submissions: string[] = [];
	const pi = {
		on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
		sendUserMessage: (message: string) => submissions.push(message),
	} as unknown as ExtensionAPI;
	const ctx = {
		model: { provider: "custom-provider" }, modelRegistry: signedIn,
		isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getBranch: () => [] },
	} as unknown as ExtensionContext;
	const clarify = createMainClarifier(pi);
	const selection = "kubectl";
	const question = clarificationPrompt(selection, "What is this?", false);
	const followUp = clarificationPrompt(selection, "How do you say it?", true);
	for (const prompt of [question, followUp]) {
		const result = clarify(ctx, prompt, signal);
		handlers.get("turn_end")?.({ message: answer("An answer.") });
		assert.equal(await result, "An answer.");
	}
	assert.deepEqual(submissions, [question, followUp]);
	assert.deepEqual(JSON.parse(question.split("\n\n").at(-1)!), { selection });
	assert.match(followUp, /^Pi Out Loud follow-up:/);
	assert.doesNotMatch(followUp, /kubectl/);

	const signedOut = { ...ctx, modelRegistry: { hasConfiguredAuth: () => false } } as unknown as ExtensionContext;
	await assert.rejects(clarify(signedOut, question, signal), /needs a model Pi is signed in to/);
	await assert.rejects(clarify({ ...ctx, isIdle: () => false }, question, signal), /Pi is busy/);
	assert.equal(submissions.length, 2);
});
