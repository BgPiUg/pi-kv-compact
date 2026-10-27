import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import piHotCompact, { hotCompact, resetState, state } from "../extensions/index.ts";
import { type Mock, startMock } from "./mock.ts";

const SETTINGS = { enabled: true, reasoning: "inherit" as const, maxTokens: 4096, minTokens: 12288, dropRetriedFailures: true };

/**
 * One mock-backed session: the agent turn that warms the server's cache, the capture of that
 * request, and a compaction of it. Returns the compaction result, the summary request the mock
 * logged, and the reply the agent turn produced.
 */
async function compactAfterTurn(opts: {
	mock: Mock;
	handlers: Map<string, Function>;
	ctx: any;
	tokensBefore: number;
	customInstructions?: string;
	settings?: any;
	payload?: any;
}) {
	const payload = opts.payload ?? {
		model: "mock-model",
		messages: [
			{ role: "system", content: "You are a coding agent. ".repeat(50) },
			{ role: "user", content: "Count the lines in a.txt and tell me." },
		],
		stream: true,
		stream_options: { include_usage: true },
		max_completion_tokens: 512,
	};
	// The agent turn, as pi sends it: the server now holds this prompt.
	const turn = await fetch(`${opts.ctx.model.baseUrl}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
	const text = await turn.text();
	const reply = text
		.split("\n")
		.filter((l) => l.startsWith("data: {"))
		.map((l) => JSON.parse(l.slice(6)))
		.map((c: any) => c.choices?.[0]?.delta?.content ?? "")
		.join("");
	assert.ok(reply.length > 0, "the agent turn answered");

	opts.handlers.get("before_provider_request")!({ payload }, opts.ctx);
	opts.handlers.get("message_end")!(
		{ message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: 1 } },
		opts.ctx,
	);
	const event = {
		reason: "threshold",
		preparation: {
			tokensBefore: opts.tokensBefore,
			firstKeptEntryId: "e1",
			fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() },
		},
		branchEntries: [],
		customInstructions: opts.customInstructions,
		signal: new AbortController().signal,
	};
	const result = await hotCompact(event, opts.ctx, opts.settings ?? SETTINGS);
	const logged = (await opts.mock.requests()).filter((r: any) => r.path === "/v1/chat/completions");
	return { result, summaryRequest: logged.at(-1), turnRequests: logged.length };
}

let mock: Mock;
const mockRequests = () => mock.requests();

describe("against mock_llm", () => {
	before(async () => {
		mock = await startMock();
	});
	after(async () => {
		await mock?.stop();
	});
	beforeEach(async () => {
		resetState();
		await mock.clear(); // each test sees only the requests it made
	});

	const wire = (model: any) => {
		const handlers = new Map<string, Function>();
		piHotCompact({ on: (name: string, fn: Function) => handlers.set(name, fn) });
		const messages: string[] = [];
		const c: any = {
			messages,
			hasUI: true,
			ui: { notify: (m: string) => messages.push(m) },
			model: { api: "openai-completions", id: "mock-model", provider: "mock", baseUrl: `${mock.url}/v1`, ...model },
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }) },
		};
		return { handlers, c, messages };
	};

	it("the summary request extends the prefix the server cached on the agent turn", async () => {
		const { handlers, c } = wire({ contextWindow: 100_000 });
		const { result, summaryRequest, turnRequests } = await compactAfterTurn({ mock, handlers, ctx: c, tokensBefore: 1000 });
		assert.ok(result?.compaction, "a hot compaction, not a fallback");
		const hc = result.compaction.details.hotCompact;
		assert.equal(turnRequests, 2, "the agent turn and the summary");
		const turnPrompt = (await mockRequests()).filter((r: any) => r.path === "/v1/chat/completions")[0].usage.prompt_tokens;
		// The whole turn prompt is reused (the mock's llama slot also keeps the reply, which the
		// summary request re-sends as the next message, so reuse may run past the prompt).
		assert.ok(hc.cachedTokens >= turnPrompt, `${hc.cachedTokens} reused, the turn's prompt was ${turnPrompt}`);
		assert.ok(hc.promptTokens > hc.cachedTokens);
	});

	it("a request cut at pi's cut point is still served from the cache the later turn left", async () => {
		const { handlers, c } = wire({ contextWindow: 100_000 });
		const system = { role: "system", content: "You are a coding agent. ".repeat(50) };
		const q1 = "Count the lines in a.txt and tell me.";
		const q2 = "Now count the lines in b.ts.";
		const send = async (messages: any[]) => {
			const res = await fetch(`${c.model.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "mock-model", messages, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 512 }),
			});
			return (await res.text())
				.split("\n")
				.filter((l) => l.startsWith("data: {"))
				.map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "")
				.join("");
		};
		const a1 = await send([system, { role: "user", content: q1 }]);
		// The second turn, as pi sends it: the server's cache now holds this prompt and its reply.
		const second = [system, { role: "user", content: q1 }, { role: "assistant", content: a1 }, { role: "user", content: q2 }];
		const a2 = await send(second);
		const payload = { model: "mock-model", messages: second, stream: true, stream_options: { include_usage: true }, max_completion_tokens: 512 };
		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: a2 }], stopReason: "stop", timestamp: 1 } }, c);

		// pi keeps the second question and its answer, and summarizes the first exchange.
		const messagesToSummarize = [
			{ role: "user", content: q1, timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: a1 }], stopReason: "stop", timestamp: 1 },
		];
		const event = {
			reason: "threshold",
			preparation: { tokensBefore: 1000, firstKeptEntryId: "e3", messagesToSummarize, fileOps: { read: new Set(), edited: new Set(), written: new Set() } },
			branchEntries: [],
			signal: new AbortController().signal,
		};
		const result = await hotCompact(event, c, SETTINGS);
		assert.ok(result?.compaction, c.messages.join("\n"));
		const hc = result.compaction.details.hotCompact;
		assert.equal(hc.cutAt, 3);
		const logged = (await mockRequests()).filter((r: any) => r.path === "/v1/chat/completions");
		assert.deepEqual(logged.at(-1).body.messages.slice(0, 3), second.slice(0, 3), "the summary request is the second turn cut after the first answer");
		assert.equal(logged.at(-1).body.messages.length, 4);
		// Everything up to the cut came from the cache: the first turn's prompt and its answer.
		const upToCut = logged[0].usage.total_tokens;
		assert.ok(hc.cachedTokens >= upToCut, `${hc.cachedTokens} reused, the first turn and its answer were ${upToCut}`);
		assert.ok(hc.promptTokens > hc.cachedTokens);
	});

	it("at pi's default reserve a 1M window gives a capped, still-hot compaction", async () => {
		// opencode-go/deepseek-v4.1-flash's shape: a 1M window, 384,000 maxTokens, and pi's
		// default reserveTokens of 16,384, which is where pi compacts. The room there is
		// 1,000,000 − 983,616 − 1,024 = 15,360: under max_tokens, over the 12,288 floor.
		const { handlers, c } = wire({ contextWindow: 1_000_000, maxTokens: 384_000 });
		const { result, summaryRequest } = await compactAfterTurn({
			mock,
			handlers,
			ctx: c,
			tokensBefore: 1_000_000 - 16_384,
			settings: { ...SETTINGS, maxTokens: 16_384 },
		});
		assert.ok(result?.compaction, `the summary is hot at pi's default reserve: ${c.messages.join("\n")}`);
		assert.equal(summaryRequest.body.max_completion_tokens, 15_360, "the request carries the capped max_tokens");
		assert.equal(result.compaction.details.hotCompact.maxTokens, 15_360);
		assert.equal(result.compaction.details.hotCompact.reasoning, "inherit");
	});

	it("a window with less room than min_tokens falls back, and sends nothing", async () => {
		const { handlers, c } = wire({ contextWindow: 1_000_000, maxTokens: 384_000 });
		// 1,000,000 − 989,000 − 1,024 = 9,976 of room, under the 12,288 floor.
		const { result, turnRequests } = await compactAfterTurn({
			mock,
			handlers,
			ctx: c,
			tokensBefore: 989_000,
			settings: { ...SETTINGS, maxTokens: 16_384 },
		});
		assert.equal(result, undefined, "no compaction: pi's own runs");
		assert.equal(turnRequests, 1, "only the agent turn reached the server");
		assert.match(c.messages.at(-1)!, /no room in the context window for the summary \(9,976 left of 1,000,000, below min_tokens 12,288\)/);
	});

	it("counts the reasoning apart when the server streams it", async () => {
		// The mock's `reasoning` scenario streams `reasoning_content` deltas, which is what a
		// reasoning model does; the tag rides in the summary instruction's "Additional focus".
		const { handlers, c } = wire({ contextWindow: 100_000 });
		const { result, summaryRequest } = await compactAfterTurn({
			mock,
			handlers,
			ctx: c,
			tokensBefore: 1000,
			customInstructions: "[mock:reasoning]",
		});
		assert.ok(result?.compaction, "the reasoning reply is still a usable summary");
		assert.equal(summaryRequest.scenario, "reasoning", "the mock ran the reasoning scenario");
		const hc = result.compaction.details.hotCompact;
		assert.ok(hc.reasoningChars > 0, `reasoning characters were counted: ${hc.reasoningChars}`);
		assert.equal(hc.reasoningTokens, undefined, "the mock reports no reasoning token count");
		assert.equal(hc.summaryTokens, undefined, "so the summary cannot be split out of the total");
		assert.ok(hc.completionTokens > 0);
		assert.match(state.last!, /~[\d,]+ reasoning chars/, state.last);
	});

	it("records the cap it sent, so a summary that hit it says which cap", async () => {
		// The mock answers with `finish_reason: length` for its length scenario.
		const { handlers, c } = wire({ contextWindow: 1_000_000, maxTokens: 384_000 });
		const { result } = await compactAfterTurn({
			mock,
			handlers,
			ctx: c,
			tokensBefore: 1_000_000 - 16_384,
			customInstructions: "[mock:length]",
			settings: { ...SETTINGS, maxTokens: 16_384 },
		});
		assert.equal(result, undefined);
		assert.match(c.messages.at(-1)!, /the summary hit the max_tokens cap \(15,360\)/);
	});
});

/**
 * `--engine deepseek`: the chat route answering in the shape the opencode Go proxy does, from
 * `tests/fixtures/opencode/deepseek/`. This is the DeepSeek task's end-to-end check — the model
 * that used to fall back because of `requiresReasoningContentOnAssistantMessages` now compacts
 * hot, and the reuse it reports comes from `usage.prompt_tokens_details.cached_tokens` in whole
 * 128-token blocks.
 */
describe("against mock_llm --engine deepseek", () => {
	const DS = "deepseek-v4.1-flash";
	let ds: Mock;
	before(async () => {
		ds = await startMock(["--engine", "deepseek", "--model-id", DS, "--model", DS]);
	});
	after(async () => {
		await ds?.stop();
	});
	beforeEach(async () => {
		resetState();
		await ds.clear();
	});

	/** The same wiring as above, for the DeepSeek model pi-workflow-research runs. */
	const wireDs = () => {
		const handlers = new Map<string, Function>();
		piHotCompact({ on: (name: string, fn: Function) => handlers.set(name, fn) });
		const messages: string[] = [];
		const c: any = {
			messages,
			hasUI: true,
			ui: { notify: (m: string) => messages.push(m) },
			model: {
				api: "openai-completions",
				id: DS,
				provider: "deepseek",
				baseUrl: `${ds.url}/v1`,
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 384_000,
				cost: { input: 0.28, output: 0.42, cacheRead: 0.028 },
			},
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }) },
		};
		return { handlers, c, messages };
	};

	const dsPayload = () => ({
		model: DS,
		messages: [
			{ role: "system", content: "You are a coding agent. ".repeat(50) },
			{ role: "user", content: "Count the lines in a.txt and tell me." },
		],
		stream: true,
		stream_options: { include_usage: true },
		max_tokens: 512,
	});

	it("compacts hot where the DeepSeek compat used to force a fallback", async () => {
		const { handlers, c, messages } = wireDs();
		const { result, summaryRequest } = await compactAfterTurn({
			mock: ds,
			handlers,
			ctx: c,
			tokensBefore: 1_000_000 - 16_384,
			settings: { ...SETTINGS, maxTokens: 16_384 },
			payload: dsPayload(),
		});
		assert.ok(result?.compaction, `the DeepSeek model compacts hot: ${messages.join("\n")}`);
		assert.equal(messages.filter((m) => /compat .* is not reproduced/.test(m)).length, 0, "no compat fallback");
		// The appended assistant turn carries the field DeepSeek requires, and it is the last key.
		const appended = summaryRequest.body.messages[2];
		assert.equal(appended.role, "assistant");
		assert.deepEqual(Object.keys(appended), ["role", "content", "reasoning_content"]);
		assert.equal(appended.reasoning_content, "", "an answer with no thinking of its own sends the empty field");
	});

	it("reads the reuse from prompt_tokens_details.cached_tokens, as the samples report it", async () => {
		const { handlers, c, messages } = wireDs();
		const { result, summaryRequest } = await compactAfterTurn({
			mock: ds,
			handlers,
			ctx: c,
			tokensBefore: 1_000_000 - 16_384,
			settings: { ...SETTINGS, maxTokens: 16_384 },
			payload: dsPayload(),
		});
		const hc = result.compaction.details.hotCompact;
		const reported = summaryRequest.usage.prompt_tokens_details.cached_tokens;
		assert.equal(typeof reported, "number", "the engine reports reuse in prompt_tokens_details.cached_tokens");
		assert.equal(hc.cachedTokens, reported, "the extension read that field, not another one");
		assert.ok(hc.cachedTokens > 0, `the replay was a cache hit: ${hc.cachedTokens}`);
		assert.equal(hc.cachedTokens % 128, 0, "the proxy counts reuse in whole 128-token blocks");
		assert.ok(hc.cachedTokens < hc.promptTokens, "the appended messages are the new tokens");
		assert.match(messages.at(-1)!, new RegExp(`reused ${hc.cachedTokens} of ${hc.promptTokens} prompt tokens`));
		// Priced with the reuse: the input is what is left over the cached part.
		assert.equal(result.compaction.usage.cacheRead, hc.cachedTokens);
		assert.equal(result.compaction.usage.input, hc.promptTokens - hc.cachedTokens);
	});

	it("the reasoning the engine reports is counted apart from the summary", async () => {
		// The engine's reasoning scenario streams `reasoning_content` and reports
		// `completion_tokens_details.reasoning_tokens`, as sample 002 does (227 of 265), so the
		// split pi-ai reads is known here and the summary is what is left of the total.
		const { handlers, c, messages } = wireDs();
		const { result, summaryRequest } = await compactAfterTurn({
			mock: ds,
			handlers,
			ctx: c,
			tokensBefore: 1_000_000 - 16_384,
			customInstructions: "[mock:reasoning]",
			settings: { ...SETTINGS, maxTokens: 16_384 },
			payload: dsPayload(),
		});
		assert.ok(result?.compaction, messages.join("\n"));
		const hc = result.compaction.details.hotCompact;
		assert.ok(hc.reasoningChars > 0, `reasoning streamed: ${hc.reasoningChars} chars`);
		assert.equal(typeof hc.reasoningTokens, "number", "the engine reported the reasoning in tokens");
		assert.ok(hc.reasoningTokens > 0);
		assert.equal(hc.summaryTokens, hc.completionTokens - hc.reasoningTokens, "the summary is the total less the reasoning");
		assert.equal(hc.reasoningTokens, summaryRequest.usage.completion_tokens_details.reasoning_tokens);
		assert.match(messages.at(-1)!, new RegExp(`${hc.summaryTokens}-token summary \\+ ${hc.reasoningTokens} reasoning tokens`));
	});
});
