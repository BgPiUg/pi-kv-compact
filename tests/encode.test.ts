import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { encodeMessages, sanitize, Unencodable } from "../extensions/encode.ts";
import { cachedTokens } from "../extensions/request.ts";

/** pi-ai's encoder with the default compat (every flag off), the reference to match. */
const MODEL = { provider: "halogen-flash-server", id: "m", api: "openai-completions", reasoning: true, input: ["text"] };
const reference = (messages: any[]) => convertMessages(MODEL as any, { messages } as any, {} as any, {});

const ts = 1_792_000_000_000;
const user = (content: any) => ({ role: "user", content, timestamp: ts });
const assistant = (content: any[], stopReason = "stop", model = MODEL) => ({
	role: "assistant",
	content,
	api: model.api,
	provider: model.provider,
	model: model.id,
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

describe("encodeMessages mirrors pi-ai's cross-model rules", () => {
	it("drops thinking from another model, as transformMessages does", () => {
		const foreign = assistant([thinking("another model's thought"), { type: "text", text: "answer" }], "stop", { ...MODEL, provider: "other", id: "other" });
		const opts = { reasoning: true, provider: MODEL.provider, api: MODEL.api, model: MODEL.id };
		const theirs = convertMessages(MODEL as any, { messages: transformMessages([foreign], MODEL as any) } as any, {} as any, {});
		assert.deepEqual(encodeMessages([foreign], opts), theirs);
		assert.deepEqual(encodeMessages([foreign], opts), [{ role: "assistant", content: "answer" }]);
	});
});

/**
 * The DeepSeek shape pi-workflow-research runs: `opencode-go/deepseek-v4.1-flash`, whose compat
 * carries `requiresReasoningContentOnAssistantMessages` and `thinkingFormat: "deepseek"`.
 * pi-ai writes `reasoning_content: ""` on every assistant message that has no reasoning field of
 * that name, last, after `tool_calls` and `reasoning_details` (openai-completions.js:1049), and
 * renames a first thinking block's `"reasoning"` signature to `reasoning_content` on
 * `opencode-go` (:1006). Key order is part of the bytes, so the tests compare the serialized
 * messages, not only their contents.
 */
const DEEPSEEK = {
	provider: "opencode-go",
	id: "deepseek-v4.1-flash",
	api: "openai-completions",
	reasoning: true,
	input: ["text"],
	compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" },
};
const DEEPSEEK_OPTS = { reasoning: true, provider: "opencode-go", requiresReasoningContentOnAssistantMessages: true };
const deepSeekReference = (messages: any[], model: any = DEEPSEEK) => convertMessages(model as any, { messages } as any, model.compat as any, {});

/** Byte-for-byte equality, which is what the cached prefix rests on: same keys, same order.
 */
const assertSameBytes = (mine: any[], theirs: any[], label: string) => {
	assert.equal(JSON.stringify(mine), JSON.stringify(theirs), label);
	assert.deepEqual(mine.map((m: any) => Object.keys(m)), theirs.map((m: any) => Object.keys(m)), `${label}: key order`);
};

describe("encodeMessages matches pi-ai's convertMessages for DeepSeek", () => {
	const dsCases: Record<string, { messages: any[]; opts: any; model?: any }> = {
		"an assistant message with no thinking gets reasoning_content \"\"": {
			messages: [user("q"), assistant([{ type: "text", text: "Answer." }], "stop", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"a thinking block signed reasoning is renamed to reasoning_content": {
			messages: [user("q"), assistant([{ type: "thinking", thinking: "Let me think.", thinkingSignature: "reasoning" }, { type: "text", text: "Answer." }], "stop", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"a reasoning_content signature fills the field, so no empty one is added": {
			messages: [user("q"), assistant([thinking("T"), { type: "text", text: "A." }], "stop", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"a reasoning_text signature keeps its field and reasoning_content follows last": {
			messages: [user("q"), assistant([{ type: "thinking", thinking: "T", thinkingSignature: "reasoning_text" }, { type: "text", text: "A." }], "stop", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"thinking with no signature sends no reasoning, so the empty field is added": {
			messages: [user("q"), assistant([{ type: "thinking", thinking: "hidden" }, { type: "text", text: "A." }], "stop", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"a tool call with no thinking gets reasoning_content after tool_calls": {
			messages: [
				user("q"),
				assistant([call("c1", "bash", { command: "wc -l a.txt" })], "toolUse", DEEPSEEK),
				toolResult("c1", "2 a.txt"),
			],
			opts: DEEPSEEK_OPTS,
		},
		"a tool call with reasoning-signed thinking puts the reasoning before tool_calls": {
			messages: [
				user("q"),
				assistant([{ type: "thinking", thinking: "Two calls.", thinkingSignature: "reasoning" }, call("c1", "bash", { command: "ls" })], "toolUse", DEEPSEEK),
				toolResult("c1", "a"),
			],
			opts: DEEPSEEK_OPTS,
		},
		"a tool call with reasoning_text thinking puts reasoning_content last": {
			messages: [
				user("q"),
				assistant([{ type: "thinking", thinking: "T", thinkingSignature: "reasoning_text" }, call("c1", "bash", {})], "toolUse", DEEPSEEK),
				toolResult("c1", "a"),
			],
			opts: DEEPSEEK_OPTS,
		},
		"an unanswered tool call still gets the empty reasoning field": {
			messages: [user("q"), assistant([call("c1", "bash", { x: 1 })], "toolUse", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"several thinking blocks join under the first block's renamed field": {
			messages: [user("q"), assistant([{ type: "thinking", thinking: "a", thinkingSignature: "reasoning" }, thinking("b"), { type: "text", text: "z" }], "stop", DEEPSEEK)],
			opts: DEEPSEEK_OPTS,
		},
		"an aborted turn is left out, as everywhere else": {
			messages: [user("q"), assistant([{ type: "thinking", thinking: "T", thinkingSignature: "reasoning" }, { type: "text", text: "p" }], "aborted", DEEPSEEK), user("again")],
			opts: DEEPSEEK_OPTS,
		},
		"a non-reasoning model gets no reasoning_content": {
			messages: [user("q"), assistant([{ type: "text", text: "A." }], "stop", { ...DEEPSEEK, reasoning: false })],
			opts: { ...DEEPSEEK_OPTS, reasoning: false },
			model: { ...DEEPSEEK, reasoning: false },
		},
		"a non-reasoning model still gets the renamed thinking field": {
			messages: [user("q"), assistant([{ type: "thinking", thinking: "T", thinkingSignature: "reasoning" }, { type: "text", text: "A." }], "stop", { ...DEEPSEEK, reasoning: false })],
			opts: { ...DEEPSEEK_OPTS, reasoning: false },
			model: { ...DEEPSEEK, reasoning: false },
		},
		"the flag off sends no reasoning_content": {
			messages: [user("q"), assistant([{ type: "text", text: "A." }], "stop", { ...DEEPSEEK, compat: { thinkingFormat: "deepseek" } })],
			opts: { reasoning: true, provider: "opencode-go" },
			model: { ...DEEPSEEK, compat: { thinkingFormat: "deepseek" } },
		},
	};
	for (const [name, { messages, opts, model }] of Object.entries(dsCases)) {
		it(name, () => {
			assertSameBytes(encodeMessages(messages, opts), deepSeekReference(messages, model ?? DEEPSEEK), name);
			// The tail on its own must encode the same as inside the whole conversation.
			const tail = messages.slice(1);
			const whole = deepSeekReference(messages, model ?? DEEPSEEK);
			assertSameBytes(encodeMessages(tail, opts), whole.slice(whole.length - encodeMessages(tail, opts).length), `${name}: tail`);
		});
	}

	it("the rename is the provider's, not the flag's: another provider keeps the reasoning field", () => {
		// pi-ai renames only for opencode-go; the DeepSeek flag on its own still adds the empty field.
		const model = { ...DEEPSEEK, provider: "deepseek" };
		const messages = [user("q"), assistant([{ type: "thinking", thinking: "T", thinkingSignature: "reasoning" }, { type: "text", text: "A." }], "stop", model)];
		const opts = { reasoning: true, provider: "deepseek", requiresReasoningContentOnAssistantMessages: true };
		const mine = encodeMessages(messages, opts);
		assertSameBytes(mine, deepSeekReference(messages, model), "provider deepseek");
		assert.equal(mine[1].reasoning, "T", "the reasoning field keeps its own name off opencode-go");
		assert.equal(mine[1].reasoning_content, "", "and the flag adds the empty reasoning_content last");
		assert.deepEqual(Object.keys(mine[1]), ["role", "content", "reasoning", "reasoning_content"]);
	});

	it("the samples' own assistant messages round-trip through the encoder", () => {
		// The key order of the assistant messages in the opencode DeepSeek samples: a tool-call turn
		// as (role, content, tool_calls, reasoning_content) and an answer as
		// (role, content, reasoning_content), which is what pi-ai and this encoder both produce.
		const toolTurn = encodeMessages([assistant([call("c1", "read", { path: "notes.txt" })], "toolUse", DEEPSEEK)], DEEPSEEK_OPTS);
		assert.deepEqual(Object.keys(toolTurn[0]), ["role", "content", "tool_calls", "reasoning_content"]);
		const answer = encodeMessages([assistant([{ type: "thinking", thinking: "Days to the deadline.", thinkingSignature: "reasoning" }, { type: "text", text: "**BLUE HERON**" }], "stop", DEEPSEEK)], DEEPSEEK_OPTS);
		assert.deepEqual(Object.keys(answer[0]), ["role", "content", "reasoning_content"]);
		assert.equal(answer[0].reasoning_content, "Days to the deadline.", "the renamed field carries the thinking text, not an empty string");
	});
});

/**
 * A deterministic randomized differential against pi-ai, on top of the hand-written cases: the
 * cases show the intended shapes, this shows no shape in the generator's range drifts. The seed is
 * fixed, so a failure reproduces exactly. A round the encoder refuses (a structured reasoning
 * signature, a tool-call `thoughtSignature`) counts as safe: refusing means the hot path falls
 * back rather than sending something pi did not send.
 */
describe("encodeMessages matches pi-ai on generated transcripts", () => {
	const TEXTS = ["a", "hello world", "  ", "", "multi\nline", "héllo 🙈"];
	const SIGS = ["reasoning", "reasoning_content", "reasoning_text", "plain", "", undefined];

	/** A small LCG: same numbers every run, no clock and no entropy source. */
	const makeRng = (start: number) => {
		let state = start;
		const rnd = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
		return { rnd, int: (n: number) => Math.floor(rnd() * n), pick: <T>(a: T[]): T => a[Math.floor(rnd() * a.length) % a.length] };
	};

	const genBlock = (rng: ReturnType<typeof makeRng>, i: number): any => {
		const kind = rng.pick(["text", "thinking", "toolCall"] as const);
		if (kind === "text") return { type: "text", text: rng.pick(TEXTS) };
		if (kind === "thinking") {
			const block: any = { type: "thinking", thinking: rng.pick(TEXTS) };
			const sig = rng.pick(SIGS);
			if (sig !== undefined) block.thinkingSignature = sig;
			// A structured signature is the case the encoder refuses rather than guesses at.
			if (rng.rnd() < 0.12) block.thinkingSignature = JSON.stringify([{ type: "reasoning.text", text: "x", format: "unknown" }]);
			if (rng.rnd() < 0.08) block.redacted = true;
			return block;
		}
		const call: any = { type: "toolCall", id: `c${i}-${rng.int(1000)}`, name: rng.pick(["bash", "read", "edit"]), arguments: { x: rng.int(9), s: "v" } };
		if (rng.rnd() < 0.08) call.thoughtSignature = "encrypted-thinking";
		return call;
	};

	const genMessage = (rng: ReturnType<typeof makeRng>, i: number, provider: string, modelId: string): any => {
		const role = rng.pick(["user", "assistant", "assistant", "toolResult"] as const);
		if (role === "user") return { role: "user", content: rng.pick(TEXTS.filter((t) => t.length > 0)), timestamp: ts };
		if (role === "toolResult") {
			const content = rng.rnd() < 0.15 ? [] : [{ type: "text", text: rng.pick(TEXTS) }];
			return { role: "toolResult", toolCallId: `c${rng.int(i) || 0}-${rng.int(1000)}`, toolName: "bash", content, isError: false, timestamp: ts };
		}
		const n = rng.int(4);
		return {
			role: "assistant",
			content: Array.from({ length: n }, (_, k) => genBlock(rng, i * 4 + k)),
			api: "openai-completions",
			provider,
			model: modelId,
			usage: {},
			stopReason: rng.pick(["stop", "toolUse", "aborted", "error"]),
			timestamp: ts,
		};
	};

	const differential = (label: string, model: any, opts: EncodeOptions, rounds = 300) => {
		const rng = makeRng(0xc0ffee);
		let matched = 0;
		let refused = 0;
		for (let round = 0; round < rounds; round++) {
			const messages = Array.from({ length: 1 + rng.int(7) }, (_, i) => genMessage(rng, i + 1, model.provider, model.id));
			let mine: any[];
			try {
				mine = encodeMessages(messages, opts);
			} catch (error) {
				assert.ok(error instanceof Unencodable, `${label}: only Unencodable may escape, got ${error}`);
				refused++;
				continue;
			}
			const theirs = convertMessages(model, { messages } as any, (model.compat ?? {}) as any, {});
			assert.equal(JSON.stringify(mine), JSON.stringify(theirs), `${label} round ${round}: ${JSON.stringify(messages)}`);
			matched++;
		}
		assert.ok(matched > rounds / 2, `${label}: too few rounds reached a comparison (${matched})`);
		return { matched, refused };
	};

	it("with the DeepSeek flag and the opencode-go rename on", () => {
		const { matched, refused } = differential("deepseek", DEEPSEEK, DEEPSEEK_OPTS);
		assert.ok(refused > 0, "the generator produced the structured signatures the encoder refuses");
		assert.ok(matched > 0);
	});
	it("with the DeepSeek flag off, on the same generator", () => {
		differential("deepseek-flag-off", { ...DEEPSEEK, compat: { thinkingFormat: "deepseek" } }, { reasoning: true, provider: "opencode-go" });
	});
	it("with a non-reasoning DeepSeek model", () => {
		differential("deepseek-nonreasoning", { ...DEEPSEEK, reasoning: false }, { ...DEEPSEEK_OPTS, reasoning: false });
	});
	it("with the default compat, where nothing is added", () => {
		const { matched } = differential("default", MODEL, { reasoning: true, provider: MODEL.provider });
		assert.ok(matched > 0);
	});
});

describe("cachedTokens reads the reuse wherever the provider puts it", () => {
	const out = (usage: any, timings?: any) => cachedTokens({ text: "", reasoningChars: 0, toolCalls: false, ms: 0, usage, timings } as any);

	it("OpenAI and OpenRouter put it in prompt_tokens_details.cached_tokens", () => {
		assert.equal(out({ prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 1150 } }), 1150);
	});
	it("DeepSeek's own field is prompt_cache_hit_tokens", () => {
		assert.equal(out({ prompt_tokens: 1200, prompt_cache_hit_tokens: 1024 }), 1024);
	});
	it("Kimi puts it top-level in usage", () => {
		assert.equal(out({ prompt_tokens: 1200, cached_tokens: 900 }), 900);
	});
	it("llama.cpp reports it in timings.cache_n, not in usage", () => {
		assert.equal(out({ prompt_tokens: 6094, completion_tokens: 437 }, { cache_n: 6093 }), 6093);
	});
	it("the readers run in pi-ai's order, first present wins", () => {
		// pi-ai: prompt_tokens_details.cached_tokens, prompt_cache_hit_tokens, cached_tokens.
		assert.equal(out({ prompt_tokens_details: { cached_tokens: 10 }, prompt_cache_hit_tokens: 20, cached_tokens: 30 }), 10);
		assert.equal(out({ prompt_cache_hit_tokens: 20, cached_tokens: 30 }), 20);
		// A zero a first reader reported is a zero, not a reason to ask the next one: pi-ai uses ??, not ||.
		assert.equal(out({ prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 512 }), 0);
		assert.equal(out({ prompt_cache_hit_tokens: 0, cached_tokens: 512 }), 0);
		// timings only answers when usage says nothing at all.
		assert.equal(out({ prompt_tokens_details: { cached_tokens: 0 } }, { cache_n: 6093 }), 0);
		assert.equal(out({ prompt_cache_hit_tokens: 0 }, { cache_n: 6093 }), 0);
	});
	it("nothing reported is no reuse", () => {
		assert.equal(out({ prompt_tokens: 100 }), 0);
		assert.equal(out(undefined, undefined), 0);
	});
	it("the opencode DeepSeek sample usage reads as the sample reports it", () => {
		// 004-v1-chat-completions.json: 1,280 of a 1,343-token prompt, in whole 128-token blocks.
		const sample = { prompt_tokens: 1343, completion_tokens: 7, total_tokens: 1350, prompt_tokens_details: { cached_tokens: 1280 }, completion_tokens_details: { reasoning_tokens: 0 } };
		assert.equal(out(sample), 1280);
		assert.equal(out(sample) % 128, 0, "the proxy's reuse is block-aligned");
	});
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
