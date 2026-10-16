/**
 * pi-hot-compact — compaction summaries that reuse the conversation's KV cache.
 *
 * Pi's default compaction re-serializes the conversation as text and sends it in a
 * fresh request, so the server processes the whole context again. This extension
 * instead replays the last request pi sent, appends the messages since then and a
 * summary instruction, and lets the server resume from its cached prefix: only the
 * appended tokens are new. Everything else stays pi's: when to compact, where to cut,
 * the kept tail, split turns, the compaction entry. Whenever the hot path cannot run
 * (overflow recovery, no request captured in this process, a model switch, an
 * unencodable message, an error), it returns nothing and pi's own compaction runs.
 */
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { encodeMessages, Unencodable } from "./encode.ts";
import { buildSummaryBody, cachedTokens, type ReasoningMode, streamSummary } from "./request.ts";

/** Pi's own summarization requests start with this system prompt; they are not agent turns. */
const PI_SUMMARIZER_SYSTEM = "You are a context summarization assistant";

const FORMAT = `## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** The instruction appended as the last user message. Same format as pi's own summaries. */
export function summaryInstruction(hasPreviousSummary: boolean, customInstructions?: string): string {
	const lead = hasPreviousSummary
		? "The conversation above begins with a summary of earlier, compacted work, followed by newer messages. " +
			"Create an updated structured context checkpoint that another LLM will use to continue the work: keep " +
			"everything still relevant from the earlier summary, add the new progress, decisions and context, and " +
			"move finished items to Done."
		: "Create a structured context checkpoint summary of the conversation above that another LLM will use to " +
			"continue the work.";
	let text =
		"STOP working on the task. Do not call tools and do not continue the conversation: ONLY output the " +
		`summary.\n\n${lead}\n\nUse this EXACT format:\n\n${FORMAT}`;
	if (customInstructions) text += `\n\nAdditional focus: ${customInstructions}`;
	return text;
}

interface Settings {
	enabled: boolean;
	reasoning: ReasoningMode;
	maxTokens: number;
}

/**
 * The `pi-hot-compact` block of pi's settings.json: enabled, reasoning ("inherit", the default,
 * or "off"), max_tokens. Reasoning "off" is faster but loses the cache on some servers (Halogen).
 */
export function readSettings(): Settings {
	const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	let block: any = {};
	try {
		block = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))["pi-hot-compact"] ?? {};
	} catch {
		// No settings file, or not JSON: defaults.
	}
	const maxTokens = Number(block.max_tokens);
	return {
		enabled: block.enabled !== false,
		reasoning: block.reasoning === "off" ? "off" : "inherit",
		maxTokens: Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : 16384,
	};
}

/** pi's computeFileLists + formatFileOperations. */
function fileLists(read: Iterable<string>, modified: Iterable<string>): { readFiles: string[]; modifiedFiles: string[] } {
	const mod = new Set(modified);
	return { readFiles: [...new Set(read)].filter((f) => !mod.has(f)).sort(), modifiedFiles: [...mod].sort() };
}

function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

/**
 * Files from this compaction's span plus those carried by the previous compaction.
 * Pi carries the previous lists only for its own summaries (`fromHook` false), so the
 * lists in an extension-written one are merged here.
 */
function collectFiles(preparation: any, branchEntries: any[]): { readFiles: string[]; modifiedFiles: string[] } {
	const ops = preparation.fileOps ?? {};
	const read = new Set<string>(ops.read ?? []);
	const modified = new Set<string>([...(ops.edited ?? []), ...(ops.written ?? [])]);
	const previous = [...(branchEntries ?? [])].reverse().find((e) => e?.type === "compaction");
	if (previous?.fromHook && previous.details) {
		for (const f of previous.details.readFiles ?? []) read.add(f);
		for (const f of previous.details.modifiedFiles ?? []) modified.add(f);
	}
	return fileLists(read, modified);
}

/** pi Usage from an OpenAI-style usage block, priced with the model's per-million costs. */
function toUsage(outcome: any, cached: number, model: any): any {
	const prompt = outcome.usage?.prompt_tokens ?? 0;
	const output = outcome.usage?.completion_tokens ?? 0;
	const input = Math.max(0, prompt - cached);
	const c = model?.cost ?? {};
	const cost = {
		input: (input * (c.input ?? 0)) / 1e6,
		output: (output * (c.output ?? 0)) / 1e6,
		cacheRead: (cached * (c.cacheRead ?? 0)) / 1e6,
		cacheWrite: 0,
		total: 0,
	};
	cost.total = cost.input + cost.output + cost.cacheRead;
	return { input, output, cacheRead: cached, cacheWrite: 0, totalTokens: prompt + output, cost };
}

function notify(ctx: any, message: string, level: "info" | "warning" | "error" = "info"): void {
	try {
		if (ctx?.hasUI && typeof ctx.ui?.notify === "function") {
			ctx.ui.notify(message, level);
			return;
		}
	} catch {
		// A stale ctx: fall through to stderr.
	}
	// Headless (pi -p): stdout is pi's, stderr is free.
	console.error(`[hot-compact] ${message}`);
}

/** Module state: one session per process. Exported for tests. */
export const state = {
	payload: undefined as any,
	headers: {} as Record<string, string | null>,
	/** Messages that ended after `payload` was sent: what the hot request must append. */
	since: [] as any[],
	checks: { ok: 0, mismatched: 0, unencodable: 0, firstMismatch: undefined as string | undefined },
	last: undefined as string | undefined,
};

export function resetState(): void {
	state.payload = undefined;
	state.headers = {};
	state.since = [];
	state.checks = { ok: 0, mismatched: 0, unencodable: 0, firstMismatch: undefined };
	state.last = undefined;
}

function isAgentPayload(payload: any): boolean {
	if (!payload || !Array.isArray(payload.messages) || payload.messages.length === 0) return false;
	const first = payload.messages[0];
	const text = typeof first?.content === "string" ? first.content : "";
	return !text.startsWith(PI_SUMMARIZER_SYSTEM);
}

/**
 * Check this extension's encoding of the messages since the previous payload against
 * what pi actually sent next. A mismatch only costs cache reuse; it is counted and
 * reported once so encoder drift does not go unnoticed.
 */
function checkEncoding(ctx: any, previous: any, next: any): void {
	let encoded: any[];
	try {
		encoded = encodeMessages(convertToLlm(state.since));
	} catch (error) {
		if (error instanceof Unencodable) {
			state.checks.unencodable++;
			return;
		}
		throw error;
	}
	if (encoded.length === 0) return;
	const at = previous.messages.length;
	const samePrefix =
		next.messages.length >= at + encoded.length &&
		JSON.stringify(next.messages[at - 1]) === JSON.stringify(previous.messages[at - 1]);
	if (!samePrefix) return; // pi rewrote earlier context (context edits); nothing to compare
	const actual = next.messages.slice(at, at + encoded.length);
	if (JSON.stringify(actual) === JSON.stringify(encoded)) {
		state.checks.ok++;
		return;
	}
	state.checks.mismatched++;
	if (!state.checks.firstMismatch) {
		state.checks.firstMismatch = `pi sent ${JSON.stringify(actual).slice(0, 200)} — encoded ${JSON.stringify(encoded).slice(0, 200)}`;
		notify(ctx, "encoding differs from pi's for this provider; compaction will reuse less cache (see /hot-compact)", "warning");
	}
}

/** Skip the hot path: pi's own compaction runs instead. */
function fallBack(ctx: any, why: string): undefined {
	state.last = `fell back to pi's compaction: ${why}`;
	notify(ctx, `${why}; using pi's compaction`);
	return undefined;
}

export async function hotCompact(event: any, ctx: any, settings: Settings, fetchImpl: typeof fetch = fetch): Promise<any> {
	if (!settings.enabled) return undefined;
	if (event.reason === "overflow") return fallBack(ctx, "context overflow");
	const payload = state.payload;
	if (!payload) return fallBack(ctx, "no request captured in this process");
	const model = ctx.model;
	if (model?.api !== "openai-completions") return fallBack(ctx, `API ${model?.api} is not openai-completions`);
	if (payload.model !== model.id) return fallBack(ctx, `model changed (${payload.model} → ${model.id})`);
	const prep = event.preparation;
	if (prep.tokensBefore + settings.maxTokens + 1024 > (model.contextWindow ?? Infinity)) {
		return fallBack(ctx, "no room in the context window for the summary");
	}

	let appended: any[];
	try {
		appended = encodeMessages(convertToLlm(state.since));
	} catch (error) {
		if (error instanceof Unencodable) return fallBack(ctx, `cannot encode ${error.message}`);
		throw error;
	}
	const instruction = summaryInstruction(Boolean(prep.previousSummary), event.customInstructions);
	const body = buildSummaryBody(payload, appended, instruction, settings);

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth?.ok) return fallBack(ctx, "no credentials for the model");
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (auth.apiKey) headers.Authorization = `Bearer ${auth.apiKey}`;
	for (const source of [auth.headers ?? {}, state.headers]) {
		for (const [k, v] of Object.entries(source)) {
			if (v === null || v === undefined) delete headers[k];
			else headers[k] = String(v);
		}
	}
	delete headers["content-length"];
	const url = `${(auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "")}/chat/completions`;

	let outcome;
	try {
		outcome = await streamSummary(url, headers, body, event.signal, fetchImpl);
	} catch (error) {
		if (event.signal?.aborted) return undefined; // pi reports the abort itself
		return fallBack(ctx, `summary request failed (${error instanceof Error ? error.message : String(error)})`);
	}
	if (outcome.toolCalls) return fallBack(ctx, "the summary called a tool");
	if (outcome.finishReason === "length") return fallBack(ctx, `the summary hit max_tokens (${settings.maxTokens})`);
	const text = outcome.text.trim();
	if (text.length === 0) return fallBack(ctx, "the summary came back empty");

	const files = collectFiles(prep, event.branchEntries);
	const cached = cachedTokens(outcome);
	const prompt = outcome.usage?.prompt_tokens ?? 0;
	const pct = prompt > 0 ? Math.round((cached / prompt) * 100) : 0;
	state.last =
		`${prep.tokensBefore} tokens → ${outcome.usage?.completion_tokens ?? "?"}-token summary; ` +
		`reused ${cached} of ${prompt} prompt tokens (${pct}%) in ${(outcome.ms / 1000).toFixed(1)} s`;
	notify(ctx, state.last);
	return {
		compaction: {
			summary: text + formatFileOperations(files.readFiles, files.modifiedFiles),
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: prep.tokensBefore,
			usage: toUsage(outcome, cached, model),
			details: {
				...files,
				hotCompact: {
					model: model.id,
					promptTokens: prompt,
					cachedTokens: cached,
					completionTokens: outcome.usage?.completion_tokens,
					ms: outcome.ms,
					reasoning: settings.reasoning,
					encoderChecks: { ...state.checks },
				},
			},
		},
	};
}

export default function piHotCompact(pi: any): void {
	pi.on("session_start", () => resetState());

	pi.on("before_provider_headers", (event: any) => {
		state.headers = { ...(event.headers ?? {}) };
	});

	pi.on("before_provider_request", (event: any, ctx: any) => {
		const payload = event.payload;
		if (!isAgentPayload(payload)) return undefined;
		if (state.payload) {
			try {
				checkEncoding(ctx, state.payload, payload);
			} catch {
				// The check is advisory; never let it disturb a request.
			}
		}
		state.payload = payload;
		state.since = [];
		return undefined;
	});

	pi.on("message_end", (event: any) => {
		if (event?.message) state.since.push(event.message);
	});

	pi.on("session_before_compact", (event: any, ctx: any) => hotCompact(event, ctx, readSettings()));

	pi.registerCommand?.("hot-compact", {
		description: "Show pi-hot-compact's state: captured request, encoder checks, last compaction.",
		handler: async (_args: string, ctx: any) => {
			const s = readSettings();
			const c = state.checks;
			notify(
				ctx,
				[
					`pi-hot-compact: ${s.enabled ? "enabled" : "disabled"}, reasoning ${s.reasoning}, max_tokens ${s.maxTokens}`,
					`captured request: ${state.payload ? `${state.payload.model}, ${state.payload.messages.length} messages, ${state.since.length} since` : "none"}`,
					`encoder checks: ${c.ok} matched, ${c.mismatched} differed, ${c.unencodable} skipped${c.firstMismatch ? `\nfirst difference: ${c.firstMismatch}` : ""}`,
					`last compaction: ${state.last ?? "none"}`,
				].join("\n"),
			);
		},
	});
}
