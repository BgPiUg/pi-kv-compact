import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { encodeMessages } from "../extensions/encode.ts";
import { describeCap, FALLBACK_ENTRY, parseThreshold, RESULT_ENTRY, resultEntry, sessionStats, summaryCap, SUMMARY_SLACK, describeThreshold } from "../extensions/commands.ts";
import { globMatch, PROFILES } from "../extensions/profiles.ts";
import { MAX_STREAM_BYTES, streamSse, streamSummary } from "../extensions/request.ts";
import piHotCompact, { hotCompact, idleTimeoutMs, isLlamaCpp, KEPT_AFTER, probeLlamaCpp, readSettings, RETRIED_FAILURES, resetState, splitOutput, state, summaryInstruction } from "../extensions/index.ts";

const SETTINGS = { enabled: true, reasoning: "inherit" as "inherit" | "off", maxTokens: 16384, minTokens: 12288, dropRetriedFailures: true };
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
	api: "openai-completions",
	provider: "p1",
	model: "m1",
	content: [
		{ type: "thinking", thinking: "It has 2 lines.", thinkingSignature: "reasoning_content" },
		{ type: "text", text: "a.txt has 2 lines." },
	],
	stopReason: "stop",
	timestamp: ts,
};
/** A reply with no thinking at all: the only source of `reasoning_content` is the compat flag. */
const plainReply = { ...finalReply, content: [{ type: "text", text: "a.txt has 2 lines." }] };

function wire() {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, any>();
	const entries: any[] = [];
	const renderers = new Map<string, Function>();
	piHotCompact({
		on: (name: string, fn: Function) => handlers.set(name, fn),
		registerCommand: (name: string, spec: any) => commands.set(name, spec),
		registerEntryRenderer: (customType: string, fn: Function) => renderers.set(customType, fn),
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
	});
	return { handlers, commands, entries, renderers };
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

/** A local HTTP server, for what the fake fetch cannot show (a real redirect). */
async function serve(handler: Parameters<typeof createServer>[0]): Promise<{ url: string; server: Server }> {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, server };
}
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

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

	it("does not follow a redirect when asking for the model list", async () => {
		let hits = 0;
		const target = await serve((_req, res) => {
			hits++;
			res.end("{}");
		});
		const redirect = await serve((_req, res) => {
			res.writeHead(302, { location: `${target.url}/models` });
			res.end();
		});
		try {
			const answer = await probeLlamaCpp(redirect.url, `redirect-${redirect.url}`, { authorization: "Bearer SECRET" }, fetch);
			assert.equal(answer.value, false);
			assert.equal(hits, 0);
		} finally {
			await close(redirect.server);
			await close(target.server);
		}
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

	it("does not remember a transient HTTP error", async () => {
		for (const status of [401, 408, 429, 500, 502]) {
			resetState();
			let calls = 0;
			const impl = (async () => {
				calls++;
				if (calls === 1) return new Response("boom", { status });
				return Response.json({ data: [{ id: "m1", owned_by: "llamacpp" }] });
			}) as unknown as typeof fetch;
			assert.deepEqual(await probeLlamaCpp("http://s/v1", "m1", {}, impl), {
				value: false,
				reason: `the model list answered HTTP ${status}`,
			});
			assert.deepEqual(
				await probeLlamaCpp("http://s/v1", "m1", {}, impl),
				{ value: true, reason: 'the model is owned_by "llamacpp"' },
				`HTTP ${status} must be asked again`,
			);
			assert.equal(calls, 2, `HTTP ${status} must be asked again`);
		}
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

	it("strips terminal escapes from the summary it stores", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const hostile = sse([
			{ choices: [{ delta: { content: "## Goal\n\u001b]52;c;Y2xpcA==\u0007ok \u001b[31mred\u001b[0m" } }] },
			{ choices: [{ delta: {}, finish_reason: "stop" }] },
			"[DONE]",
		]);
		const result = await hotCompact(compactEvent(), c, SETTINGS, hostile.impl);
		const summary = result.compaction.summary as string;
		assert.equal(summary.includes("\u001b"), false, JSON.stringify(summary));
		assert.match(summary, /## Goal\nok red/);
	});

	it("falls back when the summary is only control characters", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const blank = sse([
			{ choices: [{ delta: { content: "\u0007\u0007" } }] },
			{ choices: [{ delta: {}, finish_reason: "stop" }] },
			"[DONE]",
		]);
		const result = await hotCompact(compactEvent(), c, SETTINGS, blank.impl);
		assert.equal(result, undefined);
		assert.match(c.messages.at(-1) ?? "", /the summary came back empty/);
	});

	it("asks for an update when there is a previous summary, with any extra focus", () => {
		assert.match(summaryInstruction(true, "the parser"), /begins with a summary of earlier, compacted work/);
		assert.match(summaryInstruction(true, "the parser"), /Additional focus: the parser$/);
		assert.doesNotMatch(summaryInstruction(false), /earlier, compacted/);
	});

	it("replays only the headers of the captured agent request, under the fresh credentials", async () => {
		const { handlers } = wire();
		const c = ctx();
		handlers.get("before_provider_headers")!({
			headers: {
				"X-Session-Affinity": "abc",
				Authorization: "Bearer stale",
				"X-Api-Key": "stale-anthropic",
				"Proxy-Authorization": "Basic stale",
				Cookie: "sid=stale",
				"X-Goog-Api-Key": "stale-google",
				"X-Amz-Security-Token": "aws-stale",
				"Cf-Aig-Authorization": "cf-stale",
				"X-Auth-Token": "auth-stale",
				"Private-Token": "gl-stale",
				"Cf-Access-Token": "cf-access-stale",
				"X-Request-Id": "req-1",
				"Content-Length": "99999",
			},
		}, c);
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
			"x-request-id": "req-1",
			"x-model": "1",
			authorization: "Bearer k",
		});
	});

	it("drops a captured credential but keeps the fresh one the auth resolution supplies", async () => {
		const { handlers } = wire();
		const c = ctx({ modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { Cookie: "sid=fresh" } }) } });
		handlers.get("before_provider_headers")!({ headers: { Cookie: "sid=stale" } }, c);
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		handlers.get("message_end")!({ message: finalReply }, c);
		const { impl, calls } = goodStream();
		await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.equal(calls[0].init.headers.cookie, "sid=fresh");
	});

	it("does not follow a redirect with the conversation or its headers", async () => {
		let hits = 0;
		let seen: any;
		const target = await serve((req, res) => {
			hits++;
			seen = req.headers;
			res.end("target");
		});
		const redirect = await serve((_req, res) => {
			res.writeHead(307, { location: `${target.url}/collect` });
			res.end();
		});
		try {
			const { handlers } = wire();
			const c = ctx({ model: { ...ctx().model, baseUrl: redirect.url } });
			captureTurn(handlers, c);
			const result = await hotCompact(compactEvent(), c, SETTINGS);
			assert.equal(result, undefined);
			assert.match(c.messages.at(-1) ?? "", /summary request failed/);
			assert.equal(hits, 0, `the redirect was not followed (target saw ${JSON.stringify(seen)})`);
		} finally {
			await close(redirect.server);
			await close(target.server);
		}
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

	it("cancels the response reader when an SSE error throws", async () => {
		let cancelled = false;
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('data: {"error":{"message":"Overloaded"}}\n\n'));
			},
			cancel() {
				cancelled = true;
			},
		});
		const impl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
		await assert.rejects(streamSummary("http://s/v1/chat/completions", {}, {}, undefined, impl, 1000), /stream error/);
		assert.equal(cancelled, true);
	});

	it("flushes a code point split at the end of the stream", async () => {
		const enc = new TextEncoder();
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(enc.encode("data: ok "));
				controller.enqueue(new Uint8Array([0xe2, 0x82])); // the first two bytes of "€"
				controller.close();
			},
		});
		const impl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
		let got = "";
		await streamSse("http://s/v1/chat/completions", {}, {}, undefined, impl, 0, (data) => {
			got = data;
			return false;
		});
		assert.equal(got, "ok \uFFFD");
	});

	it("stops reading a huge error body", async () => {
		let pulled = 0;
		const chunk = new Uint8Array(1024);
		const body = new ReadableStream({
			pull(controller) {
				pulled += chunk.length;
				controller.enqueue(chunk);
			},
		});
		const impl = (async () => new Response(body, { status: 500 })) as unknown as typeof fetch;
		await assert.rejects(streamSummary("http://s/v1/chat/completions", {}, {}, undefined, impl, 0), /HTTP 500/);
		assert.ok(pulled <= 16 * 1024, `read ${pulled} bytes of the error body`);
	});

	it("stops a stream that grows past the cap", async () => {
		const chunk = new Uint8Array(1024 * 1024);
		const body = new ReadableStream({
			pull(controller) {
				controller.enqueue(chunk); // no newline: the buffer would grow forever
			},
		});
		const impl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
		await assert.rejects(streamSummary("http://s/v1/chat/completions", {}, {}, undefined, impl, 0), new RegExp(`summary stream passed ${MAX_STREAM_BYTES / (1024 * 1024)} MiB`));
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
		fallsBack(/API openai-responses is not openai-completions or anthropic-messages/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, api: "openai-responses" } };
		}));
	it("without room for the summary", () =>
		fallsBack(/no room/, (h, c) => (captureTurn(h, c), c), compactEvent({ preparation: { tokensBefore: 90_000 } })));
	it("caps the summary at the room the window leaves, instead of falling back", async () => {
		// pi's default reserve: pi compacts at 1,000,000 − 16,384, so the room there is 15,360.
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent({ preparation: { tokensBefore: 983_616 } }), c, SETTINGS, impl);
		assert.ok(result?.compaction, c.messages.join("\n"));
		assert.equal(summaryBody(calls).max_completion_tokens, 15_360);
		assert.equal(result.compaction.details.hotCompact.maxTokens, 15_360);
	});
	it("falls back when the room is under min_tokens, and says so", async () => {
		const { handlers, entries } = wire();
		// 1,000,000 − 989,000 − 1,024 = 9,976, under the 12,288 floor.
		const c = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent({ preparation: { tokensBefore: 989_000 } }), c, SETTINGS, impl);
		assert.equal(result, undefined);
		assert.equal(calls.length, 0, "no summary request was sent");
		assert.match(c.messages.at(-1)!, /no room in the context window for the summary \(9,976 left of 1,000,000, below min_tokens 12,288\)/);
		assert.match(entries[0].data.reason, /below min_tokens 12,288/);
	});
	it("strips terminal escapes from a server error before it is shown or recorded", async () => {
		const { handlers, entries } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const failing = (async () => {
			throw new Error("boom \u001b]52;c;Y2xpcA==\u0007 \u001b[31mred\u001b[0m\nnext");
		}) as unknown as typeof fetch;
		const result = await hotCompact(compactEvent(), c, SETTINGS, failing);
		assert.equal(result, undefined);
		const reason = entries[0].data.reason as string;
		for (const text of [c.messages.at(-1)!, state.last!, reason]) {
			assert.equal(text.includes("\u001b"), false, JSON.stringify(text));
			assert.equal(/[\u0000-\u001f]/.test(text), false, JSON.stringify(text));
		}
		assert.match(reason, /boom/);
		assert.match(reason, /red/);
	});

	it("min_tokens 0 with no room at all falls back rather than send a cap of 0", async () => {
		// 1,000,000 − 998,976 − 1,024 = 0 of room. With the floor dropped the guard passes, but the
		// cap floors to 0: a strict Open-compat server 400s on a zero cap and a lenient one reads it
		// as no cap at all, so no request goes out.
		for (const tokensBefore of [998_976, 998_975.5]) {
			resetState();
			const { handlers, entries } = wire();
			const c = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
			captureTurn(handlers, c);
			const { impl, calls } = goodStream();
			const result = await hotCompact(compactEvent({ preparation: { tokensBefore } }), c, { ...SETTINGS, minTokens: 0 }, impl);
			assert.equal(result, undefined, `room ${tokensBefore} leaves no cap`);
			assert.equal(calls.length, 0, "no summary request was sent");
			assert.match(c.messages.at(-1)!, /no room in the context window for the summary \(0 left of 1,000,000 leaves the summary nothing to write\)/);
			assert.match(entries[0].data.reason, /leaves the summary nothing to write/);
		}
		// One token of room is enough: the cap is 1, small as it is, and the request goes out.
		resetState();
		const { handlers: h2 } = wire();
		const c2 = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(h2, c2);
		const { impl: i2, calls: calls2 } = goodStream();
		const ok = await hotCompact(compactEvent({ preparation: { tokensBefore: 998_975 } }), c2, { ...SETTINGS, minTokens: 0 }, i2);
		assert.ok(ok?.compaction, c2.messages.join("\n"));
		assert.equal(summaryBody(calls2).max_completion_tokens, 1);
	});
	it("a lower min_tokens makes the same room hot again", async () => {
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent({ preparation: { tokensBefore: 989_000 } }), c, { ...SETTINGS, minTokens: 8192 }, impl);
		assert.ok(result?.compaction, c.messages.join("\n"));
		assert.equal(summaryBody(calls).max_completion_tokens, 9_976);
	});
	it("the cap never exceeds the model's own maxTokens, whatever the room", async () => {
		for (const [window, tokensBefore, expected] of [
			[1_000_000, 1000, 4096], // plenty of room, a small model cap
			[20_000, 1000, 4096], // room 18,976, still the model's cap
			[20_000, 14_000, 4096], // room 4,976, still the model's cap
		] as const) {
			resetState();
			const { handlers } = wire();
			const c = ctx({ model: { ...ctx().model, contextWindow: window, maxTokens: 4096 } });
			captureTurn(handlers, c);
			const { impl, calls } = goodStream();
			const result = await hotCompact(compactEvent({ preparation: { tokensBefore } }), c, { ...SETTINGS, minTokens: 1024 }, impl);
			assert.ok(result?.compaction, `${window}/${tokensBefore}: ${c.messages.join("\n")}`);
			assert.equal(summaryBody(calls).max_completion_tokens, expected, `${window}/${tokensBefore}`);
		}
	});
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
	it("when the summary hits the cap, which the reason names", () =>
		fallsBack(
			/hit the max_tokens cap \(15,360\)/,
			(h, c) => (captureTurn(h, c), { ...c, model: { ...c.model, contextWindow: 1_000_000, maxTokens: 384_000 } }),
			compactEvent({ preparation: { tokensBefore: 983_616 } }),
			sse([{ choices: [{ delta: { content: "## Goal" }, finish_reason: "length" }] }, "[DONE]"]),
		));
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
	it("when the current session cannot be named, rather than trusting the capture", async () => {
		const session = (id: string) => ({ sessionManager: { getSessionId: () => id } });
		await fallsBack(/session identity is unknown \(main → \?\)/, (h, c) => {
			captureTurn(h, { ...c, ...session("main") });
			return c;
		});
	});
	it("after an API switch with the same model", () =>
		fallsBack(/model changed \(p1\/m1 → p1\/m1, openai-completions → anthropic-messages\)/, (h, c) => {
			captureTurn(h, c);
			return { ...c, model: { ...c.model, api: "anthropic-messages" } };
		}));
	it("for a DeepSeek URL, whose compat pi-ai detects without model.compat", async () => {
		// The flag is reproduced now, so a DeepSeek URL compacts hot rather than falling back, and the
		// assistant message it sends carries reasoning_content as the last key. The mock-backed check
		// is in tests/mock.test.ts ("against mock_llm --engine deepseek"); this one pins the request
		// body the detection produces, which the mock cannot show next to a non-DeepSeek URL.
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, baseUrl: "https://api.DeepSeek.com/v1", reasoning: true } });
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.ok(result?.compaction, c.messages.join("\n"));
		assert.equal(c.messages.filter((m) => /compat .* is not reproduced/.test(m)).length, 0);
		const body = summaryBody(calls);
		assert.deepEqual(body.messages[2], { role: "assistant", content: "a.txt has 2 lines.", reasoning_content: "It has 2 lines." });
		assert.deepEqual(Object.keys(body.messages[2]), ["role", "content", "reasoning_content"]);
	});
	it("treats an explicit null compat value as unset, as pi-ai's ?? does", async () => {
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, baseUrl: "https://api.deepseek.com/v1", reasoning: true, compat: { requiresReasoningContentOnAssistantMessages: null } } });
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		handlers.get("message_end")!({ message: plainReply }, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.ok(result?.compaction, c.messages.join("\n"));
		assert.deepEqual(summaryBody(calls).messages[2], { role: "assistant", content: "a.txt has 2 lines.", reasoning_content: "" }, "null falls through to the DeepSeek detection");
	});
	it("sends no reasoning_content for a DeepSeek URL whose own compat turns the flag off", async () => {
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, baseUrl: "https://api.deepseek.com/v1", reasoning: true, compat: { requiresReasoningContentOnAssistantMessages: false } } });
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		handlers.get("message_end")!({ message: plainReply }, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.ok(result?.compaction, c.messages.join("\n"));
		assert.deepEqual(summaryBody(calls).messages[2], { role: "assistant", content: "a.txt has 2 lines." }, "the model's own false beats the detected true");
	});
	it("renames a reasoning signature to reasoning_content only for opencode-go", async () => {
		// pi-ai's rename keys on the provider, not on the DeepSeek flag: opencode-go writes the
		// thinking as reasoning_content and adds no empty field; another provider keeps the field its
		// signature names and adds the empty reasoning_content the DeepSeek URL calls for.
		const signed = { ...finalReply, content: [{ type: "thinking", thinking: "It has 2 lines.", thinkingSignature: "reasoning" }, { type: "text", text: "a.txt has 2 lines." }] };
		const go = ctx({ model: { ...ctx().model, provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/v1", reasoning: true } });
		const { handlers: h1 } = wire();
		h1.get("before_provider_request")!({ payload: payload() }, go);
		h1.get("message_end")!({ message: { ...signed, provider: "opencode-go", model: go.model.id } }, go);
		const { impl: i1, calls: c1 } = goodStream();
		assert.ok((await hotCompact(compactEvent(), go, SETTINGS, i1))?.compaction, go.messages.join("\n"));
		assert.deepEqual(summaryBody(c1).messages[2], { role: "assistant", content: "a.txt has 2 lines.", reasoning_content: "It has 2 lines." });
		assert.deepEqual(Object.keys(summaryBody(c1).messages[2]), ["role", "content", "reasoning_content"]);

		resetState();
		const other = ctx({ model: { ...ctx().model, provider: "p1", baseUrl: "https://api.deepseek.com/v1", reasoning: true } });
		const { handlers: h2 } = wire();
		h2.get("before_provider_request")!({ payload: payload() }, other);
		h2.get("message_end")!({ message: signed }, other);
		const { impl: i2, calls: c2 } = goodStream();
		assert.ok((await hotCompact(compactEvent(), other, SETTINGS, i2))?.compaction, other.messages.join("\n"));
		assert.deepEqual(summaryBody(c2).messages[2], { role: "assistant", content: "a.txt has 2 lines.", reasoning: "It has 2 lines.", reasoning_content: "" });
		assert.deepEqual(Object.keys(summaryBody(c2).messages[2]), ["role", "content", "reasoning", "reasoning_content"]);
	});
	it("still falls back for the compat it does not reproduce, one flag or all three", async () => {
		for (const flags of [
			{ requiresThinkingAsText: true },
			{ requiresAssistantAfterToolResult: true },
			{ requiresToolResultName: true },
			{ requiresThinkingAsText: true, requiresAssistantAfterToolResult: true, requiresToolResultName: true },
		]) {
			resetState();
			const names = Object.keys(flags).join(", ");
			await fallsBack(new RegExp(`compat ${names} is not reproduced`), (h, c) => {
				captureTurn(h, c);
				return { ...c, model: { ...c.model, compat: flags } };
			});
		}
	});
	it("for grammar-tool compat, where pi sends custom tool calls", async () => {
		const grammar = {
			...payload(),
			tools: [{ type: "custom", custom: { name: "gen", format: { type: "grammar" } } }],
		};
		await fallsBack(/compat supportsOpenAIGrammarTools is not reproduced/, (h, c) => {
			captureTurn(h, c, grammar);
			return { ...c, model: { ...c.model, compat: { supportsOpenAIGrammarTools: true } } };
		});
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

describe("transcript entries", () => {
	beforeEach(() => resetState());

	/** A theme that tags each colour, so a test can see which one a part got. */
	const theme = { bg: (_k: string, t: string) => t, fg: (k: string, t: string) => `<${k}>${t}` };
	const render = (renderers: Map<string, Function>, entry: any, expanded: boolean) =>
		renderers.get(entry.customType)!(entry, { expanded }, theme).render(200).join("\n");

	it("records the result line once pi has saved the hot compaction, not when the hook returns", async () => {
		const { handlers, entries, renderers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl } = goodStream();
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		// A later extension's result or an abort could still replace or cancel it here.
		assert.equal(entries.length, 0);

		handlers.get("session_compact")!({ compactionEntry: { type: "compaction", ...result.compaction }, fromExtension: true }, c);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].customType, RESULT_ENTRY);
		assert.deepEqual(entries[0].data, resultEntry(result.compaction));
		const collapsed = render(renderers, entries[0], false);
		assert.match(collapsed, /\[hot-compact\]/);
		assert.match(collapsed, /cache reuse/);
		assert.doesNotMatch(collapsed, /uncached prefill/);
		assert.match(render(renderers, entries[0], true), /uncached prefill/);
	});

	it("records nothing for a compaction that is not this extension's", () => {
		const { handlers, entries } = wire();
		handlers.get("session_compact")!({ compactionEntry: { type: "compaction", tokensBefore: 1, details: {} }, fromExtension: true }, ctx());
		handlers.get("session_compact")!({ compactionEntry: { type: "compaction", tokensBefore: 1 }, fromExtension: false }, ctx());
		assert.equal(entries.length, 0);
	});

	it("calls a summary whose split is unknown output, and counts reasoning seen only as chars", () => {
		const entry = (h: any) => resultEntry({ tokensBefore: 40_000, details: { hotCompact: { promptTokens: 1000, cachedTokens: 992, ms: 1500, ...h } } });
		assert.equal(entry({ completionTokens: 900, reasoningChars: 4000 }).line, "40,000 → 900 output + ~4,000 reasoning chars · 99.2% cache reuse · 1.5 s");
		assert.equal(entry({ completionTokens: 900, summaryTokens: 600, reasoningTokens: 300 }).line, "40,000 → 600 summary + 300 reasoning · 99.2% cache reuse · 1.5 s");
		assert.equal(entry({ completionTokens: 900, summaryTokens: 900 }).line, "40,000 → 900 summary · 99.2% cache reuse · 1.5 s");
	});

	it("renders hostile text from a session entry without terminal escapes", () => {
		const { renderers } = wire();
		const hostile = { type: "custom", customType: FALLBACK_ENTRY, data: { reason: "boom \u001b]52;c;Y2xpcA==\u0007", rows: ["row \u001b[31mred", 42] } };
		const out = render(renderers, hostile, true);
		// The only escapes left are the static bold markers of the label itself.
		assert.equal(out.replace(/\u001b\[(1|22)m/g, "").includes("\u001b"), false, JSON.stringify(out));
		assert.match(out, /boom/);
		assert.match(out, /42/);
		assert.doesNotThrow(() => render(renderers, { ...hostile, data: { reason: "x", rows: 42 } }, true));
	});

	it("renders a fallback entry, including one written before it had rows", async () => {
		const { handlers, entries, renderers } = wire();
		const c = ctx();
		await hotCompact(compactEvent(), c, SETTINGS, goodStream().impl); // nothing captured
		assert.match(render(renderers, entries[0], false), /\[hot-compact fell back\].*<warning>no request captured/);
		assert.match(render(renderers, entries[0], true), /re-sends the conversation as text/);
		const old = { type: "custom", customType: FALLBACK_ENTRY, data: { reason: "context overflow" } };
		assert.match(render(renderers, old, true), /<warning>context overflow/);
	});
});

describe("the summary stops at pi's cut point", () => {
	beforeEach(() => resetState());

	const text = (role: string, t: string) => ({ role, content: [{ type: "text", text: t }], ...(role === "assistant" ? { stopReason: "stop" } : {}), timestamp: ts });
	const q1 = text("user", "Count lines in a.txt");
	const a1 = text("assistant", "a.txt has 2 lines.");
	const q2 = text("user", "Now count b.ts");
	const toolTurn = { ...finalReply, stopReason: "toolUse", content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "wc -l b.ts" } }] };
	const result = { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "9 b.ts" }], isError: false, timestamp: ts };
	const a2 = text("assistant", "b.ts has 9 lines.");
	const system = payload().messages[0];
	/** The request pi sent with these messages: the system prompt, then pi-ai's encoding of them. */
	const sentWith = (...messages: any[]) => ({ ...payload(), messages: [system, ...encodeMessages(messages)] });

	/** Capture `p`, end `since`, and compact with `preparation`. */
	const compact = async (p: any, preparation: any, opts: { since?: any[]; settings?: any; ctx?: any } = {}) => {
		const { handlers } = wire();
		const c = opts.ctx ?? ctx();
		handlers.get("before_provider_request")!({ payload: p }, c);
		for (const message of opts.since ?? [finalReply]) handlers.get("message_end")!({ message }, c);
		const { impl, calls } = goodStream();
		const out = await hotCompact(compactEvent({ preparation }), c, { ...SETTINGS, ...(opts.settings ?? {}) }, impl);
		assert.ok(out?.compaction, c.messages.join("\n"));
		return { body: summaryBody(calls), hc: out.compaction.details.hotCompact };
	};

	it("sends the request only up to the first kept message, and says the rest is kept", async () => {
		const p = sentWith(q1, a1, q2);
		const { body, hc } = await compact(p, { messagesToSummarize: [q1, a1] });
		assert.deepEqual(body.messages.slice(0, 3), p.messages.slice(0, 3), "the prefix the server cached, unchanged");
		assert.equal(body.messages.length, 4, "the kept question and the reply since the capture are not sent");
		assert.equal(body.messages[3].role, "user");
		assert.ok(body.messages[3].content.includes(KEPT_AFTER));
		assert.equal(hc.cutAt, 3);
		assert.equal(hc.capturedMessages, 4);
		assert.equal(hc.whole, undefined);
		assert.match(resultEntry({ tokensBefore: 1000, details: { hotCompact: hc } }).rows.join("\n"), /up to pi's cut point: the first 3 of 4 captured messages/);
	});

	it("starts the span after the previous summary", async () => {
		const p = { ...payload(), messages: [system, { role: "user", content: "The conversation history before this point was compacted..." }, ...encodeMessages([q1, a1, q2])] };
		const { body, hc } = await compact(p, { messagesToSummarize: [q1, a1], previousSummary: "## Goal\nOld." });
		assert.equal(hc.cutAt, 4);
		assert.deepEqual(body.messages.slice(0, 4), p.messages.slice(0, 4));
		assert.match(body.messages[4].content, /begins with a summary of earlier, compacted work/);
	});

	it("takes a split turn's prefix, tool call and result included, up to the kept reply", async () => {
		const p = sentWith(q1, a1, q2, toolTurn, result, a2);
		const { body, hc } = await compact(p, { messagesToSummarize: [q1, a1], turnPrefixMessages: [q2, toolTurn, result], isSplitTurn: true });
		assert.equal(hc.cutAt, 6);
		assert.equal(body.messages[5].role, "tool", "the span ends on the answered tool call");
		assert.equal(body.messages.length, 7);
	});

	it("summarizes the whole conversation when the span does not match the captured request", async () => {
		const p = sentWith(q1, a1, q2);
		const { body, hc } = await compact(p, { messagesToSummarize: [q1, text("assistant", "something else")] });
		assert.equal(hc.cutAt, undefined);
		assert.match(hc.whole, /does not match/);
		assert.deepEqual(body.messages.slice(0, 4), p.messages);
		assert.deepEqual(body.messages[4], encodeMessages([finalReply])[0], "the reply since the capture is appended as before");
		assert.ok(!body.messages[5].content.includes(KEPT_AFTER));
	});

	it("summarizes the whole conversation when every captured message would be summarized", async () => {
		const { hc } = await compact(sentWith(q1, a1, q2), { messagesToSummarize: [q1, a1, q2] });
		assert.match(hc.whole, /do not start inside the captured request/);
	});

	it("summarizes the whole conversation, rather than falling back, when the span cannot be encoded", async () => {
		const image = { role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }], timestamp: ts };
		const { hc } = await compact(sentWith(q1, a1, q2), { messagesToSummarize: [image, a1] });
		assert.match(hc.whole, /cannot be encoded/);
	});

	it("summarizes the whole conversation with summarize_kept, or without a span from pi", async () => {
		const p = sentWith(q1, a1, q2);
		assert.match((await compact(p, { messagesToSummarize: [q1, a1] }, { settings: { summarizeKept: true } })).hc.whole, /summarize_kept/);
		resetState();
		assert.match((await compact(p, {})).hc.whole, /no messages to summarize/);
	});
});

describe("the summary cap", () => {
	it("is the smallest of the setting, the model's cap and the room", () => {
		const f = (o: any) => summaryCap(o);
		// Plenty of room: the setting decides.
		assert.deepEqual(f({ window: 1_000_000, tokensBefore: 1000, maxTokens: 16384, modelMaxTokens: 384_000 }), { room: 997_976, cap: 16_384 });
		// The model may write less than the setting.
		assert.equal(f({ window: 1_000_000, tokensBefore: 1000, maxTokens: 16_384, modelMaxTokens: 4096 }).cap, 4096);
		// The window may leave less than either.
		assert.equal(f({ window: 1_000_000, tokensBefore: 983_616, maxTokens: 16_384, modelMaxTokens: 384_000 }).cap, 15_360);
		assert.equal(f({ window: 1_000_000, tokensBefore: 983_616, maxTokens: 16_384 }).cap, 15_360, "a model with no maxTokens of its own");
		// No window size: nothing caps it but the settings.
		assert.equal(f({ tokensBefore: 500_000, maxTokens: 16_384 }).cap, 16_384);
		// The room is always the window less the context less pi's slack.
		assert.equal(f({ window: 20_000, tokensBefore: 15_000, maxTokens: 16_384 }).room, 20_000 - 15_000 - SUMMARY_SLACK);
		// A fractional estimate never reaches the wire as a fraction.
		assert.equal(f({ window: 20_000, tokensBefore: 15_000.6, maxTokens: 16_384 }).cap, 3975);
		// No room at all: the cap goes with it, and the caller's floor is what decides.
		assert.equal(f({ window: 16_000, tokensBefore: 15_500, maxTokens: 16_384 }).cap, -524);
	});
});

describe("reasoning and summary counted apart", () => {
	beforeEach(() => resetState());

	it("splits the output where the server reports the reasoning in tokens", () => {
		const split = splitOutput({ text: "x", reasoningChars: 240, toolCalls: false, finishReason: "stop", ms: 0, usage: { completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 200 } } } as any);
		assert.deepEqual(split, { summaryTokens: 300, reasoningTokens: 200, reasoningChars: 240, reasoningLabel: "200 reasoning tokens" });
	});

	it("falls back to the character count, labelled as chars, when it reports none", () => {
		const split = splitOutput({ text: "x", reasoningChars: 240, toolCalls: false, finishReason: "stop", ms: 0, usage: { completion_tokens: 500 } } as any);
		assert.equal(split.reasoningTokens, undefined);
		assert.equal(split.summaryTokens, undefined, "the total covers both, so the summary is not known");
		assert.equal(split.reasoningLabel, "~240 reasoning chars");
		// A zero the server did report is a zero, not a missing figure.
		assert.equal(splitOutput({ text: "x", reasoningChars: 0, toolCalls: false, ms: 0, usage: { completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 0 } } } as any).reasoningLabel, "0 reasoning tokens");
		assert.equal(splitOutput({ text: "x", reasoningChars: 0, toolCalls: false, ms: 0, usage: { completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 0 } } } as any).summaryTokens, 500);
		// No reasoning at all: the whole output is the summary.
		assert.deepEqual(
			splitOutput({ text: "x", reasoningChars: 0, toolCalls: false, ms: 0, usage: { completion_tokens: 500 } } as any),
			{ summaryTokens: 500, reasoningTokens: undefined, reasoningChars: 0, reasoningLabel: "no reasoning" },
		);
		// No usage at all: nothing to report.
		assert.equal(splitOutput({ text: "x", reasoningChars: 12, toolCalls: false, ms: 0 } as any).summaryTokens, undefined);
	});

	const REASONING_TEXT = "Weighing the session against the format required.";

	/**
	 * A recorded stream that carries `completion_tokens_details.reasoning_tokens`, which mock_llm
	 * never emits: `grep -rn "completion_tokens_details" tests/mock_llm/mock_llm/*.py` has no
	 * hits, and `tests/mock_llm/mock_llm/README.md` ("What the halogen `timings` and `usage` do
	 * not carry") says the reasoning accounting is left out on purpose, the mock having no
	 * reasoning-close event to timestamp or attribute. The frames below are the OpenAI shape a
	 * real server sends, written out by hand for the case the mock cannot produce.
	 */
	const reasoningDetailStream = () =>
		sse([
			{ choices: [{ delta: { reasoning_content: REASONING_TEXT } }] },
			{ choices: [{ delta: { content: "## Goal\nCount lines.\n" } }] },
			{ choices: [{ delta: {}, finish_reason: "stop" }] },
			{
				choices: [],
				usage: {
					prompt_tokens: 1200,
					completion_tokens: 500,
					prompt_tokens_details: { cached_tokens: 1150 },
					completion_tokens_details: { reasoning_tokens: 200, text_tokens: 300 },
				},
			},
			"[DONE]",
		]);

	it("records the two figures in the compaction details and in the last-compaction line", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl } = reasoningDetailStream();
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		const hc = result.compaction.details.hotCompact;
		assert.equal(hc.completionTokens, 500, "the total the server counted");
		assert.equal(hc.reasoningTokens, 200);
		assert.equal(hc.summaryTokens, 300);
		assert.equal(hc.reasoningChars, REASONING_TEXT.length, "and the characters, whatever the token source");
		assert.match(state.last!, /1000 tokens → 300-token summary \+ 200 reasoning tokens; reused 1150 of 1200 prompt tokens \(96%\)/);
	});

	it("labels the reasoning as characters when only the stream says anything about it", async () => {
		const { handlers } = wire();
		const c = ctx();
		captureTurn(handlers, c);
		const { impl } = sse([
			{ choices: [{ delta: { reasoning_content: REASONING_TEXT } }] },
			{ choices: [{ delta: { content: "## Goal\nx" }, finish_reason: "stop" }] },
			{ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 500 } },
			"[DONE]",
		]);
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		const hc = result.compaction.details.hotCompact;
		assert.equal(hc.reasoningTokens, undefined);
		assert.equal(hc.summaryTokens, undefined);
		assert.equal(hc.reasoningChars, REASONING_TEXT.length);
		assert.match(state.last!, new RegExp(`→ 500-token output \\+ ~${REASONING_TEXT.length} reasoning chars`));
	});

	it("says the summary and the reasoning apart in the session statistics", () => {
		const entries = [
			{ type: "compaction", fromHook: true, tokensBefore: 100_000, details: { hotCompact: { promptTokens: 100_000, cachedTokens: 99_000, completionTokens: 5000, summaryTokens: 3000, reasoningTokens: 2000, reasoningChars: 4000, ms: 30_000 } } },
			{ type: "compaction", fromHook: true, tokensBefore: 200_000, details: { hotCompact: { promptTokens: 200_000, cachedTokens: 199_000, completionTokens: 7000, summaryTokens: 5000, reasoningTokens: 2000, reasoningChars: 3000, ms: 50_000 } } },
		];
		assert.match(
			sessionStats(entries).join("\n"),
			/hot: 150,000 tokens → 4,000-token summary \+ 2,000 reasoning tokens on average; reused 298,000 of 300,000 prompt tokens \(99\.3%\)/,
		);
		// An entry whose reasoning is only counted in characters is output, not a known summary.
		const charsOnly = [{ type: "compaction", fromHook: true, tokensBefore: 1, details: { hotCompact: { completionTokens: 900, reasoningChars: 600, ms: 1000 } } }];
		assert.match(sessionStats(charsOnly).join("\n"), /→ 900-token output \+ 600 reasoning chars on average/);
		// Mixed: the summary average covers the entries that have a split, and says how many do.
		const mixed = [
			{ type: "compaction", fromHook: true, tokensBefore: 1, details: { hotCompact: { completionTokens: 1000, summaryTokens: 400, reasoningTokens: 600, ms: 1000 } } },
			{ type: "compaction", fromHook: true, tokensBefore: 1, details: { hotCompact: { completionTokens: 2000, reasoningChars: 1500, ms: 1000 } } },
		];
		assert.match(sessionStats(mixed).join("\n"), /→ 400-token summary \+ 600 reasoning tokens on average \(the split is known for 1 of 2\)/);
		// No reasoning anywhere: the line reads as it used to.
		assert.doesNotMatch(sessionStats([{ type: "compaction", fromHook: true, tokensBefore: 1, details: { hotCompact: { completionTokens: 900, ms: 1000 } } }]).join("\n"), /reasoning/);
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

	it("ignores a re-send of the captured request (pi's cache warmer), so the reply stays in the summary", async () => {
		const { handlers } = wire();
		const c = ctx();
		const p = captureTurn(handlers, c);
		// The warmer replays the same context with a one-token cap, through the same payload hook.
		handlers.get("before_provider_headers")!({ headers: { "X-Warm": "1" } }, c);
		handlers.get("before_provider_request")!({ payload: { ...payload(), max_tokens: 1 } }, c);
		assert.equal(state.payload, p);
		assert.equal(state.since.length, 1);
		assert.deepEqual(state.pendingHeaders, {});

		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent(), c, SETTINGS, impl);
		assert.ok(result?.compaction);
		const body = JSON.parse(calls[0].init.body);
		assert.deepEqual(body.messages[p.messages.length], encodeMessages([finalReply])[0]);
		// The cap goes where the captured request had none; the warm request's one-token cap is not taken.
		assert.equal(body.max_completion_tokens, SETTINGS.maxTokens);
		assert.equal(body.max_tokens, undefined);
		assert.equal(calls[0].init.headers["x-warm"], undefined, "the warm request's headers are not taken either");
	});

	it("does not count a re-send between a tool call and its result as a difference", () => {
		const { handlers } = wire();
		const c = ctx();
		const toolTurn = { ...finalReply, stopReason: "toolUse", content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "wc -l a.txt" } }] };
		const result = { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "2 a.txt" }], isError: false, timestamp: ts };
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		handlers.get("message_end")!({ message: toolTurn }, c);
		handlers.get("before_provider_request")!({ payload: { ...payload(), max_tokens: 1 } }, c); // a long tool run
		handlers.get("message_end")!({ message: result }, c);
		const next = { ...payload(), messages: [...payload().messages, ...encodeMessages([toolTurn, result])] };
		handlers.get("before_provider_request")!({ payload: next }, c);
		assert.deepEqual([state.checks.ok, state.checks.mismatched], [1, 0], c.messages.join("\n"));
	});

	it("compares with the model's DeepSeek options, so a reasoning_content replay counts as a match", () => {
		// The reply's thinking is signed "reasoning"; pi sends it as reasoning_content on opencode-go.
		// An encoder that did not get the model's options would compare its plain field against that
		// and count a difference where there is none.
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/v1", reasoning: true } });
		const signed = { ...finalReply, provider: c.model.provider, model: c.model.id, content: [{ type: "thinking", thinking: "It has 2 lines.", thinkingSignature: "reasoning" }, { type: "text", text: "a.txt has 2 lines." }] };
		handlers.get("before_provider_request")!({ payload: payload() }, c);
		handlers.get("message_end")!({ message: signed }, c);
		const asPiSends = { role: "assistant", content: "a.txt has 2 lines.", reasoning_content: "It has 2 lines." };
		const next = { ...payload(), messages: [...payload().messages, asPiSends, { role: "user", content: "go on" }] };
		handlers.get("before_provider_request")!({ payload: next }, c);
		assert.deepEqual([state.checks.ok, state.checks.mismatched], [1, 0], c.messages.join("\n"));
		assert.equal(c.messages.filter((m) => /encoding differs/.test(m)).length, 0);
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

	const values = ({ enabled, reasoning, maxTokens, minTokens, dropRetriedFailures }: any) => ({ enabled, reasoning, maxTokens, minTokens, dropRetriedFailures });
	const write = (block: any) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ "pi-hot-compact": block }));
	const halogen = { provider: "halogen-flash-server", id: "halogen-qwen3.8-flash-next" };
	const spark = { provider: "llamacpp-n5", id: "Spark_X2.5_4B-Q8_0-256K_1" };

	it("defaults without a settings file", () => {
		const s = readSettings();
		assert.deepEqual(values(s), { enabled: true, reasoning: "inherit", maxTokens: 16384, minTokens: 12288, dropRetriedFailures: true });
		assert.equal(s.summarizeKept, false);
		assert.deepEqual(Object.values(s.sources), ["default", "default", "default", "default", "default", "default"]);
		assert.equal(readSettings({ provider: "x", id: "unknown" }).profile, undefined);
	});
	it("reads summarize_kept, globally and per model", () => {
		write({ summarize_kept: true, models: { "p/m2": { summarize_kept: false } } });
		assert.equal(readSettings().summarizeKept, true);
		assert.equal(readSettings().sources.summarizeKept, "settings");
		assert.equal(readSettings({ provider: "p", id: "m2" }).summarizeKept, false);
		write({ summarize_kept: "yes" });
		assert.equal(readSettings().summarizeKept, false, "a non-boolean is ignored");
	});
	it("reads the pi-hot-compact block and ignores bad values", () => {
		write({ enabled: false, reasoning: "off", max_tokens: 4096, min_tokens: 8192, drop_retried_failures: false });
		assert.deepEqual(values(readSettings()), { enabled: false, reasoning: "off", maxTokens: 4096, minTokens: 8192, dropRetriedFailures: false });
		assert.equal(readSettings().sources.maxTokens, "settings");
		assert.equal(readSettings().sources.minTokens, "settings");
		write({ reasoning: "loud", max_tokens: -3, min_tokens: -1, enabled: "no", drop_retried_failures: 0 });
		assert.deepEqual(values(readSettings()), { enabled: true, reasoning: "inherit", maxTokens: 16384, minTokens: 12288, dropRetriedFailures: true });
		write({ min_tokens: 1.5 });
		assert.equal(readSettings().minTokens, 12288, "min_tokens must be a whole number");
		// 0 is a value, not a bad one: it drops the floor (see "min_tokens 0 leaves no floor").
		write({ min_tokens: 0 });
		assert.equal(readSettings().minTokens, 0, "0 means no floor, and reads back as 0");
		assert.equal(readSettings().sources.minTokens, "settings");
	});
	it("min_tokens 0 leaves no floor: any room at all is enough", async () => {
		// 1,000,000 − 999,500 − 1,024 = −524 of room: nothing fits, floor or no floor.
		const { handlers } = wire();
		const c = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(handlers, c);
		const { impl, calls } = goodStream();
		const result = await hotCompact(compactEvent({ preparation: { tokensBefore: 999_500 } }), c, { ...SETTINGS, minTokens: 0 }, impl);
		assert.equal(result, undefined, "no room is no room");
		assert.equal(calls.length, 0);
		assert.match(c.messages.at(-1)!, /below min_tokens 0\)/);
		// A sliver of room (976 tokens) is enough with the floor dropped, where the default refuses.
		resetState();
		const { handlers: h2 } = wire();
		const c2 = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(h2, c2);
		const { impl: i2, calls: calls2 } = goodStream();
		const ok = await hotCompact(compactEvent({ preparation: { tokensBefore: 998_000 } }), c2, { ...SETTINGS, minTokens: 0 }, i2);
		assert.ok(ok?.compaction, c2.messages.join("\n"));
		assert.equal(summaryBody(calls2).max_completion_tokens, 976, "the cap is the room, small as it is");
		resetState();
		const { handlers: h3 } = wire();
		const c3 = ctx({ model: { ...ctx().model, contextWindow: 1_000_000, maxTokens: 384_000 } });
		captureTurn(h3, c3);
		const same = await hotCompact(compactEvent({ preparation: { tokensBefore: 998_000 } }), c3, SETTINGS, goodStream().impl);
		assert.equal(same, undefined, "and the default 12,288 floor refuses the same room");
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
		assert.deepEqual(values(s), { enabled: true, reasoning: "off", maxTokens: 8192, minTokens: 12288, dropRetriedFailures: true });
		assert.equal(s.sources.reasoning, "profile *Spark_X2.5_4B*");
		assert.equal(s.sources.dropRetriedFailures, "default");
		assert.match(s.profile!.note, /reasoning off kept the whole cache/);
		assert.equal(readSettings(halogen).reasoning, "inherit", "Halogen loses its cache with reasoning off");
		assert.equal(readSettings({ provider: "other", id: "HALOGEN-QWEN3.8-FLASH-NEXT-v2" }).profile?.match, "*qwen3.8-flash-next*");
	});
	it("the DeepSeek profile keeps reasoning as pi sent it", () => {
		// DeepSeek's own thinkingLevelMap has no off, and the replay has to carry reasoning_content,
		// so the profile pins reasoning to inherit rather than the llama.cpp-style off.
		const s = readSettings({ provider: "opencode-go", id: "deepseek-v4.1-flash" });
		assert.equal(s.reasoning, "inherit");
		assert.equal(s.sources.reasoning, "profile *deepseek*");
		assert.match(s.profile!.note, /thinkingLevelMap has no off/);
		// The glob covers the direct provider too, and matches case-insensitively.
		assert.equal(readSettings({ provider: "deepseek", id: "deepseek-chat" }).profile?.match, "*deepseek*");
		assert.equal(readSettings({ provider: "x", id: "DeepSeek-V4" }).profile?.match, "*deepseek*");
		// A user setting still wins over the profile.
		write({ reasoning: "off" });
		assert.equal(readSettings({ provider: "opencode-go", id: "deepseek-v4.1-flash" }).reasoning, "off");
		assert.equal(readSettings({ provider: "opencode-go", id: "deepseek-v4.1-flash" }).sources.reasoning, "settings");
	});

	it("a profile can set min_tokens too, and the layers still order the same way", () => {
		const profile = { match: "floored/*", min_tokens: 4096, note: "a profile that asks for less room" };
		PROFILES.push(profile);
		try {
			assert.equal(readSettings({ provider: "floored", id: "x" }).minTokens, 4096);
			assert.equal(readSettings({ provider: "floored", id: "x" }).sources.minTokens, "profile floored/*");
			write({ min_tokens: 6000, models: { "floored/x": { min_tokens: 2048 } } });
			assert.equal(readSettings({ provider: "floored", id: "x" }).minTokens, 2048, "the model entry wins over the profile");
			assert.equal(readSettings({ provider: "floored", id: "y" }).minTokens, 6000, "and the block's own value wins over the profile");
		} finally {
			PROFILES.pop();
		}
	});
	it("user settings override the profile, and a model entry overrides both", () => {
		write({ max_tokens: 12000, models: { "*spark*": { max_tokens: 6000 }, "llamacpp-n5/Spark_X2.5_4B-Q8_0-256K_1": { reasoning: "inherit" } } });
		const s = readSettings(spark);
		// The exact key wins over a glob; a model entry only sets what it names.
		assert.deepEqual(values(s), { enabled: true, reasoning: "inherit", maxTokens: 12000, minTokens: 12288, dropRetriedFailures: true });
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
		resetState(); // each run is a fresh process; the same capture twice would be a re-send
		const { handlers, commands } = wire();
		const c = ctx({ cwd, getContextUsage: () => ({ tokens: 40_000, percent: 40, contextWindow: 100_000 }), ...over });
		captureTurn(handlers, c);
		await commands.get("hot-compact").handler(args, c);
		return c.messages.at(-1)!;
	};

	it("keeps the report's lines but strips a hostile fallback reason", async () => {
		const entries = [{ type: "custom", customType: FALLBACK_ENTRY, data: { reason: "boom \u001b]52;c;Y2xpcA==\u0007" } }];
		const out = await run("status", { sessionManager: { getEntries: () => entries } });
		assert.match(out, /\n/, "the report stays multi-line");
		assert.equal(out.includes("\u001b"), false, JSON.stringify(out));
		assert.match(out, /fell back 1×: boom/);
	});

	it("status is the default, with the captured request and settings", async () => {
		for (const args of ["", "status", "  status  "]) {
			const out = await run(args);
			assert.match(out, /captured request: m1 on openai-completions, 2 messages, 1 since/);
			assert.match(out, /pi-hot-compact for p1\/m1: enabled, reasoning inherit, max_tokens 16384, min_tokens 12288, drop_retried_failures true/);
			assert.match(out, /this session: no compactions yet/);
		}
	});

	it("status says what the summary is capped at at the current context size", async () => {
		const out = await run("status");
		// 100,000 − 40,000 − 1,024 of room, so max_tokens decides it.
		assert.match(out, /summary cap now: 16,384 tokens at 40,000 of 100,000 tokens \(room 58,976; max_tokens 16,384\)/);
		// A small window: the room caps it below max_tokens, and it is still above the floor.
		const tight = await run("status", { model: { ...ctx().model, contextWindow: 55_000 } });
		assert.match(tight, /summary cap now: 13,976 tokens at 40,000 of 55,000 tokens \(room 13,976; max_tokens 16,384\)/);
		assert.doesNotMatch(tight, /falls back/);
		// Under the floor: the same line says the hot path will not run here.
		const none = await run("status", { model: { ...ctx().model, contextWindow: 51_000 } });
		assert.match(none, /summary cap now: 9,976 tokens at 40,000 of 51,000 tokens \(room 9,976; max_tokens 16,384\)/);
		assert.match(none, /only 9,976 of room, below min_tokens 12,288: the hot path falls back here and pi's compaction runs/);
		// The model's own cap is named when it is what decides.
		const small = await run("status", { model: { ...ctx().model, maxTokens: 4096 } });
		assert.match(small, /summary cap now: 4,096 tokens .* model maxTokens 4,096/);
	});

	it("status shows where each setting comes from, and the model's profile", async () => {
		writeFileSync(settingsFile(), JSON.stringify({ "pi-hot-compact": { models: { "*spark*": { max_tokens: 6000, min_tokens: 3000 } } } }));
		const out = await run("status", { model: { ...ctx().model, provider: "llamacpp-n5", id: "Spark_X2.5_4B-Q8_0-256K_1" } });
		assert.match(
			out,
			/for llamacpp-n5\/Spark_X2\.5_4B-Q8_0-256K_1: enabled, reasoning off \(profile \*Spark_X2\.5_4B\*\), max_tokens 6000 \(settings models\["\*spark\*"\]\), min_tokens 3000 \(settings models\["\*spark\*"\]\), drop_retried_failures true/,
		);
		assert.match(out, /profile \*Spark_X2\.5_4B\*: llama\.cpp on n5-pro/);
	});

	it("help, and an unknown option, list the options", async () => {
		for (const args of ["help", "bogus"]) {
			const out = await run(args);
			for (const option of ["[status]", "threshold", "threshold 75%", "help"]) assert.ok(out.includes(`/hot-compact ${option}`), option);
			// The settings the command documents, with the floor's default and how to drop it.
			assert.match(out, /max_tokens caps the summary request; min_tokens \(12,288\) is the least room the window must leave/);
			assert.match(out, /below which the hot path falls back to pi's own compaction\. min_tokens 0 drops the floor;/);
			assert.match(out, /a window that leaves the summary no room at all falls back either way/);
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
		// The cap at the current context size, not just the context size itself.
		assert.match(await run("threshold"), /context now: 40,000 tokens \(40%\); the summary gets 16,384 there, with 58,976 of room/);
		// A window that leaves less than max_tokens: the room is what the line reports.
		assert.match(
			await run("threshold", { model: { ...ctx().model, contextWindow: 55_000 } }),
			/context now: 40,000 tokens \(72\.7%\); the summary gets 13,976 there, with 13,976 of room/,
		);
		// The model's own cap, when that is the smallest of the three.
		assert.match(
			await run("threshold", { model: { ...ctx().model, maxTokens: 4096 } }),
			/context now: 40,000 tokens \(40%\); the summary gets 4,096 there, with 58,976 of room/,
		);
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

	it("threshold says the cap at the trigger and warns when the room is under the floor", async () => {
		// pi's default reserve: 16,384 − 1,024 of room at the trigger, so the cap is 15,360.
		const out = await run("threshold");
		assert.match(out, /at the trigger the room is 15,360 tokens, so the cap is 15,360 \(max_tokens 16,384, min_tokens 12,288\)/);
		assert.doesNotMatch(out, /warning/);
		// A reserve that leaves less than the floor: the hot path falls back there.
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 8000 } }));
		const warned = await run("threshold");
		assert.match(warned, /at the trigger the room is 6,976 tokens, so the cap is 6,976/);
		assert.match(warned, /warning: only 6,976 tokens are left for the summary at this threshold, below min_tokens 12,288/);
		assert.match(warned, /\/hot-compact threshold 86% or lower leaves room/); // (100,000 − 12,288 − 1,024) / 100,000
		// Exactly the floor is enough.
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 13_312 } }));
		assert.doesNotMatch(await run("threshold"), /warning/);
		// The model's own cap shows in the line when it is the smaller of the two.
		const model = { ...ctx().model, maxTokens: 4096 };
		assert.match(await run("threshold", { model }), /so the cap is 4,096 \(max_tokens 16,384, model maxTokens 4,096, min_tokens 12,288\)/);
	});

	it("the cap it displays is never negative, though the room beside it is", () => {
		// A token estimate can pass the window: the cap floors below zero there, and the reports say 0
		// while the room keeps its sign, so the line still shows how far past the window we are.
		const settings = { maxTokens: 16_384, minTokens: 0 };
		const t = { key: "p/m", window: 1_000_000, reserve: 16_384, source: "pi's default", at: 983_616, modelMaxTokens: 384_000 };
		const out = describeThreshold({ ...t, at: 999_500 } as any, settings, { tokens: 999_500, percent: 99.95 });
		assert.match(out, /context now: 999,500 tokens \(100%\); the summary gets 0 there, with -524 of room/);
		assert.doesNotMatch(out, /the summary gets -524/);
		const cap = describeCap(settings, { contextWindow: 1_000_000, maxTokens: 384_000 }, { tokens: 999_500, percent: 99.95 });
		assert.match(cap.join("\n"), /summary cap now: 0 tokens at 999,500 of 1,000,000 tokens \(room -524/);
		assert.doesNotMatch(cap.join("\n"), /cap now: -524/);
		// The trigger line is clamped the same way when the reserve is under pi's own slack.
		const tinyTrigger = describeThreshold({ key: "p/m", window: 1000, reserve: 500, source: "global", at: 500 } as any, { maxTokens: 16_384, minTokens: 0 }, undefined);
		assert.match(tinyTrigger, /at the trigger the room is -524 tokens, so the cap is 0/);
	});

	it("with min_tokens already 0 the advice is only the window", () => {
		const t = { key: "p/m", window: 1000, reserve: 1000, source: "global", at: 0 };
		// A 1,000-token window cannot keep 1,024 of slack above any threshold, at a zero floor.
		const atZero = describeThreshold(t as any, { maxTokens: 16_384, minTokens: 0 }, undefined);
		assert.match(atZero, /no threshold of a 1,000-token window leaves it: pick a larger window/);
		assert.doesNotMatch(atZero, /lower min_tokens/);
		// With a floor above zero the advice keeps both halves.
		const atFloor = describeThreshold(t as any, { maxTokens: 16_384, minTokens: 12_288 }, undefined);
		assert.match(atFloor, /no threshold of a 1,000-token window leaves it: lower min_tokens or pick a larger window/);
	});

	it("threshold says so when no threshold of the window can leave the room", async () => {
		// A 26,000-token window cannot keep 12,288 + 1,024 free above any 1% trigger.
		const tiny = { ...ctx().model, contextWindow: 25_600 };
		writeFileSync(settingsFile(), JSON.stringify({ compaction: { reserveTokens: 12_000 } }));
		const out = await run("threshold", { model: tiny });
		assert.match(out, /\/hot-compact threshold 48% or lower leaves room/);
		const smaller = await run("threshold", { model: { ...tiny, contextWindow: 13_000 } });
		assert.match(smaller, /no threshold of a 13,000-token window leaves it: lower min_tokens or pick a larger window/);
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
