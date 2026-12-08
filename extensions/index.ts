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
import { Box, replaceControlCharacters, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, costFor, describeCap, describeThreshold, FALLBACK_ENTRY, fmt, HELP, parseThreshold, piSetting, RESULT_ENTRY, resultEntry, SUBCOMMANDS, sessionStats, setThreshold, summaryCap, threshold } from "./commands.ts";
import {
	anthropicBetaHeader,
	anthropicCachedTokens,
	anthropicMessagesUrl,
	anthropicStopProblem,
	buildAnthropicSummaryBody,
	encodeAnthropicMessages,
	streamAnthropicSummary,
	toAnthropicUsage,
} from "./anthropic.ts";
import { encodeMessages, type EncodeOptions, Unencodable } from "./encode.ts";
import { globMatch, type ModelSettings, PROFILES } from "./profiles.ts";
import { buildSummaryBody, cachedTokens, type ReasoningMode, streamSummary, type SummaryOutcome } from "./request.ts";

/**
 * Pi's own summarization requests start with this system prompt; they are not agent turns.
 * pi 1.8.0 builds them in `completeSummarization` with `agent.streamFunction` and no `onPayload`,
 * so they never reach `before_provider_request`; this stays as a guard for a pi that routes them
 * through the hook.
 */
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

/** Said when the request ends at pi's cut point: pi keeps the later messages after the summary. */
export const KEPT_AFTER =
	"The conversation continues after this point, and those later messages are kept word for word after " +
	"this summary. Summarize only the conversation above; do not guess at what comes next.";

/** The instruction appended as the last user message. Same format as pi's own summaries. */
export function summaryInstruction(hasPreviousSummary: boolean, customInstructions?: string, dropRetriedFailures = true, keptAfter = false): string {
	const lead = hasPreviousSummary
		? "The conversation above begins with a summary of earlier, compacted work, followed by newer messages. " +
			"Create an updated structured context checkpoint that another LLM will use to continue the work: keep " +
			"everything still relevant from the earlier summary, add the new progress, decisions and context, and " +
			"move finished items to Done."
		: "Create a structured context checkpoint summary of the conversation above that another LLM will use to " +
			"continue the work.";
	let text =
		"STOP working on the task. Do not call tools and do not continue the conversation: ONLY output the " +
		`summary.\n\n${lead}${keptAfter ? ` ${KEPT_AFTER}` : ""}\n\nUse this EXACT format:\n\n${FORMAT}`;
	if (dropRetriedFailures) text += `\n\n${RETRIED_FAILURES}`;
	if (customInstructions) text += `\n\nAdditional focus: ${customInstructions}`;
	return text;
}

type Key = "enabled" | "reasoning" | "maxTokens" | "minTokens" | "dropRetriedFailures" | "summarizeKept";

interface Settings {
	enabled: boolean;
	reasoning: ReasoningMode;
	maxTokens: number;
	/** Least room the window must leave the summary; below it the hot path falls back to pi. */
	minTokens: number;
	dropRetriedFailures: boolean;
	/** Summarize the messages pi keeps too, instead of stopping at pi's cut point. */
	summarizeKept: boolean;
	/** Where each value comes from: "default", "profile <glob>", "settings" or "settings models[<key>]". */
	sources: Record<Key, string>;
	/** The built-in profile that matched the model, if any. */
	profile?: { match: string; note: string };
}

const DEFAULTS = { enabled: true, reasoning: "inherit" as ReasoningMode, maxTokens: 16384, minTokens: 12288, dropRetriedFailures: true, summarizeKept: false };

/** The valid values of one settings layer, in the settings file's names. Invalid ones are ignored. */
function layer(block: ModelSettings | undefined): Partial<Record<Key, any>> {
	const out: Partial<Record<Key, any>> = {};
	if (!block || typeof block !== "object") return out;
	if (typeof block.enabled === "boolean") out.enabled = block.enabled;
	if (block.reasoning === "inherit" || block.reasoning === "off") out.reasoning = block.reasoning;
	if (Number.isInteger(block.max_tokens) && (block.max_tokens as number) > 0) out.maxTokens = block.max_tokens;
	if (Number.isInteger(block.min_tokens) && (block.min_tokens as number) >= 0) out.minTokens = block.min_tokens;
	if (typeof block.drop_retried_failures === "boolean") out.dropRetriedFailures = block.drop_retried_failures;
	if (typeof block.summarize_kept === "boolean") out.summarizeKept = block.summarize_kept;
	return out;
}

/**
 * The `pi-hot-compact` block of pi's settings.json, resolved for a model: the defaults, then
 * the first built-in profile matching `<provider>/<model id>` (profiles.ts), then the block's
 * own values, then its `models` entry for the model (the exact key, else the first matching
 * glob). Keys: enabled, reasoning ("inherit" or "off"), max_tokens, min_tokens,
 * drop_retried_failures, summarize_kept. Reasoning "off" is faster but loses the cache on some servers (Halogen).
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
		sources: { enabled: "default", reasoning: "default", maxTokens: "default", minTokens: "default", dropRetriedFailures: "default", summarizeKept: "default" },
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

/** Remove every `cache_control` from a captured message list: pi moves its breakpoint each turn. */
function stripCacheControl(value: any): any {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (value && typeof value === "object") {
		const { cache_control: _cache, ...rest } = value;
		for (const [k, v] of Object.entries(rest)) (rest as any)[k] = stripCacheControl(v);
		return rest;
	}
	return value;
}

/** pi Usage from an OpenAI-style usage block, priced the way pi-ai's `calculateCost` prices it. */
export function toUsage(outcome: any, cached: number, model: any): any {
	const prompt = outcome.usage?.prompt_tokens ?? 0;
	const output = outcome.usage?.completion_tokens ?? 0;
	const cacheWrite = outcome.usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
	const input = Math.max(0, prompt - cached - cacheWrite);
	const cost = costFor(model, { input, output, cacheRead: cached, cacheWrite });
	return { input, output, cacheRead: cached, cacheWrite, totalTokens: prompt + output, cost };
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
export function splitOutput(
	outcome: SummaryOutcome,
	api: "openai-completions" | "anthropic-messages" = "openai-completions",
): {
	summaryTokens?: number;
	reasoningTokens?: number;
	reasoningChars: number;
	/** How the reasoning is measured, for `state.last` and the status line. */
	reasoningLabel: string;
} {
	// The two APIs name the same pair apart: `completion_tokens` with
	// `completion_tokens_details.reasoning_tokens`, and `output_tokens` with
	// `output_tokens_details.thinking_tokens`.
	const anthropic = api === "anthropic-messages";
	const total = anthropic ? outcome.usage?.output_tokens : outcome.usage?.completion_tokens;
	const completion = typeof total === "number" ? total : undefined;
	const reported = anthropic ? outcome.usage?.output_tokens_details?.thinking_tokens : outcome.usage?.completion_tokens_details?.reasoning_tokens;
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

/**
 * Untrusted text for the terminal: ANSI/OSC/APC sequences first, then control characters.
 * `multiline` keeps line breaks, since a notification may be a whole status report.
 */
function terminalSafe(text: unknown, multiline = false): string {
	const clean = stripTerminalSequences(String(text ?? ""));
	return multiline ? clean.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ") : replaceControlCharacters(clean);
}

function notify(ctx: any, message: string, level: "info" | "warning" | "error" = "info"): void {
	const safe = terminalSafe(message, true);
	try {
		if (ctx?.hasUI && typeof ctx.ui?.notify === "function") {
			ctx.ui.notify(safe, level);
			return;
		}
	} catch {
		// A stale ctx: fall through to stderr.
	}
	// Headless (pi -p): stdout is pi's, stderr is free.
	console.error(`[hot-compact] ${safe}`);
}

/** Module state: one session per process. Exported for tests. */
export const state = {
	payload: undefined as any,
	/** The provider the payload went to: a model id alone does not say which server. */
	provider: undefined as string | undefined,
	/** The API the payload was sent to, which picks the encoder and the reader. */
	api: undefined as string | undefined,
	/** The session the payload belongs to; another session in this process (a subagent) is not ours. */
	sessionId: undefined as string | undefined,
	/** The headers of the request `payload` was sent with. */
	headers: {} as Record<string, string | null>,
	/** The headers of the latest request, until its payload shows whether it was an agent turn. */
	pendingHeaders: {} as Record<string, string | null>,
	/** Messages that ended after `payload` was sent: what the hot request must append. */
	since: [] as any[],
	/** The serialized `payload.messages`, kept so the re-send check serializes once per request. */
	payloadJson: undefined as string | undefined,
	checks: { ok: 0, mismatched: 0, unencodable: 0, firstMismatch: undefined as string | undefined },
	last: undefined as string | undefined,
};

/** Drop the captured request: it no longer describes the context pi will compact. */
function forgetRequest(): void {
	state.payload = undefined;
	state.provider = undefined;
	state.api = undefined;
	state.sessionId = undefined;
	state.headers = {};
	state.pendingHeaders = {};
	state.since = [];
	state.payloadJson = undefined;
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
	if (text.startsWith(PI_SUMMARIZER_SYSTEM)) return false;
	// Anthropic carries the prompt in the top-level `system` field, so a pi summarization
	// request on that API shows up there and not in messages[0].
	const system = payload.system;
	const systemText =
		typeof system === "string" ? system : Array.isArray(system) ? system.map((block: any) => block?.text ?? "").join("") : "";
	return !systemText.startsWith(PI_SUMMARIZER_SYSTEM);
}

/** The encoder for this extension's own messages, on the path the captured payload is on. */
function encodeSince(ctx: any, api: string | undefined): any[] {
	const messages = convertToLlm(state.since);
	return api === "anthropic-messages"
		? encodeAnthropicMessages(messages, {
				images: imagesSent(ctx),
				allowEmptySignature: compatFlag(ctx?.model, "allowEmptySignature"),
				provider: ctx?.model?.provider,
				api: ctx?.model?.api,
				model: ctx?.model?.id,
			})
		: encodeMessages(messages, encoderOptions(ctx));
}

/**
 * Where to end the replayed request so the summary covers only what pi discards: the number of
 * captured messages before pi's cut point, or why the whole conversation is summarized instead.
 *
 * The captured request is the system prompt, the previous summary when there is one, the
 * messages pi will summarize (`messagesToSummarize`, then `turnPrefixMessages` on a split
 * turn), and the messages it keeps. That span is encoded the way pi-ai encodes it and must equal
 * the captured messages at that position exactly; anything else keeps the whole conversation,
 * so a request is never cut where it cannot be shown to match. pi never cuts in front of a tool
 * result, so the span cannot end on a tool call whose answer was kept.
 *
 * A prefix-matching server (llama.cpp, DeepSeek, OpenAI) still reuses the cut request, which
 * is a prefix of the one it cached. Anthropic's cache is read at breakpoints, and the cut would
 * drop pi's, so that API keeps the whole conversation.
 */
function cutPoint(ctx: any, payload: any, prep: any, api: string, settings: Settings): { at: number } | { why: string } {
	if (api !== "openai-completions") return { why: `${api} reads its cache at pi's breakpoint, which a cut would drop` };
	if (settings.summarizeKept) return { why: "summarize_kept is on" };
	const span = [...(prep.messagesToSummarize ?? []), ...(prep.turnPrefixMessages ?? [])];
	if (span.length === 0) return { why: "pi named no messages to summarize" };
	let encoded: any[];
	try {
		encoded = encodeMessages(convertToLlm(span), encoderOptions(ctx));
	} catch (error) {
		if (error instanceof Unencodable) return { why: `the messages to summarize cannot be encoded (${error.message})` };
		throw error;
	}
	const messages = payload.messages;
	const start = (messages[0]?.role === "system" || messages[0]?.role === "developer" ? 1 : 0) + (prep.previousSummary ? 1 : 0);
	const at = start + encoded.length;
	if (encoded.length === 0 || at >= messages.length) return { why: "the kept messages do not start inside the captured request" };
	if (JSON.stringify(messages.slice(start, at)) !== JSON.stringify(encoded)) return { why: "the captured request does not match pi's messages to summarize" };
	return { at };
}

/**
 * Check this extension's encoding of the messages since the previous payload against
 * what pi actually sent next. A mismatch only costs cache reuse; it is counted and
 * reported once so encoder drift does not go unnoticed.
 */
function checkEncoding(ctx: any, previous: any, next: any): void {
	const anthropic = state.api === "anthropic-messages";
	// Mid-conversation effort markers and native tool changes are inserted into the transcript
	// at positions this extension cannot know from the capture; the hot path falls back on those
	// flags, so there is nothing to compare.
	if (anthropic && (compatFlag(ctx?.model, "supportsMidConvoEffort") || compatFlag(ctx?.model, "supportsMidConvoToolChanges"))) return;
	let encoded: any[];
	try {
		encoded = encodeSince(ctx, state.api);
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
		JSON.stringify(stripCacheControl(previous.messages[at - 1])) === JSON.stringify(stripCacheControl(next.messages[at - 1]));
	if (!samePrefix) return; // pi rewrote earlier context (context edits); nothing to compare
	const actual = anthropic ? stripCacheControl(next.messages.slice(at, at + encoded.length)) : next.messages.slice(at, at + encoded.length);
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

/** Records a custom entry in the session (a fallback, a hot result); set when pi loads the extension. */
let appendEntry: ((customType: string, data: any) => void) | undefined;

/**
 * Skip the hot path: pi's own compaction runs instead.
 *
 * The reason is persisted for `sessionStats`, and the entry is rendered too so a fallback is
 * visible in the transcript instead of only in the transient notify, which is easy to miss and gone
 * on resume. A fallback is worth seeing: the conversation gets re-sent as text and the server
 * prefills all of it again, which is the cost this extension exists to avoid.
 */
function fallBack(ctx: any, why: string): undefined {
	const reason = terminalSafe(why);
	state.last = `fell back to pi's compaction: ${reason}`;
	notify(ctx, `${reason}; using pi's compaction`);
	try {
		appendEntry?.(FALLBACK_ENTRY, {
			reason,
			rows: [
				"unless another extension compacts, pi re-sends the conversation as text and the server prefills it again",
				`model ${ctx?.model?.provider ?? "?"}/${ctx?.model?.id ?? "?"}`,
			],
		});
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
		response = await fetchImpl(`${base}/models`, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error" });
	} catch (error) {
		// A list that takes over 5 s would cost that much on every compaction; a refused
		// connection is quick, and the server may be back next time.
		if (timeout.aborted && !signal?.aborted) return answer(false, "the model list took over 5 s");
		return { value: false, reason: `the model list failed (${error instanceof Error ? error.message : String(error)})` };
	}
	try {
		if (!response.ok) {
			const result = { value: false, reason: `the model list answered HTTP ${response.status}` };
			// A missing endpoint is stable; an auth, rate-limit or server error may clear up, so ask
			// again on the next compaction instead of remembering it for the session.
			return response.status === 404 ? answer(result.value, result.reason) : result;
		}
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
 * Captured headers that carry a credential. The fresh auth resolution is the only source for
 * these: a captured copy may be expired, and replaying it would forward a secret the summary
 * request does not need.
 */
const CAPTURED_CREDENTIALS = new Set(["authorization", "proxy-authorization", "cookie", "cookie2", "x-api-key", "api-key", "x-goog-api-key"]);

/**
 * A captured header whose name says it carries a credential (`cf-aig-authorization`,
 * `x-amz-security-token`, `private-token`, ...): the denylist cannot name every provider's, so the
 * name is judged too. Only the capture is filtered; the fresh auth headers are not.
 */
const CREDENTIAL_NAME = /(^|[-_])(authorization|auth|token|secret|password|credential|api-key|apikey|access-key|private-key)([-_]|$)/i;

/**
 * The summary request's headers: the model's key as a default, as the OpenAI client pi uses
 * sets it, then the captured request's routing and attribution headers without any credential
 * ({@link CAPTURED_CREDENTIALS}), then the model's freshly resolved ones, which win (a provider
 * may authenticate with its own `Authorization` header). Names are lower-cased so a captured
 * `Content-Length` cannot survive as a duplicate.
 *
 * `keyHeader` and `keyFormat` carry the API's dialect: OpenAI-compatible servers take the key
 * as `Authorization: Bearer`, Anthropic takes it as a bare `x-api-key`.
 */
export function summaryHeaders(
	captured: Record<string, string | null>,
	auth: any,
	keyHeader = "authorization",
	keyFormat: (key: string) => string = (key) => `Bearer ${key}`,
): Record<string, string> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (auth.apiKey) headers[keyHeader] = keyFormat(auth.apiKey);
	for (const [source, fresh] of [[captured, false], [auth.headers ?? {}, true]] as const) {
		for (const [k, v] of Object.entries(source)) {
			const name = k.toLowerCase();
			// Possibly expired, and never needed: only the freshly resolved credentials count.
			if (!fresh && (CAPTURED_CREDENTIALS.has(name) || CREDENTIAL_NAME.test(name))) continue;
			if (v === null || v === undefined) delete headers[name];
			else headers[name] = String(v);
		}
	}
	for (const name of PER_MESSAGE_HEADERS) delete headers[name];
	return headers;
}

/**
 * The Anthropic headers: the key as a bare `x-api-key`, the two fields the Anthropic SDK puts
 * on every request, and whatever version and betas pi captured, which win because they are the
 * ones the cached prefix was written under.
 */
export function anthropicSummaryHeaders(captured: Record<string, string | null>, auth: any): Record<string, string> {
	const headers = summaryHeaders(captured, auth, "x-api-key", (key) => key);
	if (!("accept" in headers)) headers.accept = "application/json";
	if (!("anthropic-version" in headers)) headers["anthropic-version"] = "2023-06-01";
	headers["anthropic-dangerous-direct-browser-access"] = "true";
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
	"supportsOpenAIGrammarTools",
];

/**
 * The Anthropic equivalents. Each of these makes pi put something in the transcript that this
 * extension cannot place back where pi puts it: `supportsMidConvoEffort` inserts a
 * `{role: "system", output_config: {effort}}` marker before every assistant turn and one for
 * the live level at the end; the other two carry native `tool_addition` / `tool_removal`
 * blocks. `allowEmptySignature` is not here because `encodeAnthropicMessages` reproduces it.
 */
const ANTHROPIC_UNSUPPORTED_COMPAT = [
	"supportsMidConvoEffort",
	"supportsMidConvoSystemMessages",
	"supportsMidConvoToolChanges",
];

/**
 * A compat flag as pi-ai resolves it: the model's own value, else what pi-ai's detectCompat
 * derives from the provider and URL. Of these flags it derives only one, for DeepSeek.
 */
function compatFlag(model: any, flag: string): boolean {
	const own = model?.compat?.[flag];
	// pi-ai resolves these with `??`: an explicit null is unset, not false.
	if (own !== undefined && own !== null) return Boolean(own);
	const deepSeek = model?.provider === "deepseek" || String(model?.baseUrl ?? "").toLowerCase().includes("deepseek.com");
	return flag === "requiresReasoningContentOnAssistantMessages" && deepSeek;
}

/**
 * The model fields `encodeMessages` has to be given to match what pi sends for this model:
 * the images rule, `model.reasoning`, `model.provider` (the opencode-go rename), `model.api` and
 * `model.id` (pi-ai's same-model check on thinking blocks) and the DeepSeek
 * `reasoning_content` flag, detected the way pi-ai detects it.
 */
function encoderOptions(ctx: any): EncodeOptions {
	return {
		images: imagesSent(ctx),
		reasoning: Boolean(ctx?.model?.reasoning),
		provider: ctx?.model?.provider,
		api: ctx?.model?.api,
		model: ctx?.model?.id,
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

/** Why an OpenAI-completions stream is not a usable summary, or undefined when it is. */
function openaiStopProblem(outcome: SummaryOutcome, maxTokens: number): string | undefined {
	if (outcome.toolCalls) return "the summary called a tool";
	if (outcome.finishReason === "length") return `the summary hit the max_tokens cap (${fmt(maxTokens)})`;
	// pi-ai rejects a stream without a finish reason; a cut-off summary must not replace the history.
	if (!outcome.finishReason) return "the summary stream ended without a finish_reason";
	// pi-ai's mapStopReason takes "stop" and "end" as a normal stop.
	if (outcome.finishReason !== "stop" && outcome.finishReason !== "end") return `the summary stopped with finish_reason ${outcome.finishReason}`;
	if (outcome.text.trim().length === 0) return "the summary came back empty";
	return undefined;
}

/**
 * Everything the two supported APIs differ on, in one table, so the flow above is written once.
 * `promptTokens` is the whole prompt as the server priced it: `prompt_tokens` on the OpenAI
 * side, and the three input fields summed here, since Anthropic reports the uncached part,
 * the part read from the cache and the part written to it separately.
 */
interface HotPath {
	headers(captured: Record<string, string | null>, auth: any): Record<string, string>;
	url(base: string): string;
	body(payload: any, appended: any[], instruction: string, opts: { maxTokens: number; reasoning: ReasoningMode; llamaCpp: boolean }): any;
	stream(url: string, headers: Record<string, string>, body: any, signal: AbortSignal | undefined, fetchImpl: typeof fetch, idleMs: number): Promise<SummaryOutcome>;
	stopProblem(outcome: SummaryOutcome, maxTokens: number): string | undefined;
	cached(outcome: SummaryOutcome): number;
	promptTokens(outcome: SummaryOutcome): number;
	completionTokens(outcome: SummaryOutcome): number | undefined;
	/** Tokens written to the prompt cache this request. Only Anthropic reports it; 0 elsewhere. */
	createdTokens(outcome: SummaryOutcome): number;
	usage(outcome: SummaryOutcome, cached: number, model: any): any;
}

const openaiPath: HotPath = {
	headers: (captured, auth) => summaryHeaders(captured, auth),
	url: (base) => `${base}/chat/completions`,
	body: (payload, appended, instruction, opts) => buildSummaryBody(payload, appended, instruction, opts),
	stream: (url, headers, body, signal, fetchImpl, idleMs) => streamSummary(url, headers, body, signal, fetchImpl, idleMs),
	stopProblem: openaiStopProblem,
	cached: (outcome) => cachedTokens(outcome),
	promptTokens: (outcome) => outcome.usage?.prompt_tokens ?? 0,
	completionTokens: (outcome) => outcome.usage?.completion_tokens,
	createdTokens: () => 0,
	usage: (outcome, cached, model) => toUsage(outcome, cached, model),
};

const anthropicPath: HotPath = {
	headers: (captured, auth) => anthropicSummaryHeaders(captured, auth),
	url: (base) => anthropicMessagesUrl(base),
	body: (payload, appended, instruction, opts) => buildAnthropicSummaryBody(payload, appended, instruction, { maxTokens: opts.maxTokens }),
	stream: (url, headers, body, signal, fetchImpl, idleMs) => streamAnthropicSummary(url, headers, body, signal, fetchImpl, idleMs),
	stopProblem: anthropicStopProblem,
	cached: (outcome) => anthropicCachedTokens(outcome),
	promptTokens: (outcome) =>
		(outcome.usage?.input_tokens ?? 0) + (outcome.usage?.cache_read_input_tokens ?? 0) + (outcome.usage?.cache_creation_input_tokens ?? 0),
	completionTokens: (outcome) => outcome.usage?.output_tokens,
	createdTokens: (outcome) => outcome.usage?.cache_creation_input_tokens ?? 0,
	usage: (outcome, _cached, model) => toAnthropicUsage(outcome, model),
};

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
	const api = model?.api;
	if (api !== "openai-completions" && api !== "anthropic-messages") {
		return fallBack(ctx, `API ${api} is not openai-completions or anthropic-messages`);
	}
	if (api === "anthropic-messages" && settings.reasoning === "off") {
		// Switching thinking off here would rewrite the captured `thinking` block, and the cache is
		// keyed on the whole rendered prompt, so the reuse this path exists for would be gone.
		return fallBack(ctx, 'reasoning "off" is not implemented for anthropic-messages');
	}
	const sessionId = sessionOf(ctx);
	if (state.sessionId !== sessionId) {
		return fallBack(
			ctx,
			state.sessionId === undefined || sessionId === undefined
				? `the session identity is unknown (${state.sessionId ?? "?"} → ${sessionId ?? "?"})`
				: "the captured request is another session's",
		);
	}
	const compat = (api === "anthropic-messages" ? ANTHROPIC_UNSUPPORTED_COMPAT : UNSUPPORTED_COMPAT).filter((flag) => compatFlag(model, flag));
	if (compat.length > 0) return fallBack(ctx, `compat ${compat.join(", ")} is not reproduced`);
	if (payload.model !== model.id || state.provider !== model.provider || state.api !== model.api) {
		const wire = state.api !== model.api ? `, ${state.api ?? "?"} → ${model.api}` : "";
		return fallBack(ctx, `model changed (${state.provider ?? "?"}/${payload.model} → ${model.provider}/${model.id}${wire})`);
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

	// Up to pi's cut point when that can be verified: the messages since the capture are then all
	// kept, so none are appended.
	const cut = cutPoint(ctx, payload, prep, api, settings);
	const sent = "at" in cut ? { ...payload, messages: payload.messages.slice(0, cut.at) } : payload;
	let appended: any[] = [];
	if (!("at" in cut)) {
		try {
			appended = encodeSince(ctx, api);
		} catch (error) {
			if (error instanceof Unencodable) return fallBack(ctx, `cannot encode ${error.message}`);
			throw error;
		}
	}
	const instruction = summaryInstruction(Boolean(prep.previousSummary), event.customInstructions, settings.dropRetriedFailures, "at" in cut);

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth?.ok) return fallBack(ctx, "no credentials for the model");
	// Claude Code's OAuth token is paired with the tool-name rewrite pi-ai applies to it
	// (`toClaudeCodeName`); a raw replay under that key would carry the wrong tool names.
	if (typeof auth.apiKey === "string" && auth.apiKey.includes("sk-ant-oat")) {
		return fallBack(ctx, "an OAuth key renames the tool names on replay");
	}
	const path = api === "anthropic-messages" ? anthropicPath : openaiPath;
	const base = (auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "");
	const headers = path.headers(state.headers, auth);
	// pi-ai's betas are an SDK parameter; the raw replay has to send them as the header instead.
	if (api === "anthropic-messages") {
		const beta = anthropicBetaHeader(sent, state.headers);
		if (beta) headers["anthropic-beta"] = beta;
	}
	// Only reasoning "off" needs to know the server (see reasoningOff in request.ts).
	const server = settings.reasoning === "off" ? await probeLlamaCpp(base, model.id, headers, fetchImpl, event.signal) : undefined;
	const body = path.body(sent, appended, instruction, { maxTokens, reasoning: settings.reasoning, llamaCpp: server?.value ?? false });

	let outcome;
	try {
		outcome = await path.stream(path.url(base), headers, body, event.signal, fetchImpl, idleTimeoutMs(ctx.cwd ?? process.cwd()));
	} catch (error) {
		if (event.signal?.aborted) return undefined; // pi reports the abort itself
		return fallBack(ctx, `summary request failed (${error instanceof Error ? error.message : String(error)})`);
	}
	const problem = path.stopProblem(outcome, maxTokens);
	if (problem) return fallBack(ctx, problem);
	// The summary is model output: it goes to the transcript, so terminal sequences are stripped
	// here too, before it is stored.
	const text = terminalSafe(outcome.text.trim(), true);
	if (text.trim().length === 0) return fallBack(ctx, "the summary came back empty");

	const files = collectFiles(prep, event.branchEntries);
	const cached = path.cached(outcome);
	const prompt = path.promptTokens(outcome);
	const pct = prompt > 0 ? Math.round((cached / prompt) * 100) : 0;
	const split = splitOutput(outcome, api);
	const summary = split.summaryTokens !== undefined ? `${split.summaryTokens}-token summary` : `${path.completionTokens(outcome) ?? 0}-token output`;
	// Anthropic charges a cache write above the input rate, so a miss is worth seeing: on this API
	// the created tokens are part of the prompt total and would otherwise only show up there.
	const wrote = path.createdTokens(outcome);
	state.last =
		`${prep.tokensBefore} tokens → ${summary} + ${split.reasoningLabel}; ` +
		`reused ${cached} of ${prompt} prompt tokens (${pct}%)${wrote > 0 ? `, wrote ${wrote} to the cache` : ""} in ${(outcome.ms / 1000).toFixed(1)} s`;
	notify(ctx, state.last);
	return {
		compaction: {
			summary: terminalSafe(text + formatFileOperations(files.readFiles, files.modifiedFiles), true),
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: prep.tokensBefore,
			usage: path.usage(outcome, cached, model),
			details: {
				...files,
				hotCompact: {
					model: model.id,
					promptTokens: prompt,
					cachedTokens: cached,
					completionTokens: path.completionTokens(outcome),
					...(api === "anthropic-messages" ? { cacheCreationTokens: outcome.usage?.cache_creation_input_tokens ?? 0 } : {}),
					summaryTokens: split.summaryTokens,
					reasoningTokens: split.reasoningTokens,
					reasoningChars: split.reasoningChars,
					maxTokens,
					ms: outcome.ms,
					reasoning: settings.reasoning,
					...(server ? { llamaCpp: server.value, llamaCppReason: server.reason } : {}),
					dropRetriedFailures: settings.dropRetriedFailures,
					// How much of the conversation the summary covers.
					...("at" in cut
						? { cutAt: cut.at, capturedMessages: payload.messages.length }
						: { whole: cut.why }),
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
				`summarize_kept ${s.summarizeKept}${from(s, "summarizeKept")}`,
			].join(", "),
		...(s.profile ? [`profile ${s.profile.match}: ${s.profile.note}`] : []),
		...describeCap(s, ctx.model, ctx.getContextUsage?.()),
		`captured request: ${state.payload ? `${state.payload.model} on ${state.api}, ${state.payload.messages.length} messages, ${state.since.length} since` : "none"}`,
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
	// A hot compaction also gets its companion line here rather than when the hook returns: by
	// now pi has saved the entry, so a later extension's result or an abort cannot leave a line
	// describing a compaction that never landed.
	pi.on("session_compact", (event: any) => {
		forgetRequest();
		const entry = event?.compactionEntry;
		if (!event?.fromExtension || !entry?.details?.hotCompact) return;
		try {
			appendEntry?.(RESULT_ENTRY, resultEntry(entry));
		} catch {
			// Display only.
		}
	});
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
		// pi's cache warmer re-sends the last request with a one-token cap, through the same
		// payload hook. A re-send is not a new turn: taking it would drop the messages that ended
		// since the real request, and a summary would leave out the last reply. A real turn
		// always adds messages, and a compaction or a tree move has already dropped the capture.
		// Serialized once and kept, so each request is serialized once rather than twice.
		const messagesJson = JSON.stringify(payload.messages);
		if (state.payload && state.payload.messages.length === payload.messages.length && state.payloadJson === messagesJson) return undefined;
		if (state.payload) {
			try {
				checkEncoding(ctx, state.payload, payload);
			} catch {
				// The check is advisory; never let it disturb a request.
			}
		}
		state.payload = payload;
		state.payloadJson = messagesJson;
		state.provider = ctx?.model?.provider;
		state.api = ctx?.model?.api;
		state.sessionId = sessionOf(ctx);
		state.headers = headers;
		state.since = [];
		return undefined;
	});

	pi.on("message_end", (event: any, ctx: any) => {
		if (!event?.message) return;
		const id = sessionOf(ctx);
		if (state.sessionId !== id) return; // another session's turn, or the current one cannot be named
		state.since.push(event.message);
	});

	pi.on("session_before_compact", (event: any, ctx: any) => hotCompact(event, ctx, readSettings(ctx.model)));

	// Companion transcript entries. Pi's `[compaction]` line is rendered by a hardcoded core
	// component that sees only `tokensBefore`, and `getEntryRenderer` is consulted only for
	// `type: "custom"`, so these are separate entries rather than a replacement. A result entry
	// carries a `line`; a fallback entry has only its `reason` (and older ones no `rows` either).
	const companionRenderer = (isFallback: boolean) => (entry: any, opts: any, theme: any) => {
		const d = entry?.data ?? {};
		const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
		const label = isFallback
			? theme.fg("customMessageLabel", "\x1b[1m[hot-compact fell back]\x1b[22m")
			: theme.fg("customMessageLabel", "\x1b[1m[hot-compact]\x1b[22m");
		box.addChild(new Text(`${label} ${theme.fg(isFallback ? "warning" : "customMessageText", terminalSafe(d.line ?? d.reason ?? ""))}`, 0, 0));
		if (opts?.expanded) {
			for (const row of Array.isArray(d.rows) ? d.rows : []) {
				box.addChild(new Text(theme.fg("dim", `  ${terminalSafe(row)}`), 0, 0));
			}
		}
		return box;
	};
	pi.registerEntryRenderer?.(RESULT_ENTRY, companionRenderer(false));
	pi.registerEntryRenderer?.(FALLBACK_ENTRY, companionRenderer(true));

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
