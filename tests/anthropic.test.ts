import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, before, beforeEach, after, describe, it } from "node:test";
import { stream as piAiStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import {
	anthropicCachedTokens,
	anthropicMessagesUrl,
	anthropicStopProblem,
	buildAnthropicSummaryBody,
	encodeAnthropicMessages,
	reduceAnthropicEvent,
	streamAnthropicSummary,
	toAnthropicUsage,
} from "../extensions/anthropic.ts";
import { Unencodable } from "../extensions/encode.ts";
import piHotCompact, { anthropicSummaryHeaders, hotCompact, resetState, splitOutput, state, summaryHeaders } from "../extensions/index.ts";
import { type Mock, startMock } from "./mock.ts";

const ts = 1_792_000_000_000;
const SETTINGS = { enabled: true, reasoning: "inherit" as "inherit" | "off", maxTokens: 8192, minTokens: 12288, dropRetriedFailures: true };

// ---------------------------------------------------------------------------
// pi-ai's own encoder, driven with a fake fetch, as the reference for ours.
// ---------------------------------------------------------------------------

const PI_MODEL = {
	api: "anthropic-messages",
	provider: "anthropic",
	id: "claude-opus-5",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
};

/** The shortest stream that answers a `stream()` call; only the request body is of interest. */
const PI_ANSWER = [
	'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
	'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
	'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
	'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
	'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
	'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

/**
 * What pi-ai puts in `messages` for this transcript. `cacheRetention: "none"` so no
 * breakpoint is added: this extension appends to a captured prefix and never marks one, and a
 * `cache_control` on the last block would be a difference with nothing behind it.
 */
async function piMessages(messages: any[], model: any = PI_MODEL): Promise<any[]> {
	const captured: any[] = [];
	const fetchImpl = (async (_url: any, init: any) => {
		captured.push(JSON.parse(String(init.body)));
		return new Response(PI_ANSWER, { status: 200, headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	const events = piAiStream(model as any, { messages } as any, { apiKey: "k", fetch: fetchImpl, cacheRetention: "none" } as any);
	try {
		for await (const _ of events) {
			// Drained; the body is what was asked for.
		}
	} catch {
		// The stub stream is short and the SDK may complain about it afterwards.
	}
	assert.equal(captured.length, 1, "pi-ai sent exactly one request");
	return captured[0].messages;
}

/** Through JSON, so an absent key and one set to undefined are the same thing. */
const plain = (value: any) => JSON.parse(JSON.stringify(value ?? null));

async function sameAsPiAi(messages: any[], opts = {}, label: string, model: any = PI_MODEL) {
	const identity = { provider: model.provider, api: model.api, model: model.id };
	assert.deepEqual(plain(encodeAnthropicMessages(messages, { ...identity, ...opts })), await piMessages(messages, model), label);
}

// pi's own message shapes. Assistant turns carry the model they came from, as pi writes them:
// pi-ai's transformMessages only keeps thinking blocks and tool calls intact for the same model.
const user = (content: any, role = "user") => ({ role, content, timestamp: ts });
const asst = (content: any, extra: any = {}) => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-opus-5",
	stopReason: "stop",
	timestamp: ts,
	...extra,
});
const toolResult = (id: string, text: string, isError = false, content?: any) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: content ?? [{ type: "text", text }],
	isError,
	timestamp: ts,
});

describe("anthropic encoder against pi-ai's convertMessages", () => {
	it("passes a plain user turn through", async () => {
		await sameAsPiAi([user("Count the lines in a.txt")], {}, "plain user");
	});

	it("drops a user turn that is only whitespace, as pi-ai does", async () => {
		await sameAsPiAi([user("   \n  "), user("real")], {}, "whitespace-only user");
	});

	it("keeps the text blocks of a user turn and drops the empty ones", async () => {
		await sameAsPiAi([user([{ type: "text", text: "one" }, { type: "text", text: "  " }, { type: "text", text: "two" }])], {}, "user blocks");
	});

	it("encodes thinking with its signature and text in the order the transcript has them", async () => {
		await sameAsPiAi(
			[
				user("q"),
				asst([
					{ type: "thinking", thinking: "let me think", thinkingSignature: "sig-1" },
					{ type: "text", text: "the answer" },
					{ type: "thinking", thinking: "more", thinkingSignature: "sig-2" },
					{ type: "text", text: "after" },
				]),
			],
			{},
			"signed thinking",
		);
	});

	it("drops thinking from another model, as pi-ai's transformMessages does", async () => {
		await sameAsPiAi(
			[user("q"), asst([{ type: "thinking", thinking: "another model's thought", thinkingSignature: "foreign-sig" }, { type: "text", text: "answer" }], { provider: "other", model: "other-model" })],
			{},
			"foreign thinking",
		);
	});

	it("passes redacted thinking back as redacted_thinking", async () => {
		await sameAsPiAi([user("q"), asst([{ type: "thinking", thinking: "", thinkingSignature: "opaque-payload", redacted: true }, { type: "text", text: "a" }])], {}, "redacted");
	});

	it("turns unsigned thinking into plain text, and keeps it as thinking when the model allows empty signatures", async () => {
		const messages = [user("q"), asst([{ type: "thinking", thinking: "no signature here" }, { type: "text", text: "a" }])];
		await sameAsPiAi(messages, {}, "unsigned thinking becomes text");
		const withFlag = await piMessages(messages, { ...PI_MODEL, compat: { allowEmptySignature: true } });
		assert.deepEqual(plain(encodeAnthropicMessages(messages, { allowEmptySignature: true })), withFlag, "allowEmptySignature keeps the block");
	});

	it("drops an assistant turn with nothing encodable in it", async () => {
		await sameAsPiAi([user("q"), asst([{ type: "text", text: "   " }, { type: "thinking", thinking: "  " }]), user("next")], {}, "empty assistant");
	});

	it("encodes a tool call and gathers a run of tool results into one user message", async () => {
		await sameAsPiAi(
			[
				user("q"),
				asst([{ type: "toolCall", id: "tu_1", name: "bash", arguments: { cmd: "ls" } }, { type: "toolCall", id: "tu_2", name: "read", arguments: { path: "a" } }], { stopReason: "toolUse" }),
				toolResult("tu_1", "first"),
				toolResult("tu_2", "second", true),
				user("and now?"),
			],
			{},
			"tool round",
		);
	});

	it("answers a tool call that got no result, at the end of its run", async () => {
		await sameAsPiAi(
			[
				user("q"),
				asst([{ type: "toolCall", id: "tu_1", name: "bash", arguments: {} }, { type: "toolCall", id: "tu_2", name: "read", arguments: {} }], { stopReason: "toolUse" }),
				toolResult("tu_1", "only one answered"),
				user("moving on"),
			],
			{},
			"orphaned call",
		);
	});

	it("leaves out assistant turns that ended in error or abort", async () => {
		await sameAsPiAi(
			[
				user("q"),
				asst([{ type: "text", text: "boom" }], { stopReason: "error" }),
				asst([{ type: "toolCall", id: "tu_9", name: "bash", arguments: {} }], { stopReason: "aborted" }),
				asst([{ type: "text", text: "back on track" }]),
			],
			{},
			"failed turns dropped",
		);
	});

	it("gathers tool results across an assistant turn that was dropped", async () => {
		await sameAsPiAi(
			[
				user("q"),
				asst([{ type: "toolCall", id: "tu_1", name: "bash", arguments: {} }], { stopReason: "toolUse" }),
				toolResult("tu_1", "A"),
				asst([{ type: "toolCall", id: "tu_9", name: "bash", arguments: {} }], { stopReason: "aborted" }),
				toolResult("tu_9", "B"),
				user("next"),
			],
			{},
			"results across a dropped turn",
		);
	});

	it("encodes a user image as a base64 block", async () => {
		await sameAsPiAi([user([{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "AAAA" }])], {}, "user image");
	});

	it("joins the text blocks of a tool result with newlines, as convertContentBlocks does", async () => {
		await sameAsPiAi(
			[user("q"), asst([{ type: "toolCall", id: "tu_1", name: "bash", arguments: {} }], { stopReason: "toolUse" }), toolResult("tu_1", "", false, [{ type: "text", text: "a" }, { type: "text", text: "b" }])],
			{},
			"multi-block result",
		);
	});

	it("sanitizes lone surrogates the same way", async () => {
		await sameAsPiAi([user("bad \ud800 text"), asst([{ type: "text", text: "also \udfff bad" }])], {}, "surrogates");
	});

	it("refuses a user image for a model that takes none, where pi-ai would substitute a placeholder", () => {
		assert.throws(() => encodeAnthropicMessages([user([{ type: "image", mimeType: "image/png", data: "AAAA" }])], { images: false }), Unencodable);
	});

	it("refuses a tool result that carries an image, whose placement differs between pi-ai versions", () => {
		assert.throws(() => encodeAnthropicMessages([toolResult("tu_1", "", false, [{ type: "image", mimeType: "image/png", data: "AAAA" }])], {}), /tool result with an image/);
		assert.throws(() => encodeAnthropicMessages([toolResult("tu_1", "", true, [{ type: "image", mimeType: "image/png", data: "AAAA" }])], {}), /tool result with an image/);
	});

	it("refuses a system message inside the transcript, which this API carries at the top level", () => {
		assert.throws(() => encodeAnthropicMessages([user("q"), { role: "system", content: "a tool was added" } as any]), /system message inside the transcript/);
	});

	it("refuses a content block it does not know", () => {
		assert.throws(() => encodeAnthropicMessages([user([{ type: "mystery", text: "x" } as any])], {}), /user content part mystery/);
		assert.throws(() => encodeAnthropicMessages([asst([{ type: "mystery" } as any])], {}), /assistant content block mystery/);
	});

	it("treats a message with no content as empty, and encodes nothing for it", () => {
		assert.deepEqual(encodeAnthropicMessages([{ role: "assistant", timestamp: ts } as any]), []);
	});
});

// ---------------------------------------------------------------------------
// The request body
// ---------------------------------------------------------------------------

const capturedPayload = () => ({
	model: "claude-haiku-5-5",
	messages: [
		{ role: "user", content: "Count the lines in a.txt" },
		{
			role: "assistant",
			content: [{ type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "wc -l a.txt" } }],
		},
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "2 a.txt", is_error: false }] },
	],
	system: [{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } }],
	tools: [{ name: "bash", description: "Run a command", input_schema: { type: "object" } }],
	tool_choice: { type: "auto" },
	thinking: { type: "adaptive" },
	output_config: { effort: "high" },
	metadata: { user_id: "u1" },
	max_tokens: 32000,
	stream: true,
});

describe("the anthropic summary body", () => {
	it("replaces max_tokens and appends, leaving every other field byte-identical", () => {
		const payload = capturedPayload();
		const before = JSON.stringify(payload);
		const body = buildAnthropicSummaryBody(payload, [{ role: "assistant", content: [{ type: "text", text: "done" }] }], "SUMMARIZE", { maxTokens: 4096 });
		assert.equal(JSON.stringify(payload), before, "the captured payload was not mutated");
		assert.equal(body.max_tokens, 4096);
		assert.equal(body.stream, true);
		for (const field of ["system", "tools", "tool_choice", "thinking", "output_config", "metadata", "model"]) {
			assert.deepEqual(body[field], (payload as any)[field], `${field} unchanged`);
		}
	});

	it("rides the instruction in the last user message when the append ends with one", () => {
		const body = buildAnthropicSummaryBody(capturedPayload(), [toolResultAsAnthropic()], "SUMMARIZE", { maxTokens: 4096 });
		const last = body.messages.at(-1);
		assert.equal(last.role, "user");
		assert.deepEqual(
			last.content.map((b: any) => b.type),
			["tool_result", "text"],
		);
		assert.equal(last.content.at(-1).text, "SUMMARIZE");
	});

	it("turns a string last user message into blocks so the instruction can join it", () => {
		const body = buildAnthropicSummaryBody(capturedPayload(), [user("plain turn")], "SUMMARIZE", { maxTokens: 4096 });
		assert.deepEqual(body.messages.at(-1).content, [{ type: "text", text: "plain turn" }, { type: "text", text: "SUMMARIZE" }]);
	});

	it("starts a user turn of its own when the append ends with an assistant message", () => {
		const body = buildAnthropicSummaryBody(capturedPayload(), [{ role: "assistant", content: [{ type: "text", text: "a" }] }], "SUMMARIZE", { maxTokens: 4096 });
		assert.deepEqual(body.messages.at(-1), { role: "user", content: "SUMMARIZE" });
	});

	it("adds no cache_control of its own", () => {
		const body = buildAnthropicSummaryBody(capturedPayload(), [user("x")], "SUMMARIZE", { maxTokens: 4096 });
		const added = JSON.stringify(body.messages).match(/cache_control/g)?.length ?? 0;
		assert.equal(added, 0, "the appended messages carry no breakpoint");
	});

	it("takes the payload's betas out of the body, where the SDK would not send them", () => {
		const payload = { ...capturedPayload(), betas: ["interleaved-thinking-2025-05-14"] };
		const body = buildAnthropicSummaryBody(payload, [user("x")], "SUMMARIZE", { maxTokens: 4096 });
		assert.equal("betas" in body, false);
		assert.deepEqual(payload.betas, ["interleaved-thinking-2025-05-14"], "the captured payload is not mutated");
	});

	function toolResultAsAnthropic() {
		return { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_2", content: "out", is_error: false }] };
	}
});

describe("the anthropic URL and headers", () => {
	it("points at /v1/messages?beta=true on the resolved base", () => {
		assert.equal(anthropicMessagesUrl("https://opencode.ai/inference/go"), "https://opencode.ai/inference/go/v1/messages?beta=true");
		assert.equal(anthropicMessagesUrl("https://opencode.ai/inference/go///"), "https://opencode.ai/inference/go/v1/messages?beta=true");
	});

	it("sends the fresh key as a bare x-api-key, not a bearer token", () => {
		const headers = anthropicSummaryHeaders({}, { apiKey: "sk-ant-api03-xyz", headers: {} });
		assert.equal(headers["x-api-key"], "sk-ant-api03-xyz");
		assert.equal(headers.authorization, undefined);
		assert.equal(headers["content-type"], "application/json");
		assert.equal(headers["accept"], "application/json");
		assert.equal(headers["anthropic-dangerous-direct-browser-access"], "true");
		assert.equal(headers["anthropic-version"], "2023-06-01");
	});

	it("keeps the captured anthropic-version and betas, which the cached prefix was written under", () => {
		const headers = anthropicSummaryHeaders(
			{ "anthropic-version": "2023-06-01", "anthropic-beta": "fine-grained-tool-streaming-2025-05-14,context-1m-2025-08-07", authorization: "Bearer stale", "x-api-key": "stale-key" },
			{ apiKey: "fresh", headers: {} },
		);
		assert.equal(headers["anthropic-beta"], "fine-grained-tool-streaming-2025-05-14,context-1m-2025-08-07");
		assert.equal(headers["x-api-key"], "fresh", "the captured key never survives");
		assert.equal(headers.authorization, undefined);
	});

	it("drops the per-message headers and the ones the capture set to null", () => {
		const headers = anthropicSummaryHeaders({ "content-length": "900", host: "x", "transfer-encoding": "chunked", "x-routing": "a", "x-gone": null }, { apiKey: "k", headers: { "x-gone": "back", "keep-alive": "300" } });
		assert.equal(headers["content-length"], undefined);
		assert.equal(headers.host, undefined);
		assert.equal(headers["transfer-encoding"], undefined);
		assert.equal(headers["keep-alive"], undefined);
		assert.equal(headers["x-routing"], "a");
		assert.equal(headers["x-gone"], "back");
	});

	it("leaves the openai-completions header rule exactly as it was", () => {
		const headers = summaryHeaders({ authorization: "Bearer stale", "x-session": "s" }, { apiKey: "k", headers: { "x-model": "1" } });
		assert.deepEqual(headers, { "content-type": "application/json", authorization: "Bearer k", "x-session": "s", "x-model": "1" });
	});
});

// ---------------------------------------------------------------------------
// The stream reader, against the recorded opencode samples
// ---------------------------------------------------------------------------

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "mock_llm", "tests", "fixtures", "opencode", "haiku");

function readFixture(name: string): any {
	return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

/** Feed a recorded SSE body through the reducer. */
function parseSse(body: string) {
	const out: any = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
	const events: string[] = [];
	let stopped = false;
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const data = line.slice(5).trim();
		if (data.length === 0) continue;
		events.push(JSON.parse(data).type);
		if (stopped) throw new Error(`read past the end of the stream: ${data.slice(0, 60)}`);
		stopped = reduceAnthropicEvent(out, JSON.parse(data));
	}
	return { out, events, stopped };
}

describe("the anthropic stream reader on the recorded samples", () => {
	const names = readdirSync(FIXTURES).filter((f) => f.endsWith(".json")).sort();

	it("has the six recorded samples", () => {
		assert.equal(names.length, 6);
	});

	for (const name of names) {
		it(`reads ${name}`, () => {
			const fixture = readFixture(name);
			if (fixture.status !== 200) {
				// The recorded failure is a JSON error envelope, not a stream.
				assert.deepEqual(typeof fixture.body === "string" ? JSON.parse(fixture.body) : fixture.body, {
					type: "error",
					error: { type: "api_error", message: "Upstream request failed: Model is unavailable." },
				});
				return;
			}
			const { out, events, stopped } = parseSse(fixture.body);
			const raw = fixture.body
				.split("\n")
				.filter((l: string) => l.startsWith("data:"))
				.map((l: string) => JSON.parse(l.slice(5).trim()));
			const expectedText = raw.filter((e: any) => e.type === "content_block_delta" && e.delta?.type === "text_delta").map((e: any) => e.delta.text).join("");
			const expectedReasoning = raw
				.filter((e: any) => e.type === "content_block_delta" && e.delta?.type === "thinking_delta")
				.reduce((n: number, e: any) => n + e.delta.thinking.length, 0);
			assert.equal(out.text, expectedText, `${name}: text`);
			assert.equal(out.reasoningChars, expectedReasoning, `${name}: reasoning chars`);
			assert.equal(out.toolCalls, raw.some((e: any) => e.type === "content_block_start" && e.content_block?.type === "tool_use"), `${name}: tool calls`);
			assert.equal(out.finishReason, raw.find((e: any) => e.type === "message_delta")?.delta?.stop_reason, `${name}: stop reason`);
			assert.ok(stopped, `${name}: message_stop ends the stream`);
			assert.equal(events.at(-1), "message_stop");
			// Usage arrives in two halves: the input side in message_start, the output side in message_delta.
			const start = raw.find((e: any) => e.type === "message_start")?.message?.usage ?? {};
			const delta = raw.find((e: any) => e.type === "message_delta")?.usage ?? {};
			for (const key of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
				assert.equal(out.usage[key], delta[key] ?? start[key], `${name}: ${key}`);
			}
			assert.deepEqual(out.usage.output_tokens_details, delta.output_tokens_details, `${name}: thinking tokens`);
			assert.ok(!("cache_creation" in out.usage) || out.usage.cache_creation.cache_creation === undefined, `${name}: no nested junk`);
		});
	}

	it("counts the figures the samples are known for", () => {
		const first = parseSse(readFixture("001-v1-messages.json").body).out;
		assert.equal(first.toolCalls, true);
		assert.equal(first.finishReason, "tool_use");
		assert.equal(first.usage.cache_read_input_tokens, 0);
		assert.equal(first.usage.cache_creation_input_tokens, 1296);
		assert.equal(first.usage.input_tokens, 4);
		assert.equal(first.usage.output_tokens, 70);

		const second = parseSse(readFixture("002-v1-messages.json").body).out;
		assert.equal(second.finishReason, "end_turn");
		assert.equal(second.usage.cache_read_input_tokens, 1296);
		assert.equal(second.usage.cache_creation_input_tokens, 112);
		assert.ok(second.reasoningChars > 0, "the thinking deltas were counted");
		assert.equal(second.usage.output_tokens_details.thinking_tokens, 359);

		// 004 replays 003 exactly: everything is read and nothing is written.
		const replay = parseSse(readFixture("004-v1-messages.json").body).out;
		assert.equal(replay.usage.cache_read_input_tokens, 1830);
		assert.equal(replay.usage.cache_creation_input_tokens, 0);
	});

	it("ignores ping events and stops at message_stop", () => {
		const out: any = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
		assert.equal(reduceAnthropicEvent(out, { type: "ping" }), false);
		assert.equal(out.text, "");
		reduceAnthropicEvent(out, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a" } });
		reduceAnthropicEvent(out, { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "bb" } });
		reduceAnthropicEvent(out, { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "s" } });
		assert.equal(out.text, "a");
		assert.equal(out.reasoningChars, 2);
		assert.equal(reduceAnthropicEvent(out, { type: "message_stop" }), true);
	});

	it("treats a tool_use block or its argument deltas as a tool call", () => {
		const started: any = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
		reduceAnthropicEvent(started, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "bash" } });
		assert.equal(started.toolCalls, true);
		const partial: any = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
		reduceAnthropicEvent(partial, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } });
		assert.equal(partial.toolCalls, true);
	});

	it("throws on an error event, and does not lose the text read before it", () => {
		const out: any = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
		reduceAnthropicEvent(out, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "so far" } });
		assert.throws(() => reduceAnthropicEvent(out, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), /overloaded_error/);
		assert.equal(out.text, "so far");
	});

	it("does not let a null field erase a usage figure already read", () => {
		const out: any = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
		reduceAnthropicEvent(out, { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 5 } } });
		reduceAnthropicEvent(out, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3, cache_read_input_tokens: null } });
		assert.equal(out.usage.input_tokens, 10);
		assert.equal(out.usage.cache_read_input_tokens, 5);
		assert.equal(out.usage.output_tokens, 3);
	});
});

describe("streamAnthropicSummary", () => {
	const sseResponse = (events: any[], status = 200, text?: string) =>
		new Response(
			status === 200
				? events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")
				: (text ?? JSON.stringify({ type: "error", error: { type: "api_error", message: "nope" } })),
			{ status, headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" } },
		);

	it("reads a whole stream and reports the elapsed time", async () => {
		const calls: any[] = [];
		const impl = (async (url: string, init: any) => {
			calls.push({ url, init });
			return sseResponse([
				{ type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 90, cache_creation_input_tokens: 10 } } },
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "## Goal\n" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
				{ type: "message_stop" },
			]);
		}) as unknown as typeof fetch;
		const out = await streamAnthropicSummary("http://x/v1/messages?beta=true", {}, {}, undefined, impl, 0);
		assert.equal(out.text, "## Goal\ndone");
		assert.equal(out.finishReason, "end_turn");
		assert.equal(out.usage.cache_read_input_tokens, 90);
		assert.equal(out.usage.output_tokens, 12);
		assert.equal(calls.length, 1);
	});

	it("raises the recorded 400 as a request failure carrying the server's message", async () => {
		const impl = (async () => sseResponse([], 400, '{"type":"error","error":{"type":"api_error","message":"Upstream request failed: Model is unavailable."}}')) as unknown as typeof fetch;
		await assert.rejects(streamAnthropicSummary("http://x/v1/messages?beta=true", {}, {}, undefined, impl, 0), /HTTP 400.*Model is unavailable/);
	});

	it("raises an error event that arrives mid-stream", async () => {
		const impl = (async () =>
			sseResponse([
				{ type: "message_start", message: { usage: { input_tokens: 1 } } },
				{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
			])) as unknown as typeof fetch;
		await assert.rejects(streamAnthropicSummary("http://x/v1/messages?beta=true", {}, {}, undefined, impl, 0), /overloaded_error/);
	});

	it("cancels the response reader when an error event throws", async () => {
		let cancelled = false;
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n' +
							'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
					),
				);
			},
			cancel() {
				cancelled = true;
			},
		});
		const impl = (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
		await assert.rejects(streamAnthropicSummary("http://x/v1/messages?beta=true", {}, {}, undefined, impl, 0), /overloaded_error/);
		assert.equal(cancelled, true);
	});

	it("gives up when the stream goes silent past the idle limit", async () => {
		const impl = (async (_url: string, init: any) => {
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n'));
					init.signal.addEventListener("abort", () => controller.error(init.signal.reason));
					// never closes: the idle timer has to be what ends it
				},
			});
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as unknown as typeof fetch;
		await assert.rejects(streamAnthropicSummary("http://x/v1/messages?beta=true", {}, {}, undefined, impl, 60), /no data from the server for 0.06 s/);
	});
});

describe("what the stop reason means", () => {
	const ok = { text: "a summary", reasoningChars: 0, toolCalls: false, finishReason: "end_turn", ms: 1 };
	it("accepts end_turn", () => assert.equal(anthropicStopProblem(ok as any, 4096), undefined));
	it("rejects a capped summary by name", () =>
		assert.equal(anthropicStopProblem({ ...ok, finishReason: "max_tokens" } as any, 4096), "the summary hit the max_tokens cap (4,096)"));
	it("rejects a tool call", () => assert.equal(anthropicStopProblem({ ...ok, toolCalls: true } as any, 4096), "the summary called a tool"));
	it("rejects a refusal by its stop_reason", () =>
		assert.equal(anthropicStopProblem({ ...ok, finishReason: "refusal" } as any, 4096), "the summary stopped with stop_reason refusal"));
	it("rejects a stream that never reported one", () =>
		assert.equal(anthropicStopProblem({ ...ok, finishReason: undefined } as any, 4096), "the summary stream ended without a stop_reason"));
	it("rejects an empty summary", () => assert.equal(anthropicStopProblem({ ...ok, text: "   " } as any, 4096), "the summary came back empty"));
	it("checks the tool call before the stop reason, so a capped tool turn reads as a tool call", () =>
		assert.equal(anthropicStopProblem({ ...ok, toolCalls: true, finishReason: "max_tokens" } as any, 4096), "the summary called a tool"));
});

describe("anthropic usage and cost", () => {
	const model = { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
	it("counts the four token fields and totals them", () => {
		const usage = toAnthropicUsage({ usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 200 } } as any, model);
		assert.equal(usage.input, 100);
		assert.equal(usage.output, 50);
		assert.equal(usage.cacheRead, 900);
		assert.equal(usage.cacheWrite, 200);
		assert.equal(usage.totalTokens, 1250);
	});
	it("prices the 1-hour writes at twice the input rate and the rest at the write rate", () => {
		const usage = toAnthropicUsage(
			{ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 400 } } } as any,
			model,
		);
		// 600 at 3.75/M plus 400 at 2*3/M
		assert.equal(usage.cost.cacheWrite, (600 * 3.75 + 400 * 6) / 1e6);
		assert.equal(usage.cost.total, usage.cost.cacheWrite);
	});
	it("reads the reused count from cache_read_input_tokens", () => {
		assert.equal(anthropicCachedTokens({ usage: { cache_read_input_tokens: 1234 } } as any), 1234);
		assert.equal(anthropicCachedTokens({} as any), 0);
	});
	it("splits reasoning from summary on the anthropic field names", () => {
		const split = splitOutput({ usage: { output_tokens: 500, output_tokens_details: { thinking_tokens: 320 } } } as any, "anthropic-messages");
		assert.equal(split.reasoningTokens, 320);
		assert.equal(split.summaryTokens, 180);
		assert.match(split.reasoningLabel, /320 reasoning tokens/);
	});
	it("falls back to chars when the server reports no thinking tokens", () => {
		// No thinking reported and none counted: the whole output is the summary and there is no reasoning.
		const split = splitOutput({ text: "", reasoningChars: 0, usage: { output_tokens: 400 } } as any, "anthropic-messages");
		assert.equal(split.summaryTokens, 400);
		assert.equal(split.reasoningTokens, undefined);
		assert.equal(split.reasoningLabel, "no reasoning");
		// Chars counted but no token figure from the server: labelled as chars, not tokens.
		const byChars = splitOutput({ text: "", reasoningChars: 250, usage: { output_tokens: 400 } } as any, "anthropic-messages");
		assert.equal(byChars.summaryTokens, undefined);
		assert.match(byChars.reasoningLabel, /~250 reasoning chars/);
	});
});

// ---------------------------------------------------------------------------
// The hot path on an anthropic-messages model
// ---------------------------------------------------------------------------

function wire() {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, any>();
	const entries: any[] = [];
	piHotCompact({
		on: (name: string, fn: Function) => handlers.set(name, fn),
		registerCommand: (name: string, spec: any) => commands.set(name, spec),
		appendEntry: (customType: string, data: any) => entries.push({ customType, data }),
	});
	return { handlers, commands, entries };
}

function anthropicCtx(overrides: any = {}) {
	const messages: string[] = [];
	const model = {
		api: "anthropic-messages",
		id: "claude-haiku-5-5",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		contextWindow: 200_000,
		maxTokens: 8192,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		...(overrides.model ?? {}),
	};
	return {
		hasUI: true,
		messages,
		ui: { notify: (m: string) => messages.push(m) },
		model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-ant-api03-fresh", headers: {} }) },
		cwd: process.cwd(),
		...overrides,
		modelRegistry: overrides.modelRegistry ?? { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-ant-api03-fresh", headers: {} }) },
	} as any;
}

const SUMMARY_EVENTS = [
	{ type: "message_start", message: { usage: { input_tokens: 40, cache_read_input_tokens: 3_000, cache_creation_input_tokens: 120 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "pondering" } },
	{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "## Goal\n" } },
	{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Count lines." } },
	{ type: "content_block_stop", index: 1 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 90, output_tokens_details: { thinking_tokens: 30 } } },
	{ type: "message_stop" },
];

function anthropicSse(events: any[] = SUMMARY_EVENTS, status = 200) {
	const calls: { url: string; init: any }[] = [];
	const impl = (async (url: string, init: any) => {
		calls.push({ url, init });
		if (url.endsWith("/models")) return new Response("no", { status: 404 });
		if (status !== 200) return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "down" } }), { status, headers: { "content-type": "application/json" } });
		return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	return { impl, calls };
}

const compactEvent = (over: any = {}) => ({
	reason: "threshold",
	preparation: { tokensBefore: 40_000, firstKeptEntryId: "e9", fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() }, ...over.preparation },
	branchEntries: over.branchEntries ?? [],
	customInstructions: over.customInstructions,
	signal: over.signal ?? new AbortController().signal,
});

/** Capture an agent turn on the anthropic path and compact it. */
async function run(opts: { events?: any[]; status?: number; settings?: any; ctx?: any; since?: any[] } = {}) {
	const { handlers } = wire();
	const c = opts.ctx ?? anthropicCtx();
	handlers.get("before_provider_headers")!({ headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "context-1m-2025-08-07" } }, c);
	handlers.get("before_provider_request")!({ payload: capturedPayload() }, c);
	for (const message of opts.since ?? [asst([{ type: "text", text: "a.txt has 2 lines." }])]) handlers.get("message_end")!({ message }, c);
	const { impl, calls } = anthropicSse(opts.events, opts.status);
	const result = await hotCompact(compactEvent(), c, { ...SETTINGS, ...(opts.settings ?? {}) }, impl);
	return { result, calls, ctx: c, handlers };
}

describe("the hot path on anthropic-messages", () => {
	beforeEach(() => resetState());

	it("summarizes the whole conversation even when pi names a cut point: a cut would drop pi's cache breakpoint", async () => {
		const { handlers } = wire();
		const c = anthropicCtx();
		handlers.get("before_provider_request")!({ payload: capturedPayload() }, c);
		handlers.get("message_end")!({ message: asst([{ type: "text", text: "a.txt has 2 lines." }]) }, c);
		const { impl, calls } = anthropicSse();
		const result = await hotCompact(compactEvent({ preparation: { messagesToSummarize: [user("Count lines in a.txt")] } }), c, SETTINGS, impl);
		const hc = result.compaction.details.hotCompact;
		assert.equal(hc.cutAt, undefined);
		assert.match(hc.whole, /anthropic-messages/);
		// The reply since the capture, then the instruction as its own user turn.
		assert.equal(JSON.parse(calls[0].init.body).messages.length, capturedPayload().messages.length + 2);
	});

	it("replays the captured request with the new turns and the instruction appended", async () => {
		const { result, calls } = await run();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages?beta=true");
		const body = JSON.parse(calls[0].init.body);
		assert.equal(body.max_tokens, SETTINGS.maxTokens);
		assert.equal(body.stream, true);
		assert.deepEqual(body.system, capturedPayload().system);
		assert.deepEqual(body.tools, capturedPayload().tools);
		assert.deepEqual(body.thinking, capturedPayload().thinking, "thinking is left exactly as pi sent it");
		assert.deepEqual(body.output_config, capturedPayload().output_config);
		// captured 3 + the encoded reply, with the instruction starting its own user turn after it
		assert.equal(body.messages.length, 5);
		assert.equal(body.messages.at(-1).role, "user");
		assert.match(body.messages.at(-1).content, /structured context checkpoint/);
		assert.ok((result as any).compaction.summary.includes("Count lines."));
	});

	it("sends the fresh key as x-api-key and keeps the captured version and betas", async () => {
		const { calls } = await run();
		const h = calls[0].init.headers;
		assert.equal(h["x-api-key"], "sk-ant-api03-fresh");
		assert.equal(h.authorization, undefined);
		assert.equal(h["anthropic-version"], "2023-06-01");
		assert.equal(h["anthropic-beta"], "context-1m-2025-08-07");
	});

	it("reports reuse from cache_read_input_tokens and the creation alongside it", async () => {
		const { result } = await run();
		const details = (result as any).compaction.details.hotCompact;
		assert.equal(details.cachedTokens, 3_000);
		assert.equal(details.cacheCreationTokens, 120);
		assert.equal(details.promptTokens, 40 + 3_000 + 120);
		assert.equal(details.completionTokens, 90);
		assert.equal(details.summaryTokens, 60);
		assert.equal(details.reasoningTokens, 30);
		assert.equal((result as any).compaction.usage.cacheRead, 3_000);
		assert.equal((result as any).compaction.usage.cacheWrite, 120);
		assert.match(state.last!, /reused 3000 of 3160 prompt tokens \(95%\), wrote 120 to the cache/);
		assert.match(state.last!, /60-token summary \+ 30 reasoning tokens/);
	});

	it("falls back when reasoning is off, and never touches the captured thinking", async () => {
		const { result, calls } = await run({ settings: { reasoning: "off" } });
		assert.equal(result, undefined);
		assert.equal(calls.length, 0, "nothing was sent");
		assert.match(state.last!, /reasoning "off" is not implemented for anthropic-messages/);
	});

	it("falls back on the compat flags that rewrite the transcript", async () => {
		for (const flag of ["supportsMidConvoEffort", "supportsMidConvoSystemMessages", "supportsMidConvoToolChanges"]) {
			resetState();
			const { result, calls } = await run({ ctx: anthropicCtx({ model: { ...anthropicCtx().model, compat: { [flag]: true } } }) });
			assert.equal(result, undefined, flag);
			assert.equal(calls.length, 0, `${flag}: nothing was sent`);
			assert.match(state.last!, new RegExp(`compat ${flag} is not reproduced`));
		}
	});

	it("falls back on a Claude Code OAuth key, which renames the tools on replay", async () => {
		const c = anthropicCtx({ modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-ant-oat01-abc", headers: {} }) } });
		const { result, calls } = await run({ ctx: c });
		assert.equal(result, undefined);
		assert.equal(calls.length, 0);
		assert.match(state.last!, /OAuth key renames the tool names/);
	});

	it("falls back when a turn cannot be encoded", async () => {
		const { result, calls } = await run({ since: [toolResult("tu_9", "", false, [{ type: "image", mimeType: "image/png", data: "AA" }])] });
		assert.equal(result, undefined);
		assert.equal(calls.length, 0);
		assert.match(state.last!, /cannot encode a tool result with an image/);
	});

	it("falls back when the summary called a tool", async () => {
		const { result } = await run({
			events: [
				{ type: "message_start", message: { usage: { input_tokens: 1 } } },
				{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "bash" } },
				{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
				{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
				{ type: "message_stop" },
			],
		});
		assert.equal(result, undefined);
		assert.match(state.last!, /the summary called a tool/);
	});

	it("falls back when the summary hit the cap", async () => {
		const { result } = await run({ events: [...SUMMARY_EVENTS.slice(0, -2), { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 8192 } }, { type: "message_stop" }] });
		assert.equal(result, undefined);
		assert.match(state.last!, /the summary hit the max_tokens cap \(8,192\)/);
	});

	it("falls back on a refusal", async () => {
		const { result } = await run({ events: [...SUMMARY_EVENTS.slice(0, -2), { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 3 } }, { type: "message_stop" }] });
		assert.equal(result, undefined);
		assert.match(state.last!, /stopped with stop_reason refusal/);
	});

	it("falls back on a stream that ends without a stop_reason", async () => {
		const { result } = await run({ events: SUMMARY_EVENTS.slice(0, -2) });
		assert.equal(result, undefined);
		assert.match(state.last!, /ended without a stop_reason/);
	});

	it("falls back on an empty summary", async () => {
		const events = SUMMARY_EVENTS.map((e) => (e.type === "content_block_delta" && e.delta?.type === "text_delta" ? { ...e, delta: { type: "text_delta", text: "  " } } : e));
		const { result } = await run({ events });
		assert.equal(result, undefined);
		assert.match(state.last!, /came back empty/);
	});

	it("falls back when the server answers an error", async () => {
		const { result } = await run({ status: 400 });
		assert.equal(result, undefined);
		assert.match(state.last!, /summary request failed \(HTTP 400/);
	});

	it("keeps pi's cut point and the summary text it produced", async () => {
		const { result } = await run();
		const compaction = (result as any).compaction;
		assert.equal(compaction.firstKeptEntryId, "e9");
		assert.equal(compaction.tokensBefore, 40_000);
		assert.ok(compaction.summary.startsWith("## Goal\nCount lines."), compaction.summary);
	});

	it("names the API on the status line, so /hot-compact shows which path is live", async () => {
		const { commands } = wire();
		await run();
		let out = "";
		const c = anthropicCtx({ hasUI: true, ui: { notify: (m: string) => (out += m) } });
		await commands.get("hot-compact")!.handler("status", c);
		assert.match(out, /captured request: claude-haiku-5-5 on anthropic-messages/);
		assert.match(out, /profile \*claude-\*:/);
	});
});

describe("the encoding check on anthropic-messages", () => {
	beforeEach(() => resetState());

	it("counts a match against what pi actually sent next, ignoring where the breakpoint moved", () => {
		const { handlers } = wire();
		const c = anthropicCtx();
		const p = capturedPayload();
		handlers.get("before_provider_request")!({ payload: p }, c);
		handlers.get("message_end")!({ message: asst([{ type: "text", text: "two lines" }]) }, c);
		const mine = encodeAnthropicMessages([asst([{ type: "text", text: "two lines" }])]);
		assert.equal(mine.length, 1);
		// pi marks the last block of the newest user message, so the reply it sent carries one.
		const next = { ...p, messages: [...p.messages, plain(mine)[0], { role: "user", content: [{ type: "text", text: "go on", cache_control: { type: "ephemeral" } }] }] };
		handlers.get("before_provider_request")!({ payload: next }, c);
		assert.deepEqual([state.checks.ok, state.checks.mismatched], [1, 0]);
		assert.equal(state.api, "anthropic-messages");
	});

	it("counts a difference and reports it once", () => {
		const { handlers } = wire();
		const c = anthropicCtx();
		let p = capturedPayload();
		handlers.get("before_provider_request")!({ payload: p }, c);
		for (let i = 0; i < 2; i++) {
			handlers.get("message_end")!({ message: asst([{ type: "text", text: `reply ${i}` }]) }, c);
			p = { ...p, messages: [...p.messages, { role: "assistant", content: [{ type: "text", text: `something else ${i}` }] }, { role: "user", content: "next" }] };
			handlers.get("before_provider_request")!({ payload: p }, c);
		}
		assert.deepEqual([state.checks.ok, state.checks.mismatched], [0, 2]);
		assert.match(state.checks.firstMismatch!, /something else 0/);
	});

	it("skips the comparison when the model rewrites the transcript with effort markers", () => {
		const { handlers } = wire();
		const c = anthropicCtx({ model: { ...anthropicCtx().model, compat: { supportsMidConvoEffort: true } } });
		const p = capturedPayload();
		handlers.get("before_provider_request")!({ payload: p }, c);
		handlers.get("message_end")!({ message: asst([{ type: "text", text: "x" }]) }, c);
		handlers.get("before_provider_request")!({ payload: { ...p, messages: [...p.messages, { role: "system", content: [], output_config: { effort: "high" } }] } }, c);
		assert.deepEqual([state.checks.ok, state.checks.mismatched, state.checks.unencodable], [0, 0, 0]);
	});
});

// ---------------------------------------------------------------------------
// End to end against mock_llm --engine anthropic
// ---------------------------------------------------------------------------

describe("against mock_llm --engine anthropic", () => {
	let mock: Mock;
	before(async () => {
		mock = await startMock(["--engine", "anthropic", "--model", "claude-haiku-5-5"]);
	});
	after(async () => {
		await mock?.stop();
	});
	/**
	 * Clear the cache too, not just the log: the anthropic cache outlives `/requests/clear`, so a
	 * second test that warms the same prefix would read what the first one wrote and see a reuse
	 * its own request did not cause.
	 */
	beforeEach(async () => {
		resetState();
		await fetch(`${mock.url}/__mock/reset`, { method: "POST" });
	});

	/**
	 * The agent turn's request, marked the way pi marks one: a breakpoint on the tools, on the
	 * system prompt and on the last block of the newest message. The mock, like Anthropic, caches
	 * only up to a marked breakpoint — a request that marks nothing reads nothing back.
	 */
	const warmPayload = () => ({
		model: "claude-haiku-5-5",
		messages: [{ role: "user", content: [{ type: "text", text: `Count the lines in a.txt. ${"context ".repeat(400)}`, cache_control: { type: "ephemeral" } }] }],
		system: [{ type: "text", text: `You are a coding agent. ${"rules ".repeat(300)}`, cache_control: { type: "ephemeral" } }],
		tools: [{ name: "bash", description: "Run a command", input_schema: { type: "object", properties: { cmd: { type: "string" } } }, cache_control: { type: "ephemeral" } }],
		max_tokens: 8192,
		stream: true,
	});

	/** Send the agent turn straight at the mock so its cache holds this exact prefix. */
	async function warm(payload: any): Promise<string> {
		const res = await fetch(`${mock.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
		assert.equal(res.status, 200);
		const text = await res.text();
		return text
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => JSON.parse(l.slice(5).trim()))
			.filter((e: any) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
			.map((e: any) => e.delta.text)
			.join("");
	}

	it("compacts against the cached prefix and reuses it", async () => {
		const payload = warmPayload();
		const reply = await warm(payload);
		assert.ok(reply.length > 0, "the agent turn answered");
		const first = (await mock.requests()).at(-1);
		assert.equal(first.cache.cachedTokens, 0, "the first turn has nothing cached");
		assert.ok(first.cache.createdTokens > 0, "and writes the cache");

		const { handlers } = wire();
		const c = anthropicCtx({ model: { ...anthropicCtx().model, baseUrl: `${mock.url}` } });
		handlers.get("before_provider_headers")!({ headers: {} }, c);
		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: asst([{ type: "text", text: reply }]) }, c);

		const result = await hotCompact(compactEvent(), c, SETTINGS);
		assert.ok(result, state.last);
		const summaryRequest = (await mock.requests()).at(-1);
		assert.equal(summaryRequest.path, "/v1/messages");
		assert.equal(summaryRequest.body.max_tokens, payload.max_tokens, "the cap equals the captured one, so the settings segment is unchanged");
		assert.ok(summaryRequest.cache.cachedTokens > 0, `the summary read the cache: ${JSON.stringify(summaryRequest.cache)}`);
		assert.ok(summaryRequest.cache.cachedTokens >= first.cache.createdTokens, "the whole cached prefix was read, not part of it");
		assert.ok(summaryRequest.usage.cache_read_input_tokens > 0);
		assert.equal((result as any).compaction.usage.cacheRead, summaryRequest.usage.cache_read_input_tokens);
		assert.match(state.last!, /reused \d+ of \d+ prompt tokens/);
	});

	it("sends the payload's betas as anthropic-beta, not in the body", async () => {
		const payload = { ...warmPayload(), betas: ["interleaved-thinking-2025-05-14"] };
		await warm(payload);
		const { handlers } = wire();
		const c = anthropicCtx({ model: { ...anthropicCtx().model, baseUrl: mock.url } });
		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: user("what now?") }, c);
		const result = await hotCompact(compactEvent(), c, SETTINGS);
		assert.ok(result, state.last);
		const sent = (await mock.requests()).at(-1);
		assert.equal(sent.body.betas, undefined, "betas is an SDK parameter, not a body field");
		assert.match(sent.headers["anthropic-beta"] ?? "", /interleaved-thinking-2025-05-14/);
	});

	it("appends only the new turns: the prefix the mock cached is untouched", async () => {
		const payload = warmPayload();
		const reply = await warm(payload);
		const first = (await mock.requests()).at(-1);

		const { handlers } = wire();
		const c = anthropicCtx({ model: { ...anthropicCtx().model, baseUrl: mock.url } });
		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: asst([{ type: "text", text: reply }]) }, c);
		await hotCompact(compactEvent(), c, SETTINGS);

		const sent = (await mock.requests()).at(-1).body;
		// Everything pi sent is still there, byte for byte, with the new turns after it.
		assert.deepEqual(sent.messages.slice(0, payload.messages.length), payload.messages);
		assert.deepEqual(sent.system, payload.system);
		assert.deepEqual(sent.tools, payload.tools);
		assert.ok(sent.messages.length > payload.messages.length, "the new turns were appended");
		const summary = (await mock.requests()).at(-1);
		assert.equal(summary.cache.createdTokens, 0, "nothing up to the last breakpoint had to be written again");
		assert.ok(summary.cache.inputTokens > 0, "the appended tail was charged as fresh input");
		assert.equal(summary.cache.cachedTokens, first.cache.createdTokens);
		assert.ok(first.cache.createdTokens > 0);
	});

	it("answers a scenario tag in the appended turn, so the fallbacks are reachable end to end", async () => {
		const payload = warmPayload();
		await warm(payload);
		const { handlers } = wire();
		const c = anthropicCtx({ model: { ...anthropicCtx().model, baseUrl: mock.url } });
		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: user("what now? [mock:tool-call]") }, c);
		const result = await hotCompact(compactEvent(), c, SETTINGS);
		assert.equal(result, undefined);
		assert.match(state.last!, /the summary called a tool/);
	});

	it("falls back end to end when the summary stream is cut off", async () => {
		const payload = warmPayload();
		await warm(payload);
		const { handlers } = wire();
		const c = anthropicCtx({ model: { ...anthropicCtx().model, baseUrl: mock.url } });
		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: user("what now? [mock:length]") }, c);
		const result = await hotCompact(compactEvent(), c, { ...SETTINGS, maxTokens: 8192 });
		assert.equal(result, undefined);
		assert.match(state.last!, /max_tokens cap|stopped with stop_reason/);
	});
});
