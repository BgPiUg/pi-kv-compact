import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { encodeMessages } from "../extensions/encode.ts";
import piHotCompact, { hotCompact, readSettings, resetState, state, summaryInstruction } from "../extensions/index.ts";

const SETTINGS = { enabled: true, reasoning: "inherit" as "inherit" | "off", maxTokens: 16384 };
const ts = 1_792_000_000_000;

/** The request pi sent last, as before_provider_request shows it. */
const payload = () => ({
	model: "m1",
	messages: [
		{ role: "system", content: "You are a coding agent." },
		{ role: "user", content: [{ type: "text", text: "Count lines in a.txt" }] },
	],
	tools: [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }],
	tool_choice: "auto",
	stream: true,
	stream_options: { include_usage: true },
	thinking: { type: "enabled" },
	reasoning_effort: "low",
	max_completion_tokens: 32768,
});
const finalReply = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "It has 2 lines.", thinkingSignature: "reasoning_content" },
		{ type: "text", text: "a.txt has 2 lines." },
	],
	stopReason: "stop",
	timestamp: ts,
};

function wire() {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, any>();
	piHotCompact({
		on: (name: string, fn: Function) => handlers.set(name, fn),
		registerCommand: (name: string, spec: any) => commands.set(name, spec),
	});
	return { handlers, commands };
}

function ctx(overrides: any = {}) {
	const messages: string[] = [];
	return {
		messages,
		hasUI: true,
		ui: { notify: (m: string) => messages.push(m) },
		model: {
			api: "openai-completions",
			id: "m1",
			baseUrl: "http://server/v1/",
			contextWindow: 100_000,
			cost: { input: 5, output: 25, cacheRead: 0.5 },
		},
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { "X-Model": "1" } }) },
		...overrides,
	};
}

const compactEvent = (over: any = {}) => ({
	reason: "threshold",
	preparation: {
		tokensBefore: 1000,
		firstKeptEntryId: "e5",
		fileOps: { read: new Set(["a.txt", "b.ts"]), edited: new Set(["b.ts"]), written: new Set<string>() },
		...over.preparation,
	},
	branchEntries: over.branchEntries ?? [],
	customInstructions: over.customInstructions,
	signal: over.signal ?? new AbortController().signal,
	...(over.reason ? { reason: over.reason } : {}),
});

/** A fetch that answers with the given SSE chunks and records the request. */
function sse(chunks: any[], status = 200) {
	const calls: { url: string; init: any }[] = [];
	const impl = (async (url: string, init: any) => {
		calls.push({ url, init });
		if (status !== 200) return new Response("boom", { status });
		const text = chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("");
		return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	return { impl, calls };
}
const goodStream = () =>
	sse([
		{ choices: [{ delta: { content: "## Goal\nCount lines.\n" } }] },
		{ choices: [{ delta: { content: "## Next Steps\n1. Done." } }] },
		{ choices: [{ delta: {}, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 1150 } } },
		"[DONE]",
	]);

/** Capture a request and its reply, as a run would. */
function captureTurn(handlers: Map<string, Function>, c: any, p: any = payload()) {
	handlers.get("before_provider_headers")!({ headers: { "X-Session-Affinity": "abc", "X-Drop": null } }, c);
	handlers.get("before_provider_request")!({ payload: p }, c);
	handlers.get("message_end")!({ message: finalReply }, c);
	return p;
}

describe("hot compaction", () => {
	beforeEach(() => resetState());

	it("replays the captured request with the reply and the instruction appended", async () => {
		const { handlers } = wire();
		const c = ctx();
		const p = captureTurn(handlers, c);
		const before = JSON.stringify(p);
		const { impl, calls } = goodStream();
		const prevSummary = { type: "compaction", fromHook: true, details: { readFiles: ["old.txt"], modifiedFiles: ["m.ts"] } };
		const result = await hotCompact(compactEvent({ branchEntries: [prevSummary] }), c, SETTINGS, impl);

		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "http://server/v1/chat/completions");
		const h = calls[0].init.headers;
		assert.equal(h.Authorization, "Bearer k");
		assert.equal(h["X-Model"], "1");
		assert.equal(h["X-Session-Affinity"], "abc"); // routing headers pi sent are kept
		assert.equal("X-Drop" in h, false);

		const body = JSON.parse(calls[0].init.body);
		// The prefix the server cached is untouched; the reply and the instruction follow.
		assert.deepEqual(body.messages.slice(0, 2), p.messages);
		assert.deepEqual(body.messages[2], encodeMessages([finalReply])[0]);
		assert.equal(body.messages[3].role, "user");
		assert.match(body.messages[3].content, /ONLY output the summary/);
		assert.equal(body.messages.length, 4);
		assert.deepEqual(body.tools, p.tools);
		assert.equal("tool_choice" in body, false);
		assert.equal(body.stream, true);
		assert.deepEqual(body.thinking, { type: "enabled" }); // reasoning as pi sent it: keeps the cache
		assert.equal(body.reasoning_effort, "low");
		assert.equal(body.max_completion_tokens, 16384);
		assert.equal(JSON.stringify(p), before, "the captured payload is not mutated");

		const cp = result.compaction;
		assert.equal(cp.firstKeptEntryId, "e5");
		assert.equal(cp.tokensBefore, 1000);
		assert.match(cp.summary, /^## Goal\nCount lines\.\n## Next Steps\n1\. Done\./);
		assert.match(cp.summary, /<read-files>\na\.txt\nold\.txt\n<\/read-files>/);
		assert.match(cp.summary, /<modified-files>\nb\.ts\nm\.ts\n<\/modified-files>/);
		assert.deepEqual(cp.details.readFiles, ["a.txt", "old.txt"]);
		assert.deepEqual(cp.details.modifiedFiles, ["b.ts", "m.ts"]);
		assert.deepEqual(
			{ input: cp.usage.input, cacheRead: cp.usage.cacheRead, output: cp.usage.output, totalTokens: cp.usage.totalTokens },
			{ input: 50, cacheRead: 1150, output: 50, totalTokens: 1250 },
		);
		assert.ok(Math.abs(cp.usage.cost.total - (50 * 5 + 50 * 25 + 1150 * 0.5) / 1e6) < 1e-12);
		assert.equal(cp.details.hotCompact.cachedTokens, 1150);
		assert.match(c.messages.at(-1)!, /reused 1150 of 1200 prompt tokens \(96%\)/);
	});

	it("uses llama.cpp's timings.cache_n when usage has no cached_tokens", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl } = sse([
			{ choices: [{ delta: { content: "## Goal\nx" }, finish_reason: "stop" }] },
			{ choices: [], usage: { prompt_tokens: 6094, completion_tokens: 437 }, timings: { cache_n: 6093 } },
			"[DONE]",
		]);
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.equal(result.compaction.usage.cacheRead, 6093);
	});

	it("appends tool calls and their results when compacting between turns", async () => {
		const { handlers } = wire();
		const c = ctx();
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		const toolTurn = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "wc -l a.txt" } }], stopReason: "toolUse", timestamp: ts };
		const result = { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "2 a.txt" }], isError: false, timestamp: ts };
		handlers.get("message_end")!({ message: toolTurn }, c);
		handlers.get("message_end")!({ message: result }, c);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, SETTINGS, impl);
		const body = JSON.parse(calls[0].init.body);
		assert.deepEqual(body.messages.slice(2, 4), encodeMessages([toolTurn, result]));
		assert.equal(body.messages[4].role, "user");
	});

	it("turns reasoning off when asked to", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, { ...SETTINGS, reasoning: "off" }, impl);
		const body = JSON.parse(calls[0].init.body);
		assert.deepEqual(body.thinking, { type: "disabled" });
		assert.equal(body.reasoning_effort, "none");
	});

	it("asks for an update when there is a previous summary, with any extra focus", () => {
		assert.match(summaryInstruction(true, "the parser"), /begins with a summary of earlier, compacted work/);
		assert.match(summaryInstruction(true, "the parser"), /Additional focus: the parser$/);
		assert.doesNotMatch(summaryInstruction(false), /earlier, compacted/);
	});

	it("ignores pi's own summarization requests when capturing", () => {
		const { handlers } = wire();
		const c = ctx();
		const p = captureTurn(handlers, c);
		const summarizer = { model: "m1", messages: [{ role: "system", content: "You are a context summarization assistant. Your task…" }, { role: "user", content: "x" }] };
		handlers.get("before_provider_request")!({ payload: summarizer }, c);
		assert.equal(state.payload, p);
		assert.equal(state.since.length, 1);
	});
});

describe("falls back to pi's compaction", () => {
	beforeEach(() => resetState());

	const fallsBack = async (why: RegExp, setup: (h: Map<string, Function>, c: any) => any, event = compactEvent(), stream = goodStream()) => {
		const { handlers } = wire();
		const c = setup(handlers, ctx()) ?? ctx();
		const result = await hotCompact(event, c, SETTINGS, stream.impl);
		assert.equal(result, undefined);
		assert.match(c.messages.at(-1) ?? "", why);
	};

	it("on overflow recovery", () => fallsBack(/context overflow/, (h, c) => (captureTurn(h, c), c), compactEvent({ reason: "overflow" })));
	it("with no request captured (a fresh pi -p process)", () => fallsBack(/no request captured/, (_h, c) => c));
	it("after a model switch", () =>
		fallsBack(/model changed/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, id: "m2" } };
		}));
	it("for another API", () =>
		fallsBack(/not openai-completions/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, api: "anthropic-messages" } };
		}));
	it("without room for the summary", () =>
		fallsBack(/no room/, (h, c) => (captureTurn(h, c), c), compactEvent({ preparation: { tokensBefore: 90_000 } })));
	it("for a message it cannot encode", () =>
		fallsBack(/cannot encode/, (h, c) => {
			captureTurn(h, c);
			h.get("message_end")!({ message: { role: "toolResult", toolCallId: "c9", content: [{ type: "image", data: "AA", mimeType: "image/png" }], isError: false, timestamp: ts } }, c);
			return c;
		}));
	it("on an HTTP error", () => fallsBack(/HTTP 500/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([], 500)));
	it("when the summary calls a tool", () =>
		fallsBack(/called a tool/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "t" }] }, finish_reason: "tool_calls" }] }, "[DONE]"])));
	it("when the summary hits max_tokens", () =>
		fallsBack(/hit max_tokens/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { content: "## Goal" }, finish_reason: "length" }] }, "[DONE]"])));
	it("when the summary is empty", () =>
		fallsBack(/came back empty/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { reasoning_content: "hmm" }, finish_reason: "stop" }] }, "[DONE]"])));
	it("without credentials", () =>
		fallsBack(/no credentials/, (h, c) => {
			captureTurn(h, c);
			return { ...c, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false }) } };
		}));

	it("stays out of the way when aborted, and when disabled", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const abort = new AbortController();
		abort.abort();
		const aborting = (async (_u: string, init: any) => {
			init.signal.throwIfAborted();
		}) as unknown as typeof fetch;
		assert.equal(await hotCompact(compactEvent({ signal: abort.signal }), c, SETTINGS, aborting), undefined);
		assert.equal(await hotCompact(compactEvent(), c, { ...SETTINGS, enabled: false }, goodStream().impl), undefined);
	});
});

describe("encoding check against the next request", () => {
	beforeEach(() => resetState());

	it("counts a match when pi sent what the extension would have", () => {
		const { handlers } = wire();
		const c = ctx();
		const p = captureTurn(handlers, c);
		const next = { ...p, messages: [...p.messages, ...encodeMessages([finalReply]), { role: "user", content: "next" }] };
		handlers.get("before_provider_request")!({ payload: next }, c);
		assert.deepEqual([state.checks.ok, state.checks.mismatched], [1, 0]);
		assert.equal(state.payload, next);
		assert.equal(state.since.length, 0);
	});

	it("counts and reports a difference once", () => {
		const { handlers } = wire();
		const c = ctx();
		let p = captureTurn(handlers, c);
		for (let i = 0; i < 2; i++) {
			// pi encodes the reply differently from the extension, twice.
			const next = { ...p, messages: [...p.messages, { role: "assistant", content: `different ${i}` }, { role: "user", content: "go on" }] };
			handlers.get("before_provider_request")!({ payload: next }, c);
			handlers.get("message_end")!({ message: finalReply }, c);
			p = next;
		}
		assert.deepEqual([state.checks.ok, state.checks.mismatched], [0, 2]);
		assert.match(state.checks.firstMismatch!, /different 0/);
		assert.equal(c.messages.filter((m) => /encoding differs/.test(m)).length, 1);
	});
});

describe("settings", () => {
	let dir: string;
	let saved: string | undefined;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "hot-compact-"));
		saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		rmSync(dir, { recursive: true, force: true });
	});

	it("defaults without a settings file", () => {
		assert.deepEqual(readSettings(), { enabled: true, reasoning: "inherit", maxTokens: 16384 });
	});
	it("reads the pi-hot-compact block and ignores bad values", () => {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ "pi-hot-compact": { enabled: false, reasoning: "off", max_tokens: 4096 } }));
		assert.deepEqual(readSettings(), { enabled: false, reasoning: "off", maxTokens: 4096 });
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ "pi-hot-compact": { reasoning: "loud", max_tokens: -3 } }));
		assert.deepEqual(readSettings(), { enabled: true, reasoning: "inherit", maxTokens: 16384 });
	});
});

it("/hot-compact reports the state", async () => {
	resetState();
	const { handlers, commands } = wire();
	const c = ctx();
	captureTurn(handlers, c);
	await commands.get("hot-compact").handler("", c);
	assert.match(c.messages.at(-1)!, /captured request: m1, 2 messages, 1 since/);
});
