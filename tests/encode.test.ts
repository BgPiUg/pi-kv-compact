import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { encodeMessages, sanitize, Unencodable } from "../extensions/encode.ts";

/** pi-ai's encoder with the default compat (every flag off), the reference to match. */
const MODEL = { provider: "halogen-flash-server", id: "m", api: "openai-completions", reasoning: true, input: ["text"] };
const reference = (messages: any[]) => convertMessages(MODEL as any, { messages } as any, {} as any, {});

const ts = 1_792_000_000_000;
const user = (content: any) => ({ role: "user", content, timestamp: ts });
const assistant = (content: any[], stopReason = "stop") => ({
	role: "assistant",
	content,
	api: "openai-completions",
	provider: MODEL.provider,
	model: MODEL.id,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason,
	timestamp: ts,
});
const toolResult = (toolCallId: string, text: string, toolName = "bash") => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: text.length > 0 ? [{ type: "text", text }] : [],
	isError: false,
	timestamp: ts,
});
const thinking = (text: string) => ({ type: "thinking", thinking: text, thinkingSignature: "reasoning_content" });
const call = (id: string, name: string, args: any) => ({ type: "toolCall", id, name, arguments: args });

describe("encodeMessages matches pi-ai's convertMessages", () => {
	const cases: Record<string, any[]> = {
		"user text parts": [user([{ type: "text", text: "Read notes.txt" }])],
		"user string": [user("plain string prompt")],
		"assistant reasoning and text": [user("q"), assistant([thinking("Let me think."), { type: "text", text: "Answer." }])],
		"assistant tool calls, results, final answer": [
			user("count"),
			assistant([thinking("Two calls."), call("c1", "read", { path: "a.txt" }), call("c2", "bash", { command: "wc -l a.txt" })], "toolUse"),
			toolResult("c1", "line 1\nline 2"),
			toolResult("c2", "2 a.txt"),
			assistant([{ type: "text", text: "Two lines." }]),
		],
		"tool result with several text blocks": [
			user("x"),
			assistant([call("c1", "bash", { command: "ls" })], "toolUse"),
			{ ...toolResult("c1", "first"), content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] },
		],
		"empty tool output": [user("x"), assistant([call("c1", "bash", { command: "true" })], "toolUse"), toolResult("c1", "")],
		"whitespace-only text is dropped": [user("x"), assistant([{ type: "text", text: "  " }, call("c1", "ls", {})], "toolUse"), toolResult("c1", "a")],
		"several text blocks join without a separator": [user("x"), assistant([{ type: "text", text: "one " }, { type: "text", text: "two" }])],
		"thinking without a signature is not sent": [user("x"), assistant([{ type: "thinking", thinking: "hidden" }, { type: "text", text: "ok" }])],
		"multiple thinking blocks join with a newline": [user("x"), assistant([thinking("a"), thinking("b"), { type: "text", text: "ok" }])],
		"a later block's plain signature is ignored": [
			user("x"),
			assistant([thinking("a"), { type: "thinking", thinking: "b", thinkingSignature: "plain-sig" }, { type: "text", text: "ok" }]),
		],
		"a first block's signature that is no reasoning field sends no reasoning": [
			user("x"),
			assistant([{ type: "thinking", thinking: "a", thinkingSignature: "plain-sig" }, thinking("b"), { type: "text", text: "ok" }]),
		],
		"unicode, emoji and an unpaired surrogate": [user("héllo 🙈 \uD83D end"), assistant([{ type: "text", text: "réponse 🙈 \uDC00" }])],
		"a tool call without a result at the end is answered": [user("x"), assistant([call("c1", "bash", { command: "x" })], "toolUse")],
		"a tool call without a result before a user message is answered": [
			user("x"),
			assistant([call("c1", "bash", { command: "x" }), call("c2", "ls", {})], "toolUse"),
			toolResult("c2", "a"),
			user("stop"),
		],
		"an aborted turn is left out": [
			user("x"),
			assistant([thinking("Half a thought"), { type: "text", text: "partial" }, call("c1", "bash", { command: "x" })], "aborted"),
			user("again"),
		],
		"a failed turn is left out": [user("x"), assistant([{ type: "text", text: "partial" }], "error"), user("again"), assistant([{ type: "text", text: "ok" }])],
		"missing content is empty": [
			user("x"),
			assistant([call("c1", "bash", { command: "x" })], "toolUse"),
			{ ...toolResult("c1", "a"), content: null },
			{ ...assistant([]), content: undefined },
			{ ...user("y"), content: null },
		],
	};
	for (const [name, messages] of Object.entries(cases)) {
		it(name, () => {
			// The extension encodes only a tail; encoding the tail on its own must match its
			// encoding as part of the whole conversation, which is what pi sends.
			const whole = reference(messages);
			assert.deepEqual(encodeMessages(messages), whole);
			const tail = messages.slice(1);
			assert.deepEqual(encodeMessages(tail), whole.slice(whole.length - encodeMessages(tail).length));
		});
	}
});

describe("encodeMessages refuses what it does not reproduce", () => {
	it("a tool result with an image", () => {
		const image = { ...toolResult("c1", "see"), content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] };
		assert.throws(() => encodeMessages([image]), Unencodable);
	});
	it("structured reasoning details", () => {
		const signed = { type: "thinking", thinking: "x", thinkingSignature: JSON.stringify([{ type: "reasoning.text" }]) };
		assert.throws(() => encodeMessages([assistant([signed, { type: "text", text: "ok" }])]), Unencodable);
	});
	it("a user image when the model does not take images", () => {
		const image = user([{ type: "text", text: "see" }, { type: "image", data: "AAAA", mimeType: "image/png" }]);
		assert.throws(() => encodeMessages([image], { images: false }), Unencodable);
		assert.equal(encodeMessages([image])[0].content[1].type, "image_url");
	});
	it("structured reasoning details on a thinking block with no text", () => {
		const signed = { type: "thinking", thinking: "", thinkingSignature: JSON.stringify([{ type: "reasoning.encrypted", data: "x" }]) };
		assert.throws(() => encodeMessages([assistant([signed, { type: "text", text: "ok" }])]), Unencodable);
	});
	it("an unknown role", () => {
		assert.throws(() => encodeMessages([{ role: "bashExecution", command: "ls" }]), Unencodable);
	});
});

it("sanitize drops unpaired surrogates only", () => {
	assert.equal(sanitize("a\uD83Db 🙈 \uDC00c"), "ab 🙈 c");
});
