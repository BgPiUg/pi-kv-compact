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
import { join } from "node:path";
import { agentDir, describeCap, describeThreshold, FALLBACK_ENTRY, fmt, HELP, parseThreshold, piSetting, SUBCOMMANDS, sessionStats, setThreshold, summaryCap, threshold } from "./commands.ts";
import { encodeMessages, type EncodeOptions, Unencodable } from "./encode.ts";
import { globMatch, type ModelSettings, PROFILES } from "./profiles.ts";
import { buildSummaryBody, cachedTokens, type ReasoningMode, streamSummary, type SummaryOutcome } from "./request.ts";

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

/**
 * Qwen-style models often get a call wrong and fix it on the next try or two. Those attempts
 * say nothing about the project, and a summary that lists them invites the same mistakes.
 * Failures that are facts (a failing test, a hang, a missing command) must stay.
 */
export const RETRIED_FAILURES =
	"Leave out failed tool calls that were mistakes in the call itself and that a later call then did " +
	"correctly: invalid or misnamed arguments, a mistyped path, edit text that did not match the file, a " +
	"script with a syntax error or a wrong API name, a file used before it was written. Record only the " +
	"call that worked. Also leave out non-zero exits that were not failures (grep finding nothing, a " +
	"process killed on purpose). Keep failures that are facts about the project or the environment: " +
	"failing tests or builds, timeouts and hangs, files or commands that do not exist here, approaches " +
	"that were tried and abandoned, and errors that are still unresolved. If the same kind of call " +
	"mistake happened repeatedly, note the correct usage once under Critical Context.";

/** The instruction appended as the last user message. Same format as pi's own summaries. */
export function summaryInstruction(hasPreviousSummary: boolean, customInstructions?: string, dropRetriedFailures = true): string {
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
	if (dropRetriedFailures) text += `\n\n${RETRIED_FAILURES}`;
	if (customInstructions) text += `\n\nAdditional focus: ${customInstructions}`;
	return text;
}

type Key = "enabled" | "reasoning" | "maxTokens" | "minTokens" | "dropRetriedFailures";

interface Settings {
	enabled: boolean;
	reasoning: ReasoningMode;
	maxTokens: number;
	/** Least room the window must leave the summary; below it the hot path falls back to pi. */
	minTokens: number;
	dropRetriedFailures: boolean;
	/** Where each value comes from: "default", "profile <glob>", "settings" or "settings models[<key>]". */
	sources: Record<Key, string>;
	/** The built-in profile that matched the model, if any. */
	profile?: { match: string; note: string };
}

const DEFAULTS = { enabled: true, reasoning: "inherit" as ReasoningMode, maxTokens: 16384, minTokens: 12288, dropRetriedFailures: true };

/** The valid values of one settings layer, in the settings file's names. Invalid ones are ignored. */
function layer(block: ModelSettings | undefined): Partial<Record<Key, any>> {
	const out: Partial<Record<Key, any>> = {};
	if (!block || typeof block !== "object") return out;
	if (typeof block.enabled === "boolean") out.enabled = block.enabled;
	if (block.reasoning === "inherit" || block.reasoning === "off") out.reasoning = block.reasoning;
	if (Number.isInteger(block.max_tokens) && (block.max_tokens as number) > 0) out.maxTokens = block.max_tokens;
	if (Number.isInteger(block.min_tokens) && (block.min_tokens as number) >= 0) out.minTokens = block.min_tokens;
	if (typeof block.drop_retried_failures === "boolean") out.dropRetriedFailures = block.drop_retried_failures;
	return out;
}

/**
 * The `pi-hot-compact` block of pi's settings.json, resolved for a model: the defaults, then
 * the first built-in profile matching `<provider>/<model id>` (profiles.ts), then the block's
 * own values, then its `models` entry for the model (the exact key, else the first matching
 * glob). Keys: enabled, reasoning ("inherit" or "off"), max_tokens, min_tokens,
 * drop_retried_failures. Reasoning "off" is faster but loses the cache on some servers (Halogen).
 */
export function readSettings(model?: { provider?: string; id?: string }): Settings {
	let block: any = {};
	try {
		block = JSON.parse(readFileSync(join(agentDir(), "settings.json"), "utf8"))["pi-hot-compact"] ?? {};
	} catch {
		// No settings file, or not JSON: defaults.
	}
	const settings: Settings = {
		...DEFAULTS,
		sources: { enabled: "default", reasoning: "default", maxTokens: "default", minTokens: "default", dropRetriedFailures: "default" },
	};
	const apply = (values: Partial<Record<Key, any>>, source: string) => {
		for (const [k, v] of Object.entries(values) as [Key, any][]) {
			(settings as any)[k] = v;
			settings.sources[k] = source;
		}
	};
	const key = model?.id ? `${model.provider}/${model.id}` : undefined;
	const profile = key ? PROFILES.find((p) => globMatch(p.match, key)) : undefined;
	if (profile) {
		apply(layer(profile), `profile ${profile.match}`);
		settings.profile = { match: profile.match, note: profile.note };
	}
	apply(layer(block), "settings");
	const models = block.models && typeof block.models === "object" ? block.models : {};
	const userKey = key && (key in models ? key : Object.keys(models).find((k) => globMatch(k, key)));
	if (userKey) apply(layer(models[userKey]), `settings models["${userKey}"]`);
	return settings;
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

/**
 * Reasoning and summary counted apart. `completion_tokens` covers both, so the summary is what
 * is left once the reasoning is subtracted — but only where the server reports the reasoning in
 * tokens, which pi-ai reads the same way (`parseChunkUsage` in pi-ai's openai-completions.js).
 * Where it does not, the reasoning is measured by the characters this extension counted,
 * labelled as chars because they are not a token count. Summaries took 1.2K–5.5K tokens in the
 * runs measured so far; the reasoning is the unknown half of `max_tokens`, which is why the two
 * are recorded separately.
 */
export function splitOutput(outcome: SummaryOutcome): {
	summaryTokens?: number;
	reasoningTokens?: number;
	reasoningChars: number;
	/** How the reasoning is measured, for `state.last` and the status line. */
	reasoningLabel: string;
} {
	const completion = typeof outcome.usage?.completion_tokens === "number" ? outcome.usage.completion_tokens : undefined;
	const reported = outcome.usage?.completion_tokens_details?.reasoning_tokens;
	const reasoningTokens = typeof reported === "number" ? reported : undefined;
	const reasoningChars = outcome.reasoningChars ?? 0;
	// The summary is the total less the reasoning; with no reasoning at all the whole output is it.
	const summaryTokens =
		completion !== undefined && reasoningTokens !== undefined
			? Math.max(0, completion - reasoningTokens)
			: completion !== undefined && reasoningChars === 0
				? completion
				: undefined;
	const reasoningLabel =
		reasoningTokens !== undefined
			? `${fmt(reasoningTokens)} reasoning tokens`
			: reasoningChars > 0
				? `~${fmt(reasoningChars)} reasoning chars`
				: "no reasoning";
	return { summaryTokens, reasoningTokens, reasoningChars, reasoningLabel };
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
	/** The provider the payload went to: a model id alone does not say which server. */
	provider: undefined as string | undefined,
	/** The session the payload belongs to; another session in this process (a subagent) is not ours. */
	sessionId: undefined as string | undefined,
	/** The headers of the request `payload` was sent with. */
	headers: {} as Record<string, string | null>,
	/** The headers of the latest request, until its payload shows whether it was an agent turn. */
	pendingHeaders: {} as Record<string, string | null>,
	/** Messages that ended after `payload` was sent: what the hot request must append. */
	since: [] as any[],
	checks: { ok: 0, mismatched: 0, unencodable: 0, firstMismatch: undefined as string | undefined },
	last: undefined as string | undefined,
};

/** Drop the captured request: it no longer describes the context pi will compact. */
function forgetRequest(): void {
	state.payload = undefined;
	state.provider = undefined;
	state.sessionId = undefined;
	state.headers = {};
	state.pendingHeaders = {};
	state.since = [];
}

export function resetState(): void {
	forgetRequest();
	state.checks = { ok: 0, mismatched: 0, unencodable: 0, firstMismatch: undefined };
	state.last = undefined;
	llamaCppByModel.clear();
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
		encoded = encodeMessages(convertToLlm(state.since), encoderOptions(ctx));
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

/** Records a fallback in the session, for /hot-compact's statistics; set when pi loads the extension. */
let appendEntry: ((customType: string, data: any) => void) | undefined;

/** Skip the hot path: pi's own compaction runs instead. */
function fallBack(ctx: any, why: string): undefined {
	state.last = `fell back to pi's compaction: ${why}`;
	notify(ctx, `${why}; using pi's compaction`);
	try {
		appendEntry?.(FALLBACK_ENTRY, { reason: why });
	} catch {
		// Statistics only.
	}
	return undefined;
}

/** Answers of probeLlamaCpp, per base URL and model. A connection error is not kept: it is asked again. */
const llamaCppByModel = new Map<string, LlamaCppAnswer>();

/** Whether a server is llama.cpp, and what the answer rests on (shown in the compaction details). */
export interface LlamaCppAnswer {
	value: boolean;
	reason: string;
}

/**
 * Whether the server at `base` is llama.cpp: its OpenAI model list says `owned_by: "llamacpp"`
 * (a single llama-server and the router both do; Halogen says "halogen"). The model's own
 * entry decides; without one, every entry must be llama.cpp's.
 */
export async function isLlamaCpp(
	base: string,
	modelId: string,
	headers: Record<string, string>,
	fetchImpl: typeof fetch,
	signal?: AbortSignal,
): Promise<boolean> {
	return (await probeLlamaCpp(base, modelId, headers, fetchImpl, signal)).value;
}

export async function probeLlamaCpp(
	base: string,
	modelId: string,
	headers: Record<string, string>,
	fetchImpl: typeof fetch,
	signal?: AbortSignal,
): Promise<LlamaCppAnswer> {
	const key = `${base} ${modelId}`;
	const known = llamaCppByModel.get(key);
	if (known) return known;
	const timeout = AbortSignal.timeout(5000);
	const answer = (value: boolean, reason: string) => {
		const result = { value, reason };
		llamaCppByModel.set(key, result);
		return result;
	};
	let response: Response;
	try {
		response = await fetchImpl(`${base}/models`, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
	} catch (error) {
		// A list that takes over 5 s would cost that much on every compaction; a refused
		// connection is quick, and the server may be back next time.
		if (timeout.aborted && !signal?.aborted) return answer(false, "the model list took over 5 s");
		return { value: false, reason: `the model list failed (${error instanceof Error ? error.message : String(error)})` };
	}
	try {
		if (!response.ok) return answer(false, `the model list answered HTTP ${response.status}`);
		const list = (await response.json())?.data;
		if (!Array.isArray(list)) return answer(false, "the model list has no data array");
		const entry = list.find((m: any) => m?.id === modelId);
		if (entry) return answer(entry.owned_by === "llamacpp", `the model is owned_by ${JSON.stringify(entry.owned_by)}`);
		const all = list.length > 0 && list.every((m: any) => m?.owned_by === "llamacpp");
		return answer(all, all ? "every listed model is owned_by \"llamacpp\"" : "the model is not listed and not every listed model is llama.cpp's");
	} catch {
		if (signal?.aborted) return { value: false, reason: "aborted" };
		return answer(false, "the model list is not JSON");
	}
}

/** Headers that describe one HTTP message, not the request: never replayed. */
const PER_MESSAGE_HEADERS = new Set(["content-length", "host", "connection", "keep-alive", "transfer-encoding"]);

/**
 * The summary request's headers: the model's key as a default, as the OpenAI client pi uses
 * sets it, then the captured request's headers (pi's routing and attribution headers) without
 * its credentials, then the model's freshly resolved ones, which win (a provider may
 * authenticate with its own `Authorization` header). Names are lower-cased so a captured
 * `Content-Length` cannot survive as a duplicate.
 */
export function summaryHeaders(captured: Record<string, string | null>, auth: any): Record<string, string> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`;
	for (const [source, fresh] of [[captured, false], [auth.headers ?? {}, true]] as const) {
		for (const [k, v] of Object.entries(source)) {
			const name = k.toLowerCase();
			if (!fresh && name === "authorization") continue; // possibly expired: only the fresh one counts
			if (v === null || v === undefined) delete headers[name];
			else headers[name] = String(v);
		}
	}
	for (const name of PER_MESSAGE_HEADERS) delete headers[name];
	return headers;
}

/**
 * pi-ai compat flags that change the encoding in a way `encode.ts` does not reproduce; with any
 * of them on the hot path falls back. `requiresReasoningContentOnAssistantMessages` is off this
 * list: DeepSeek's field is reproduced, and its option is read from the same place pi-ai reads it.
 */
const UNSUPPORTED_COMPAT = [
	"requiresThinkingAsText",
	"requiresAssistantAfterToolResult",
	"requiresToolResultName",
];

/**
 * A compat flag as pi-ai resolves it: the model's own value, else what pi-ai's detectCompat
 * derives from the provider and URL. Of these flags it derives only one, for DeepSeek.
 */
function compatFlag(model: any, flag: string): boolean {
	const own = model?.compat?.[flag];
	if (own !== undefined) return Boolean(own);
	const deepSeek = model?.provider === "deepseek" || String(model?.baseUrl ?? "").toLowerCase().includes("deepseek.com");
	return flag === "requiresReasoningContentOnAssistantMessages" && deepSeek;
}

/**
 * The model fields `encodeMessages` has to be given to match what pi sends for this model:
 * the images rule, `model.reasoning`, `model.provider` (the opencode-go rename) and the
 * DeepSeek `reasoning_content` flag, detected the way pi-ai detects it.
 */
function encoderOptions(ctx: any): EncodeOptions {
	return {
		images: imagesSent(ctx),
		reasoning: Boolean(ctx?.model?.reasoning),
		provider: ctx?.model?.provider,
		requiresReasoningContentOnAssistantMessages: compatFlag(ctx?.model, "requiresReasoningContentOnAssistantMessages"),
	};
}

/** Whether pi sends images to this model: it takes them and `images.blockImages` is off. */
function imagesSent(ctx: any): boolean {
	return Boolean(ctx?.model?.input?.includes?.("image")) && piSetting(ctx?.cwd ?? process.cwd(), ["images", "blockImages"]) !== true;
}

/**
 * pi's `httpIdleTimeoutMs`, read as pi's parseHttpIdleTimeoutMs reads it: a number of
 * milliseconds or a string of one, "disabled" or 0 for no limit, 300 s when unset or invalid.
 */
export function idleTimeoutMs(cwd: string): number {
	let value = piSetting(cwd, ["httpIdleTimeoutMs"]);
	if (typeof value === "string") {
		const text = value.trim();
		value = text.toLowerCase() === "disabled" ? 0 : text.length > 0 ? Number(text) : undefined;
	}
	if (!(typeof value === "number" && Number.isFinite(value) && value >= 0)) return 300_000;
	// Longer than a timer can wait (2^31 - 1 ms, about 24.8 days): no limit. pi hands such a
	// value to undici unchanged, and a request through its dispatcher then waits as if unlimited.
	return value > 2_147_483_647 ? 0 : Math.floor(value);
}

/** The hot path; any error it did not expect falls back to pi's compaction too. */
export async function hotCompact(event: any, ctx: any, settings: Settings, fetchImpl: typeof fetch = fetch): Promise<any> {
	try {
		return await hotCompactOrFail(event, ctx, settings, fetchImpl);
	} catch (error) {
		if (event?.signal?.aborted) return undefined; // pi reports the abort itself
		return fallBack(ctx, `unexpected error (${error instanceof Error ? error.message : String(error)})`);
	}
}

async function hotCompactOrFail(event: any, ctx: any, settings: Settings, fetchImpl: typeof fetch): Promise<any> {
	if (!settings.enabled) return undefined;
	if (event.reason === "overflow") return fallBack(ctx, "context overflow");
	const payload = state.payload;
	if (!payload) return fallBack(ctx, "no request captured in this process");
	const model = ctx.model;
	if (model?.api !== "openai-completions") return fallBack(ctx, `API ${model?.api} is not openai-completions`);
	const sessionId = sessionOf(ctx);
	if (state.sessionId && sessionId && state.sessionId !== sessionId) return fallBack(ctx, "the captured request is another session's");
	const compat = UNSUPPORTED_COMPAT.filter((flag) => compatFlag(model, flag));
	if (compat.length > 0) return fallBack(ctx, `compat ${compat.join(", ")} is not reproduced`);
	if (payload.model !== model.id || (state.provider && state.provider !== model.provider)) {
		return fallBack(ctx, `model changed (${state.provider ?? "?"}/${payload.model} → ${model.provider}/${model.id})`);
	}
	const prep = event.preparation;
	// The room the window leaves over the context pi is about to compact, less what pi keeps free
	// for the reply itself. Cap the summary at it; fall back only when the room itself is under
	// `min_tokens`, since a small `max_tokens` is a choice and no room is a wall.
	const { room, cap: maxTokens } = summaryCap({
		window: model.contextWindow,
		tokensBefore: prep.tokensBefore,
		maxTokens: settings.maxTokens,
		modelMaxTokens: model.maxTokens,
	});
	if (room < settings.minTokens) {
		return fallBack(ctx, `no room in the context window for the summary (${fmt(room)} left of ${fmt(model.contextWindow)}, below min_tokens ${fmt(settings.minTokens)})`);
	}
	if (maxTokens <= 0) {
		// With `min_tokens 0` the floor lets any room through, but a room under one token floors to a
		// cap of 0: a strict Open-compat server 400s on it and a lenient one reads it as no cap at
		// all. The room is floored for the same reason the cap is.
		return fallBack(ctx, `no room in the context window for the summary (${fmt(Math.floor(room))} left of ${fmt(model.contextWindow)} leaves the summary nothing to write)`);
	}

	let appended: any[];
	try {
		appended = encodeMessages(convertToLlm(state.since), encoderOptions(ctx));
	} catch (error) {
		if (error instanceof Unencodable) return fallBack(ctx, `cannot encode ${error.message}`);
		throw error;
	}
	const instruction = summaryInstruction(Boolean(prep.previousSummary), event.customInstructions, settings.dropRetriedFailures);

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth?.ok) return fallBack(ctx, "no credentials for the model");
	const headers = summaryHeaders(state.headers, auth);
	const base = (auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "");
	const url = `${base}/chat/completions`;
	// Only reasoning "off" needs to know the server (see reasoningOff in request.ts).
	const server = settings.reasoning === "off" ? await probeLlamaCpp(base, model.id, headers, fetchImpl, event.signal) : undefined;
	const llamaCpp = server?.value ?? false;
	const body = buildSummaryBody(payload, appended, instruction, { ...settings, maxTokens, llamaCpp });

	let outcome;
	try {
		outcome = await streamSummary(url, headers, body, event.signal, fetchImpl, idleTimeoutMs(ctx.cwd ?? process.cwd()));
	} catch (error) {
		if (event.signal?.aborted) return undefined; // pi reports the abort itself
		return fallBack(ctx, `summary request failed (${error instanceof Error ? error.message : String(error)})`);
	}
	if (outcome.toolCalls) return fallBack(ctx, "the summary called a tool");
	if (outcome.finishReason === "length") return fallBack(ctx, `the summary hit the max_tokens cap (${fmt(maxTokens)})`);
	// pi-ai rejects a stream without a finish reason; a cut-off summary must not replace the history.
	if (!outcome.finishReason) return fallBack(ctx, "the summary stream ended without a finish_reason");
	// pi-ai's mapStopReason takes "stop" and "end" as a normal stop.
	if (outcome.finishReason !== "stop" && outcome.finishReason !== "end") return fallBack(ctx, `the summary stopped with finish_reason ${outcome.finishReason}`);
	const text = outcome.text.trim();
	if (text.length === 0) return fallBack(ctx, "the summary came back empty");

	const files = collectFiles(prep, event.branchEntries);
	const cached = cachedTokens(outcome);
	const prompt = outcome.usage?.prompt_tokens ?? 0;
	const pct = prompt > 0 ? Math.round((cached / prompt) * 100) : 0;
	const split = splitOutput(outcome);
	const summary = split.summaryTokens !== undefined ? `${split.summaryTokens}-token summary` : `${outcome.usage?.completion_tokens ?? 0}-token output`;
	state.last =
		`${prep.tokensBefore} tokens → ${summary} + ${split.reasoningLabel}; ` +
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
					summaryTokens: split.summaryTokens,
					reasoningTokens: split.reasoningTokens,
					reasoningChars: split.reasoningChars,
					maxTokens,
					ms: outcome.ms,
					reasoning: settings.reasoning,
					...(server ? { llamaCpp, llamaCppReason: server.reason } : {}),
					dropRetriedFailures: settings.dropRetriedFailures,
					encoderChecks: { ...state.checks },
				},
			},
		},
	};
}

const from = (s: Settings, k: Key) => (s.sources[k] === "default" ? "" : ` (${s.sources[k]})`);

/** The `status` report: settings, the captured request, encoder checks and session statistics. */
function status(ctx: any): string {
	const s = readSettings(ctx.model);
	const c = state.checks;
	let entries: any[] = [];
	try {
		entries = ctx.sessionManager?.getEntries?.() ?? [];
	} catch {
		// No session (an in-memory run): no statistics.
	}
	return [
		`pi-hot-compact${ctx.model?.id ? ` for ${ctx.model.provider}/${ctx.model.id}` : ""}: ` +
			[
				`${s.enabled ? "enabled" : "disabled"}${from(s, "enabled")}`,
				`reasoning ${s.reasoning}${from(s, "reasoning")}`,
				`max_tokens ${s.maxTokens}${from(s, "maxTokens")}`,
				`min_tokens ${s.minTokens}${from(s, "minTokens")}`,
				`drop_retried_failures ${s.dropRetriedFailures}${from(s, "dropRetriedFailures")}`,
			].join(", "),
		...(s.profile ? [`profile ${s.profile.match}: ${s.profile.note}`] : []),
		...describeCap(s, ctx.model, ctx.getContextUsage?.()),
		`captured request: ${state.payload ? `${state.payload.model}, ${state.payload.messages.length} messages, ${state.since.length} since` : "none"}`,
		`encoder checks: ${c.ok} matched, ${c.mismatched} differed, ${c.unencodable} skipped${c.firstMismatch ? `\nfirst difference: ${c.firstMismatch}` : ""}`,
		`last compaction in this process: ${state.last ?? "none"}`,
		...sessionStats(entries),
	].join("\n");
}

/** `/hot-compact threshold [value]`: show pi's compaction threshold for the model, or set it. */
function thresholdCommand(arg: string, ctx: any): string {
	const model = ctx.model;
	if (!model) return "no model selected";
	const cwd = ctx.cwd ?? process.cwd();
	if (arg === "") return describeThreshold(threshold(model, cwd), readSettings(model), ctx.getContextUsage?.());
	const fraction = parseThreshold(arg);
	if (fraction === undefined) return `not a threshold: ${arg} (use a percentage of the context window, 1–99%, e.g. 75%)`;
	const { file, shadowed } = setThreshold(model, fraction, cwd);
	const lines = [`saved in ${file}`, describeThreshold(threshold(model, cwd), readSettings(model), ctx.getContextUsage?.())];
	if (shadowed) lines.push(`warning: ${shadowed} still decides it`);
	lines.push("pi reads it at start: /reload applies it to this session; new pi processes use it");
	return lines.join("\n");
}

function sessionOf(ctx: any): string | undefined {
	try {
		return ctx?.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

export default function piHotCompact(pi: any): void {
	appendEntry = typeof pi.appendEntry === "function" ? (type, data) => pi.appendEntry(type, data) : undefined;
	pi.on("session_start", () => resetState());
	// After a compaction or a move in the session tree the captured request is another context.
	pi.on("session_compact", () => forgetRequest());
	pi.on("session_tree", () => forgetRequest());

	// pi fires this for every request, its own summaries included, and before the payload
	// event of the same request; the headers are kept only if the payload is an agent turn's.
	pi.on("before_provider_headers", (event: any) => {
		state.pendingHeaders = { ...(event.headers ?? {}) };
	});

	pi.on("before_provider_request", (event: any, ctx: any) => {
		const payload = event.payload;
		const headers = state.pendingHeaders;
		state.pendingHeaders = {};
		if (!isAgentPayload(payload)) return undefined;
		if (state.payload) {
			try {
				checkEncoding(ctx, state.payload, payload);
			} catch {
				// The check is advisory; never let it disturb a request.
			}
		}
		state.payload = payload;
		state.provider = ctx?.model?.provider;
		state.sessionId = sessionOf(ctx);
		state.headers = headers;
		state.since = [];
		return undefined;
	});

	pi.on("message_end", (event: any, ctx: any) => {
		if (!event?.message) return;
		const id = sessionOf(ctx);
		if (state.sessionId && id && id !== state.sessionId) return; // another session's turn
		state.since.push(event.message);
	});

	pi.on("session_before_compact", (event: any, ctx: any) => hotCompact(event, ctx, readSettings(ctx.model)));

	pi.registerCommand?.("hot-compact", {
		description: "pi-hot-compact: status (default), threshold [N%], help",
		getArgumentCompletions: (prefix: string) => {
			const items = SUBCOMMANDS.filter((c) => c.value.startsWith(prefix.trim()));
			return items.length > 0 ? items : null;
		},
		handler: async (args: string, ctx: any) => {
			const [sub = "status", ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
			let text: string;
			let level: "info" | "warning" | "error" = "info";
			try {
				if (sub === "status") text = status(ctx);
				else if (sub === "threshold") text = thresholdCommand(rest.join(" "), ctx);
				else if (sub === "help") text = HELP;
				else {
					text = `unknown option: ${sub}\n${HELP}`;
					level = "warning";
				}
			} catch (error) {
				text = `/hot-compact ${sub}: ${error instanceof Error ? error.message : String(error)}`;
				level = "error";
			}
			notify(ctx, text, level);
		},
	});
}
