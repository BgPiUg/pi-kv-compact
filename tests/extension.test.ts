import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { encodeMessages } from "../extensions/encode.ts";
import { FALLBACK_ENTRY, parseThreshold, sessionStats } from "../extensions/commands.ts";
import { globMatch, PROFILES } from "../extensions/profiles.ts";
import { streamSummary } from "../extensions/request.ts";
import piHotCompact, { hotCompact, idleTimeoutMs, isLlamaCpp, probeLlamaCpp, readSettings, RETRIED_FAILURES, resetState, state, summaryInstruction } from "../extensions/index.ts";

const SETTINGS = { enabled: true, reasoning: "inherit" as "inherit" | "off", maxTokens: 16384, dropRetriedFailures: true };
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
	const entries: any[] = [];
	piHotCompact({
		on: (name: string, fn: Function) => handlers.set(name, fn),
		registerCommand: (name: string, spec: any) => commands.set(name, spec),
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
	});
	return { handlers, commands, entries };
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
			provider: "p1",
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

/**
 * A fetch that answers with the given SSE chunks and records the request. `GET …/models`
 * answers with `models` as the OpenAI model list, or 404 without it.
 */
function sse(chunks: any[], status = 200, models?: any[]) {
	const calls: { url: string; init: any }[] = [];
	const impl = (async (url: string, init: any) => {
		calls.push({ url, init });
		if (url.endsWith("/models")) return models ? Response.json({ object: "list", data: models }) : new Response("no", { status: 404 });
		if (status !== 200) return new Response("boom", { status });
		const text = chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("");
		return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	return { impl, calls };
}
const goodStream = (models?: any[]) =>
	sse(
		[
			{ choices: [{ delta: { content: "## Goal\nCount lines.\n" } }] },
			{ choices: [{ delta: { content: "## Next Steps\n1. Done." } }] },
			{ choices: [{ delta: {}, finish_reason: "stop" }] },
			{ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 1150 } } },
			"[DONE]",
		],
		200,
		models,
	);

/** The body of the (last) summary request among the recorded calls. */
const summaryBody = (calls: { url: string; init: any }[]) => JSON.parse(calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!.init.body);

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
		assert.equal(h.authorization, "Bearer k");
		assert.equal(h["x-model"], "1");
		assert.equal(h["x-session-affinity"], "abc"); // routing headers pi sent are kept
		assert.equal("x-drop" in h, false);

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

	it("takes finish_reason end as a stop, as pi-ai does", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl } = sse([{ choices: [{ delta: { content: "## Goal\nx" }, finish_reason: "end" }] }, "[DONE]"]);
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.equal(result?.compaction?.summary?.includes("## Goal"), true, c.messages.join("\n"));
	});

	it("caps the summary at the model's own maxTokens, as pi caps its requests", async () => {
		const { handlers } = wire();
		const c = ctx();
		const small = { ...c, model: { ...c.model, maxTokens: 4096 } };
		captureTurn(handlers, small);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), small, SETTINGS, impl);
		assert.equal(summaryBody(calls).max_completion_tokens, 4096);
	});

	it("leaves stream_options as pi sent it, absent for a server that takes none", async () => {
		const { handlers } = wire();
		const c = ctx();
		const { stream_options, ...without } = payload();
		captureTurn(handlers, c, without);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.equal("stream_options" in summaryBody(calls), false);
		assert.equal(summaryBody(calls).stream, true);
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
		const body = summaryBody(calls);
		assert.deepEqual(body.thinking, { type: "disabled" });
		assert.equal(body.reasoning_effort, "none");
	});

	it("turns reasoning off for chat-template models as pi does: enable_thinking false, effort omitted", async () => {
		const { handlers } = wire();
		const c = ctx();
		const kwargs = { enable_thinking: true, preserve_thinking: true, reasoning_effort: "medium" };
		const p = { ...payload(), chat_template_kwargs: kwargs };
		delete (p as any).thinking;
		delete (p as any).reasoning_effort;
		captureTurn(handlers, c, p);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, { ...SETTINGS, reasoning: "off" }, impl);
		const body = summaryBody(calls);
		assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false, preserve_thinking: true });
		assert.equal("thinking" in body || "reasoning_effort" in body, false, "no dialect pi did not use");
		assert.deepEqual(kwargs, { enable_thinking: true, preserve_thinking: true, reasoning_effort: "medium" }, "the captured payload is not mutated");
	});

	it("turns reasoning off on llama.cpp with enable_thinking false, which reasoning_effort none does not do there", async () => {
		const { handlers } = wire();
		const c = ctx();
		const p = captureTurn(handlers, c);
		const before = JSON.stringify(p);
		const { impl, calls } = goodStream([{ id: "m0", owned_by: "llamacpp" }, { id: "m1", owned_by: "llamacpp" }]);
		const result = await hotCompact(compactEvent(), c, { ...SETTINGS, reasoning: "off" }, impl);
		assert.deepEqual(
			calls.map((x) => x.url),
			["http://server/v1/models", "http://server/v1/chat/completions"],
		);
		assert.equal(calls[0].init.headers.authorization, "Bearer k", "the model list is asked with the model's credentials");
		const body = summaryBody(calls);
		assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
		assert.equal(body.reasoning_effort, "none");
		assert.equal(result.compaction.details.hotCompact.llamaCpp, true);
		assert.equal(JSON.stringify(p), before, "the captured payload is not mutated");

		await hotCompact(compactEvent(), c, { ...SETTINGS, reasoning: "off" }, impl);
		assert.equal(calls.filter((x) => x.url.endsWith("/models")).length, 1, "the answer is remembered per base URL");
	});

	it("adds no chat_template_kwargs for other servers, and asks only when reasoning is off", async () => {
		for (const models of [[{ id: "m1", owned_by: "halogen" }], undefined]) {
			resetState();
			const { handlers } = wire();
			const c = ctx();
			captureTurn(handlers, c);
			const { impl, calls } = goodStream(models);
			const result = await hotCompact(compactEvent(), c, { ...SETTINGS, reasoning: "off" }, impl);
			const body = summaryBody(calls);
			assert.equal("chat_template_kwargs" in body, false, JSON.stringify(models));
			assert.equal(body.reasoning_effort, "none");
			assert.equal(result.compaction.details.hotCompact.llamaCpp, false);
			assert.equal(result.compaction.details.hotCompact.llamaCppReason, models ? 'the model is owned_by "halogen"' : "the model list answered HTTP 404");
		}
		resetState();
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl, calls } = goodStream([{ id: "m1", owned_by: "llamacpp" }]);
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.deepEqual(
			calls.map((x) => x.url),
			["http://server/v1/chat/completions"],
		);
		assert.equal("chat_template_kwargs" in summaryBody(calls), false);
		assert.equal("llamaCpp" in result.compaction.details.hotCompact, false);
		assert.equal("llamaCppReason" in result.compaction.details.hotCompact, false);
	});

	it("recognizes llama.cpp by the model's entry, else by every entry", async () => {
		const ask = async (models: any[] | undefined, status = 200) => {
			resetState();
			return isLlamaCpp("http://s/v1", "m1", {}, sse([], status, models).impl);
		};
		assert.equal(await ask([{ id: "m1", owned_by: "llamacpp" }, { id: "x", owned_by: "other" }]), true);
		assert.equal(await ask([{ id: "m1", owned_by: "vllm" }, { id: "x", owned_by: "llamacpp" }]), false);
		assert.equal(await ask([{ id: "alias", owned_by: "llamacpp" }]), true, "a single llama-server whose alias differs from pi's id");
		assert.equal(await ask([{ id: "a", owned_by: "llamacpp" }, { id: "b", owned_by: "proxy" }]), false);
		assert.equal(await ask([]), false);
		assert.equal(await ask(undefined), false, "404");
		const failing = (async () => {
			throw new Error("ECONNREFUSED");
		}) as unknown as typeof fetch;
		resetState();
		assert.equal(await isLlamaCpp("http://s/v1", "m1", {}, failing), false);
		assert.deepEqual(await probeLlamaCpp("http://s/v1", "m1", {}, failing), { value: false, reason: "the model list failed (ECONNREFUSED)" });
	});

	it("remembers the answer per model, as the model's own entry decides it", async () => {
		const { impl, calls } = sse([], 200, [{ id: "m1", owned_by: "llamacpp" }, { id: "m2", owned_by: "vllm" }]);
		assert.equal(await isLlamaCpp("http://s/v1", "m1", {}, impl), true);
		assert.equal(await isLlamaCpp("http://s/v1", "m2", {}, impl), false);
		assert.equal(await isLlamaCpp("http://s/v1", "m1", {}, impl), true);
		assert.equal(calls.length, 2);
	});

	it("remembers a definite answer, not a refused connection", async () => {
		const { impl, calls } = sse([], 200);
		assert.equal(await isLlamaCpp("http://s/v1", "m1", {}, impl), false); // 404
		assert.equal(await isLlamaCpp("http://s/v1", "m1", {}, impl), false);
		assert.equal(calls.length, 1);
		let refused = 0;
		const failing = (async () => {
			refused++;
			throw new Error("ECONNREFUSED");
		}) as unknown as typeof fetch;
		await isLlamaCpp("http://t/v1", "m1", {}, failing);
		await isLlamaCpp("http://t/v1", "m1", {}, failing);
		assert.equal(refused, 2);
	});

	it("asks to leave out retried call mistakes but keep real failures, unless turned off", async () => {
		assert.match(RETRIED_FAILURES, /Record only the call that worked/);
		assert.match(RETRIED_FAILURES, /failing tests or builds, timeouts and hangs/);
		assert.ok(summaryInstruction(false).includes(RETRIED_FAILURES));
		assert.ok(summaryInstruction(true, "x").indexOf(RETRIED_FAILURES) < summaryInstruction(true, "x").indexOf("Additional focus"));
		assert.ok(!summaryInstruction(false, undefined, false).includes(RETRIED_FAILURES));
		for (const drop of [true, false]) {
			resetState();
			const { handlers } = wire();
			const c = ctx();
			captureTurn(handlers, c);
			const { impl, calls } = goodStream();
			const result = await hotCompact(compactEvent(), c, { ...SETTINGS, dropRetriedFailures: drop }, impl);
			assert.equal(JSON.parse(calls[0].init.body).messages.at(-1).content.includes(RETRIED_FAILURES), drop);
			assert.equal(result.compaction.details.hotCompact.dropRetriedFailures, drop);
		}
	});

	it("asks for an update when there is a previous summary, with any extra focus", () => {
		assert.match(summaryInstruction(true, "the parser"), /begins with a summary of earlier, compacted work/);
		assert.match(summaryInstruction(true, "the parser"), /Additional focus: the parser$/);
		assert.doesNotMatch(summaryInstruction(false), /earlier, compacted/);
	});

	it("replays only the headers of the captured agent request, under the fresh credentials", async () => {
		const { handlers } = wire();
		const c = ctx();
		handlers.get("before_provider_headers")!({ headers: { "X-Session-Affinity": "abc", Authorization: "Bearer stale", "Content-Length": "99999" } }, c);
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		handlers.get("message_end")!({ message: finalReply }, c);
		// pi's own summary (or another extension's, to another provider) fires the headers
		// event too, but its payload is not an agent turn's: none of its headers are kept.
		handlers.get("before_provider_headers")!({ headers: { "x-api-key": "other-provider", "X-Session-Affinity": "zzz" } }, c);
		const summarizer = { model: "m9", messages: [{ role: "system", content: "You are a context summarization assistant." }, { role: "user", content: "x" }] };
		handlers.get("before_provider_request")!({ payload: summarizer }, c);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.deepEqual(calls[0].init.headers, {
			"content-type": "application/json",
			"x-session-affinity": "abc",
			"x-model": "1",
			authorization: "Bearer k",
		});
	});

	it("lets a provider's own Authorization header win over its key, as pi's OpenAI client does", async () => {
		const { handlers } = wire();
		const c = ctx({ modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { Authorization: "Bearer oauth" } }) } });
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.equal(calls[0].init.headers.authorization, "Bearer oauth");
	});

	it("keeps waiting while the server sends keep-alive comments, as llama.cpp does every 30 s while it processes the prompt", async () => {
		const pinging = (async (_u: string, init: any) => {
			const enc = new TextEncoder();
			const body = new ReadableStream({
				async start(ctl) {
					for (let i = 0; i < 6; i++) {
						await new Promise((r) => setTimeout(r, 20));
						if (init.signal.aborted) return ctl.error(init.signal.reason);
						ctl.enqueue(enc.encode(":\n\n"));
					}
					ctl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"## Goal"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
					ctl.close();
				},
			});
			return new Response(body, { status: 200 });
		}) as unknown as typeof fetch;
		const outcome = await streamSummary("http://s/v1/chat/completions", {}, {}, undefined, pinging, 50);
		assert.equal(outcome.text, "## Goal");
		assert.ok(outcome.ms >= 100, "longer than the idle limit in total");
	});

	it("reads httpIdleTimeoutMs as pi does, string forms included", () => {
		const cwd = mkdtempSync(join(tmpdir(), "hot-compact-idle-"));
		try {
			mkdirSync(join(cwd, ".pi"));
			const cases: [any, number][] = [[600000, 600000], [0, 0], ["disabled", 0], [" Disabled ", 0], ["600000", 600000], ["0", 0], [1500.7, 1500], [3_000_000_000, 0], ["", 300000], ["soon", 300000], [-1, 300000]];
			for (const [value, expected] of cases) {
				writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: value }));
				assert.equal(idleTimeoutMs(cwd), expected, JSON.stringify(value));
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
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
		const { handlers, entries } = wire();
		const c = setup(handlers, ctx()) ?? ctx();
		const result = await hotCompact(event, c, SETTINGS, stream.impl);
		assert.equal(result, undefined);
		assert.match(c.messages.at(-1) ?? "", why);
		// Recorded in the session for /hot-compact's statistics.
		assert.equal(entries.length, 1);
		assert.equal(entries[0].customType, FALLBACK_ENTRY);
		assert.match(entries[0].data.reason, why);
	};

	it("on overflow recovery", () => fallsBack(/context overflow/, (h, c) => (captureTurn(h, c), c), compactEvent({ reason: "overflow" })));
	it("with no request captured (a fresh pi -p process)", () => fallsBack(/no request captured/, (_h, c) => c));
	it("after a model switch", () =>
		fallsBack(/model changed/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, id: "m2" } };
		}));
	it("after a switch to another provider serving the same model id", () =>
		fallsBack(/model changed \(p1\/m1 → p2\/m1\)/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, provider: "p2" } };
		}));
	it("for another API", () =>
		fallsBack(/not openai-completions/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, api: "anthropic-messages" } };
		}));
	it("without room for the summary", () =>
		fallsBack(/no room/, (h, c) => (captureTurn(h, c), c), compactEvent({ preparation: { tokensBefore: 90_000 } })));
	it("after pi changed the tools mid-conversation", () =>
		fallsBack(/cannot encode message role system/, (h, c) => {
			captureTurn(h, c);
			h.get("message_end")!({ message: { role: "system", content: "", toolsAdded: [{ name: "mcp_x" }], timestamp: ts } }, c);
			return c;
		}));
	it("for a message it cannot encode", () =>
		fallsBack(/cannot encode/, (h, c) => {
			captureTurn(h, c);
			h.get("message_end")!({ message: { role: "toolResult", toolCallId: "c9", content: [{ type: "image", data: "AA", mimeType: "image/png" }], isError: false, timestamp: ts } }, c);
			return c;
		}));
	it("for a user image pi would not send: no image input, or images blocked", async () => {
		const image = { role: "user", content: [{ type: "image", data: "AA", mimeType: "image/png" }], timestamp: ts };
		const withImage = (over: any) => (h: Map<string, Function>, c: any) => {
			captureTurn(h, c);
			h.get("message_end")!({ message: image }, c);
			return { ...c, ...over, model: { ...c.model, ...over.model } };
		};
		await fallsBack(/cannot encode an image/, withImage({ model: { input: ["text"] } }));
		const cwd = mkdtempSync(join(tmpdir(), "hot-compact-img-"));
		try {
			mkdirSync(join(cwd, ".pi"));
			writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ images: { blockImages: true } }));
			resetState();
			await fallsBack(/cannot encode an image/, withImage({ cwd, model: { input: ["text", "image"] } }));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	it("on an HTTP error", () => fallsBack(/HTTP 500/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([], 500)));
	it("when the summary calls a tool", () =>
		fallsBack(/called a tool/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "t" }] }, finish_reason: "tool_calls" }] }, "[DONE]"])));
	it("when the summary hits max_tokens", () =>
		fallsBack(/hit max_tokens/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { content: "## Goal" }, finish_reason: "length" }] }, "[DONE]"])));
	it("when the summary stream ends without a finish reason", () =>
		fallsBack(/without a finish_reason/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { content: "## Goal\nHalf" } }] }])));
	it("when the summary stops for another reason", () =>
		fallsBack(/finish_reason content_filter/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { content: "## Goal" }, finish_reason: "content_filter" }] }, "[DONE]"])));
	it("after a compaction or a move in the session tree, until the next request", async () => {
		for (const event of ["session_compact", "session_tree"]) {
			resetState();
			await fallsBack(/no request captured/, (h, c) => {
				captureTurn(h, c);
				h.get(event)!({}, c);
				return c;
			});
		}
	});
	it("for a request captured in another session of this process (a subagent's)", async () => {
		const session = (id: string) => ({ sessionManager: { getSessionId: () => id } });
		await fallsBack(/another session's/, (h, c) => {
			captureTurn(h, { ...c, ...session("sub") });
			return { ...c, ...session("main") };
		});
		resetState();
		const { handlers } = wire();
		const main = ctx(session("main"));
		captureTurn(handlers, main);
		handlers.get("message_end")!({ message: finalReply }, ctx(session("sub")));
		assert.equal(state.since.length, 1, "another session's messages are not appended");
	});
	it("for a model whose compat changes the encoding", () =>
		fallsBack(/compat requiresThinkingAsText is not reproduced/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, compat: { requiresThinkingAsText: true } } };
		}));
	it("for a DeepSeek URL, whose compat pi-ai detects without model.compat", async () => {
		await fallsBack(/compat requiresReasoningContentOnAssistantMessages is not reproduced/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, baseUrl: "https://api.DeepSeek.com/v1" } };
		});
		resetState();
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const own = { ...c, model: { ...c.model, baseUrl: "https://api.deepseek.com/v1", compat: { requiresReasoningContentOnAssistantMessages: false } } };
		const result = await hotCompact(compactEvent(), own, SETTINGS, goodStream().impl);
		assert.ok(result?.compaction, "the model's own compat wins over the detected one");
	});
	it("when the summary is empty", () =>
		fallsBack(/came back empty/, (h, c) => (captureTurn(h, c), c), compactEvent(), sse([{ choices: [{ delta: { reasoning_content: "hmm" }, finish_reason: "stop" }] }, "[DONE]"])));
	it("on an error it did not expect", () =>
		fallsBack(/unexpected error \(registry down\)/, (h, c) => {
			captureTurn(h, c);
			return { ...c, modelRegistry: { getApiKeyAndHeaders: async () => Promise.reject(new Error("registry down")) } };
		}));
	it("when the server stops sending for pi's httpIdleTimeoutMs", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "hot-compact-idle-"));
		try {
			mkdirSync(join(cwd, ".pi"));
			writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 50 }));
			const stalled = (async (_u: string, init: any) => {
				const body = new ReadableStream({
					start(ctl) {
						ctl.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"## Goal"}}]}\n\n'));
						init.signal.addEventListener("abort", () => ctl.error(init.signal.reason));
					},
				});
				return new Response(body, { status: 200 });
			}) as unknown as typeof fetch;
			await fallsBack(/no data from the server for 0\.05 s/, (h, c) => (captureTurn(h, c), { ...c, cwd }), compactEvent(), { impl: stalled, calls: [] });
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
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

	const values = ({ enabled, reasoning, maxTokens, dropRetriedFailures }: any) => ({ enabled, reasoning, maxTokens, dropRetriedFailures });
	const write = (block: any) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ "pi-hot-compact": block }));
	const halogen = { provider: "halogen-flash-server", id: "halogen-qwen3.8-flash-next" };
	const spark = { provider: "llamacpp-n5", id: "Spark_X2.5_4B-Q8_0-256K_1" };

	it("defaults without a settings file", () => {
		const s = readSettings();
		assert.deepEqual(values(s), { enabled: true, reasoning: "inherit", maxTokens: 16384, dropRetriedFailures: true });
		assert.deepEqual(Object.values(s.sources), ["default", "default", "default", "default"]);
		assert.equal(readSettings({ provider: "x", id: "unknown" }).profile, undefined);
	});
	it("reads the pi-hot-compact block and ignores bad values", () => {
		write({ enabled: false, reasoning: "off", max_tokens: 4096, drop_retried_failures: false });
		assert.deepEqual(values(readSettings()), { enabled: false, reasoning: "off", maxTokens: 4096, dropRetriedFailures: false });
		assert.equal(readSettings().sources.maxTokens, "settings");
		write({ reasoning: "loud", max_tokens: -3, enabled: "no", drop_retried_failures: 0 });
		assert.deepEqual(values(readSettings()), { enabled: true, reasoning: "inherit", maxTokens: 16384, dropRetriedFailures: true });
	});
	it("matches globs on provider/model", () => {
		assert.ok(globMatch("*/m?", "p/m1"));
		assert.ok(!globMatch("*/m?", "p/m12"));
		assert.ok(globMatch("p.x/*", "p.x/a"));
		assert.ok(!globMatch("p.x/*", "pyx/a"), "dots are literal");
		assert.ok(globMatch("*Qwen3.8*", "a/qwen3.8-flash"));
		for (const profile of PROFILES) assert.ok(profile.note.length > 0 && profile.match.includes("*"));
	});
	it("applies the built-in profile of a measured model", () => {
		const s = readSettings(spark);
		assert.deepEqual(values(s), { enabled: true, reasoning: "off", maxTokens: 8192, dropRetriedFailures: true });
		assert.equal(s.sources.reasoning, "profile *Spark_X2.5_4B*");
		assert.equal(s.sources.dropRetriedFailures, "default");
		assert.match(s.profile!.note, /reasoning off kept the whole cache/);
		assert.equal(readSettings(halogen).reasoning, "inherit", "Halogen loses its cache with reasoning off");
		assert.equal(readSettings({ provider: "other", id: "HALOGEN-QWEN3.8-FLASH-NEXT-v2" }).profile?.match, "*qwen3.8-flash-next*");
	});
	it("user settings override the profile, and a model entry overrides both", () => {
		write({ max_tokens: 12000, models: { "*spark*": { max_tokens: 6000 }, "llamacpp-n5/Spark_X2.5_4B-Q8_0-256K_1": { reasoning: "inherit" } } });
		const s = readSettings(spark);
		// The exact key wins over a glob; a model entry only sets what it names.
		assert.deepEqual(values(s), { enabled: true, reasoning: "inherit", maxTokens: 12000, dropRetriedFailures: true });
		assert.equal(s.sources.reasoning, 'settings models["llamacpp-n5/Spark_X2.5_4B-Q8_0-256K_1"]');
		assert.equal(s.sources.maxTokens, "settings");
		write({ models: { "*spark*": { max_tokens: 6000, bogus: 1 }, "*": { enabled: false } } });
		assert.equal(readSettings(spark).maxTokens, 6000, "the first matching glob applies");
		assert.equal(readSettings(spark).enabled, true);
		assert.equal(readSettings(halogen).enabled, false);
		assert.equal(readSettings().enabled, true, "model entries need a model");
	});
	it("compaction uses the settings of the current model", async () => {
		write({ models: { "p1/m1": { max_tokens: 777, reasoning: "off" } } });
		resetState();
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		const original = globalThis.fetch;
		globalThis.fetch = impl;
		try {
			await handlers.get("session_before_compact")!(compactEvent(), c);
		} finally {
			globalThis.fetch = original;
		}
		const body = summaryBody(calls);
		assert.equal(body.max_completion_tokens, 777);
		assert.equal(body.reasoning_effort, "none");
	});
});

describe("/hot-compact", () => {
	let dir: string;
	let cwd: string;
	let saved: string | undefined;
	const settingsFile = () => join(dir, "settings.json");
	beforeEach(() => {
		resetState();
		dir = mkdtempSync(join(tmpdir(), "hot-compact-"));
		cwd = mkdtempSync(join(tmpdir(), "hot-compact-cwd-"));
		saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		rmSync(dir, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});
	const run = async (args: string, over: any = {}) => {
		const { handlers, commands } = wire();
		const c = ctx({ cwd, getContextUsage: () => ({ tokens: 40_000, percent: 40, contextWindow: 100_000 }), ...over });
		captureTurn(handlers, c);
		await commands.get("hot-compact").handler(args, c);
		return c.messages.at(-1)!;
	};

	it("status is the default, with the captured request and settings", async () => {
		for (const args of ["", "status", "  status  "]) {
			const out = await run(args);
			assert.match(out, /captured request: m1, 2 messages, 1 since/);
			assert.match(out, /pi-hot-compact for p1\/m1: enabled, reasoning inherit, max_tokens 16384, drop_retried_failures true/);
			assert.match(out, /this session: no compactions yet/);
		}
	});

	it("status shows where each setting comes from, and the model's profile", async () => {
		writeFileSync(settingsFile(), JSON.stringify({ "pi-hot-compact": { models: { "*spark*": { max_tokens: 6000 } } } }));
		const out = await run("status", { model: { ...ctx().model, provider: "llamacpp-n5", id: "Spark_X2.5_4B-Q8_0-256K_1" } });
		assert.match(out, /for llamacpp-n5\/Spark_X2\.5_4B-Q8_0-256K_1: enabled, reasoning off \(profile \*Spark_X2\.5_4B\*\), max_tokens 6000 \(settings models\["\*spark\*"\]\), drop_retried_failures true/);
		assert.match(out, /profile \*Spark_X2\.5_4B\*: llama\.cpp on n5-pro/);
	});

	it("help, and an unknown option, list the options", async () => {
		for (const args of ["help", "bogus"]) {
			const out = await run(args);
			for (const option of ["[status]", "threshold", "threshold 75%", "help"]) assert.ok(out.includes(`/hot-compact ${option}`), option);
		}
		assert.match(await run("bogus"), /^unknown option: bogus/);
	});

	it("completes the subcommands", () => {
		const { commands } = wire();
		const complete = commands.get("hot-compact").getArgumentCompletions;
		assert.deepEqual(complete("th").map((i: any) => i.value), ["threshold"]);
		assert.equal(complete("zz"), null);
	});

	it("threshold shows pi's default, the global setting and a model override, as pi resolves them", async () => {
		assert.match(await run("threshold"), /p1\/m1: compacts above 83,616 of 100,000 tokens \(83\.6%\); reserveTokens 16,384 from pi's default/);
		assert.match(await run("threshold"), /context now: 40,000 tokens \(40%\)/);
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 30_000 } }));
		assert.match(await run("threshold"), /above 70,000 .* from global compaction\.reserveTokens/);
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 30_000, modelOverrides: { "p1/m1": { reserveTokens: 25_000 } } } }));
		assert.match(await run("threshold"), /above 75,000 .* from global compaction\.modelOverrides\["p1\/m1"\]\.reserveTokens/);
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { reserveTokens: 50_000 } }));
		assert.match(await run("threshold"), /above 75,000/, "a global model override beats a project ordinary setting");
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { modelOverrides: { "p1/m1": { reserveTokens: 50_000 } } } }));
		assert.match(await run("threshold"), /above 50,000 .* from project/);
	});

	it("threshold warns when the summary would not fit", async () => {
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 8000 } }));
		const out = await run("threshold");
		assert.match(out, /warning: reserveTokens is below max_tokens \+ 1024 \(17,408\): when pi compacts at this threshold/);
		assert.match(out, /\/hot-compact threshold 82% or lower leaves room/); // (100,000 - 17,408) / 100,000
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 17_408 } }));
		assert.doesNotMatch(await run("threshold"), /warning/);
	});

	it("threshold N% writes the model override and keeps everything else", async () => {
		writeFileSync(settingsFile(), JSON.stringify({ theme: "system", packages: ["a"], compaction: { enabled: true, modelOverrides: { "p1/m1": { keepRecentTokens: 9 }, "x/y": { reserveTokens: 1 } } } }));
		const out = await run("threshold 75%");
		assert.match(out, /saved in .*settings\.json/);
		assert.match(out, /compacts above 75,000 of 100,000 tokens \(75%\)/);
		assert.match(out, /\/reload applies it/);
		const written = JSON.parse(readFileSync(settingsFile(), "utf8"));
		assert.deepEqual(written, {
			theme: "system",
			packages: ["a"],
			compaction: { enabled: true, modelOverrides: { "p1/m1": { keepRecentTokens: 9, reserveTokens: 25_000 }, "x/y": { reserveTokens: 1 } } },
		});
		assert.equal(existsSync(`${settingsFile()}.lock`), false, "the lock is released");
		await run("threshold 0.9");
		assert.equal(JSON.parse(readFileSync(settingsFile(), "utf8")).compaction.modelOverrides["p1/m1"].reserveTokens, 10_000);
	});

	it("threshold N% keeps the file's mode and does not write through a planted temp file", async () => {
		writeFileSync(settingsFile(), JSON.stringify({ theme: "system" }));
		chmodSync(settingsFile(), 0o600);
		const victim = join(cwd, "victim");
		writeFileSync(victim, "untouched");
		symlinkSync(victim, `${settingsFile()}.hot-compact.tmp`); // the old, predictable name
		await run("threshold 75%");
		assert.equal(statSync(settingsFile()).mode & 0o777, 0o600);
		assert.equal(readFileSync(victim, "utf8"), "untouched");
		assert.equal(JSON.parse(readFileSync(settingsFile(), "utf8")).compaction.modelOverrides["p1/m1"].reserveTokens, 25_000);
		assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp") && f !== "settings.json.hot-compact.tmp"), [], "no temp file is left");
	});

	it("threshold N% creates the settings file, and says when a project setting still wins", async () => {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { modelOverrides: { "p1/m1": { reserveTokens: 50_000 } } } }));
		const out = await run("threshold 80");
		assert.equal(JSON.parse(readFileSync(settingsFile(), "utf8")).compaction.modelOverrides["p1/m1"].reserveTokens, 20_000);
		assert.match(out, /warning: project compaction\.modelOverrides\["p1\/m1"\]\.reserveTokens still decides it/);
	});

	it("threshold refuses bad values and a broken settings file, without writing", async () => {
		for (const bad of ["0%", "100%", "150", "abc", "-5%"]) assert.match(await run(`threshold ${bad}`), /not a threshold/);
		assert.equal(existsSync(settingsFile()), false);
		writeFileSync(settingsFile(), "{ broken");
		assert.match(await run("threshold 75%"), /^\/hot-compact threshold: /);
		assert.equal(readFileSync(settingsFile(), "utf8"), "{ broken");
		assert.match(await run("threshold", { model: undefined }), /no model selected/);
	});

	it("parses thresholds", () => {
		assert.equal(parseThreshold("75%"), 0.75);
		assert.equal(parseThreshold("75"), 0.75);
		assert.equal(parseThreshold("0.75"), 0.75);
		assert.equal(parseThreshold(" 62.5 % "), 0.625);
		assert.equal(parseThreshold("1"), undefined); // 1 means 1%? 100%? Neither is a useful trigger.
	});

	it("status reports statistics from the session's compactions and fallbacks", async () => {
		const entries = [
			{ type: "compaction", fromHook: true, tokensBefore: 400_000, details: { hotCompact: { promptTokens: 401_000, cachedTokens: 400_000, completionTokens: 5000, ms: 60_000 } } },
			{ type: "compaction", fromHook: true, tokensBefore: 300_000, details: { hotCompact: { promptTokens: 301_000, cachedTokens: 299_000, completionTokens: 3000, ms: 30_000 } } },
			{ type: "custom", customType: FALLBACK_ENTRY, data: { reason: "no request captured in this process" } },
			{ type: "compaction", fromHook: false, tokensBefore: 500_000, usage: { input: 86_870, output: 6135, cacheRead: 64 } },
			{ type: "custom", customType: FALLBACK_ENTRY, data: { reason: "no request captured in this process" } },
			{ type: "custom", customType: "other", data: {} },
			{ type: "compaction", fromHook: true, tokensBefore: 1 },
		];
		const out = await run("status", { sessionManager: { getEntries: () => entries } });
		assert.match(out, /this session: 4 compactions, 2 hot, 1 by pi, 1 by another extension/);
		assert.match(out, /hot: 350,000 tokens → 4,000-token summary on average; reused 699,000 of 702,000 prompt tokens \(99\.6%\); 45\.0 s average, 1m30s total/);
		assert.match(out, /pi: 500,000 tokens → 6,135 output tokens on average; prompts 86,934 tokens, 64 cached \(0\.1%\)/);
		assert.match(out, /fell back 2×: no request captured in this process \(2×\)/);
		assert.deepEqual(sessionStats([]), ["this session: no compactions yet"]);
	});
});
