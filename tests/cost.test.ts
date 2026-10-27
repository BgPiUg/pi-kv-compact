import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calculateCost } from "@earendil-works/pi-ai/models";
import { toAnthropicUsage } from "../extensions/anthropic.ts";
import { costFor } from "../extensions/commands.ts";
import { toUsage } from "../extensions/index.ts";

const MODEL = {
	provider: "opencode-go",
	id: "claude-haiku-5-5",
	cost: {
		input: 0.1,
		output: 0.5,
		cacheRead: 0.01,
		cacheWrite: 0.125,
		tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
	},
};

function piUsage(usage: any) {
	return {
		...usage,
		totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function sameAsPi(actual: any, usage: any, model: any = MODEL): void {
	assert.deepEqual(actual, calculateCost(model, piUsage(usage)), JSON.stringify(usage));
}

describe("costFor", () => {
	it("uses the base rates below the tier", () => {
		const usage = { input: 800, output: 500, cacheRead: 50_000, cacheWrite: 200 };
		sameAsPi(costFor(MODEL, usage), usage);
	});

	it("uses the tier rates once the prompt crosses the threshold", () => {
		const usage = { input: 800, output: 500, cacheRead: 235_000, cacheWrite: 200 };
		sameAsPi(costFor(MODEL, usage), usage);
	});

	it("picks the highest tier crossed", () => {
		const model = {
			cost: {
				input: 1,
				output: 2,
				cacheRead: 0.1,
				cacheWrite: 1,
				tiers: [
					{ inputTokensAbove: 100_000, input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2 },
					{ inputTokensAbove: 500_000, input: 3, output: 6, cacheRead: 0.3, cacheWrite: 3 },
				],
			},
		};
		const usage = { input: 1_000, output: 100, cacheRead: 600_000, cacheWrite: 500 };
		sameAsPi(costFor(model, usage), usage, model);
	});

	it("charges 1-hour cache writes at twice the input rate", () => {
		const usage = { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 200, cacheWrite1h: 100 };
		sameAsPi(costFor(MODEL, usage), usage);
	});
});

describe("toAnthropicUsage", () => {
	it("prices a tiered cache-read-heavy summary as pi-ai does", () => {
		const outcome = {
			text: "",
			reasoningChars: 0,
			toolCalls: false,
			ms: 0,
			usage: { input_tokens: 800, output_tokens: 500, cache_read_input_tokens: 235_000, cache_creation_input_tokens: 200 },
		};
		const actual = toAnthropicUsage(outcome, MODEL);
		assert.equal(actual.totalTokens, 800 + 500 + 235_000 + 200);
		sameAsPi(actual.cost, { input: 800, output: 500, cacheRead: 235_000, cacheWrite: 200 });
	});

	it("prices the 1-hour part of a cache write at twice the input rate", () => {
		const outcome = {
			text: "",
			reasoningChars: 0,
			toolCalls: false,
			ms: 0,
			usage: {
				input_tokens: 1_000,
				output_tokens: 10,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 200,
				cache_creation: { ephemeral_1h_input_tokens: 100 },
			},
		};
		const actual = toAnthropicUsage(outcome, MODEL);
		sameAsPi(actual.cost, { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 200, cacheWrite1h: 100 });
	});
});

describe("toUsage", () => {
	it("subtracts cache writes from input and prices them as writes", () => {
		const outcome = {
			usage: { prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 } },
		};
		const actual = toUsage(outcome, 400, MODEL);
		assert.deepEqual([actual.input, actual.cacheRead, actual.cacheWrite, actual.totalTokens], [500, 400, 100, 1_050]);
		sameAsPi(actual.cost, { input: 500, output: 50, cacheRead: 400, cacheWrite: 100 });
	});

	it("uses the tier for a large cached prompt", () => {
		const outcome = { usage: { prompt_tokens: 236_000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 235_000 } } };
		const actual = toUsage(outcome, 235_000, MODEL);
		assert.equal(actual.input, 1_000);
		sameAsPi(actual.cost, { input: 1_000, output: 500, cacheRead: 235_000, cacheWrite: 0 });
	});
});
