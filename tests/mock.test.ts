import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import piHotCompact, { hotCompact, resetState } from "../extensions/index.ts";
import { type Mock, startMock } from "./mock.ts";

const SETTINGS = { enabled: true, reasoning: "inherit" as const, maxTokens: 4096, dropRetriedFailures: true };

describe("against mock_llm", () => {
	let mock: Mock;
	before(async () => {
		mock = await startMock();
	});
	after(async () => {
		await mock?.stop();
	});
	beforeEach(() => resetState());

	it("the summary request extends the prefix the server cached on the agent turn", async () => {
		const handlers = new Map<string, Function>();
		piHotCompact({ on: (name: string, fn: Function) => handlers.set(name, fn) });
		const c: any = {
			hasUI: false,
			model: { api: "openai-completions", id: "mock-model", provider: "mock", baseUrl: `${mock.url}/v1`, contextWindow: 100_000 },
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }) },
		};
		const payload = {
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
		const turn = await fetch(`${mock.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
		const text = await turn.text();
		const reply = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6))).map((c: any) => c.choices?.[0]?.delta?.content ?? "").join("");
		assert.ok(reply.length > 0);

		handlers.get("before_provider_request")!({ payload }, c);
		handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: 1 } }, c);
		const event = {
			reason: "threshold",
			preparation: { tokensBefore: 1000, firstKeptEntryId: "e1", fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() } },
			branchEntries: [],
			signal: new AbortController().signal,
		};
		const result = await hotCompact(event, c, SETTINGS);
		assert.ok(result?.compaction, "a hot compaction, not a fallback");
		const hc = result.compaction.details.hotCompact;
		const logged = (await mock.requests()).filter((r: any) => r.path === "/v1/chat/completions");
		assert.equal(logged.length, 2, "the agent turn and the summary");
		const turnPrompt = logged[0].usage.prompt_tokens;
		// The whole turn prompt is reused (the mock's llama slot also keeps the reply, which the
		// summary request re-sends as the next message, so reuse may run past the prompt).
		assert.ok(hc.cachedTokens >= turnPrompt, `${hc.cachedTokens} reused, the turn's prompt was ${turnPrompt}`);
		assert.ok(hc.promptTokens > hc.cachedTokens);
	});
});
