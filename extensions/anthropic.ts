/**
 * The `anthropic-messages` path: the encoder, the summary request, and the stream reader.
 *
 * The encoder mirrors pi-ai's `convertMessages` for this API
 * (`@earendil-works/pi-ai/api/anthropic-messages`) together with the turn fixes
 * `transformMessages` applies before it, and the tests compare it against that function's own
 * output rather than against hand-written expectations. Where this file cannot reproduce a
 * shape byte for byte it throws `Unencodable` and the caller falls back to pi's compaction;
 * it never sends something different.
 *
 * The request itself is the captured one with `max_tokens` replaced and the new messages plus
 * the summary instruction appended. Nothing else is touched and no `cache_control` is added:
 * the prefix pi already sent is what the server holds, and a byte that differs there costs the
 * reuse. Anthropic caches that prefix for five minutes (one hour with `cacheRetention: "long"`),
 * so a compaction right after a turn reads it and only the appended tokens are new.
 */

import { costFor, fmt } from "./commands.ts";
import { isSameModel, sanitize, Unencodable } from "./encode.ts";
import type { SummaryOutcome } from "./request.ts";
import { streamSse } from "./request.ts";

/** What pi-ai answers for a tool call that got no result (transformMessages). */
const NO_RESULT = "No result provided";

export interface AnthropicEncodeOptions {
	/** Whether pi sends images to this model (`model.input` includes "image"). */
	images?: boolean;
	/** `compat.allowEmptySignature`: keep a thinking block with an empty signature as thinking. */
	allowEmptySignature?: boolean;
	/** `model.provider`, `model.api` and `model.id`, for pi-ai's same-model check on thinking. */
	provider?: string;
	api?: string;
	model?: string;
}

function imageBlock(item: any): any {
	return { type: "image", source: { type: "base64", media_type: item.mimeType, data: item.data } };
}

function encodeUser(msg: any, images: boolean): any | undefined {
	if (typeof msg.content === "string") {
		return msg.content.trim().length > 0 ? { role: "user", content: sanitize(msg.content) } : undefined;
	}
	const blocks = msg.content
		.map((item: any) => {
			if (item.type === "text") return { type: "text", text: sanitize(String(item.text ?? "")) };
			if (item.type === "image") {
				// pi swaps it for a placeholder (no image input, or images blocked); fall back.
				if (!images) throw new Unencodable("an image for a model that does not take images");
				return imageBlock(item);
			}
			throw new Unencodable(`user content part ${item.type}`);
		})
		.filter((block: any) => block.type !== "text" || block.text.trim().length > 0);
	return blocks.length > 0 ? { role: "user", content: blocks } : undefined;
}

/**
 * Assistant blocks keep the order the transcript has them in, as pi-ai writes them: text,
 * thinking (or `redacted_thinking` for the opaque payload) and `tool_use` interleaved. A
 * thinking block with no signature is not replayable as thinking, so pi-ai turns it into plain
 * text unless the model is marked as accepting empty signatures.
 */
function encodeAssistant(msg: any, opts: AnthropicEncodeOptions): any | undefined {
	const blocks: any[] = [];
	const sameModel = isSameModel(msg, opts);
	for (const block of msg.content) {
		if (block.type === "text") {
			if (String(block.text ?? "").trim().length === 0) continue;
			blocks.push({ type: "text", text: sanitize(String(block.text)) });
		} else if (block.type === "thinking") {
			// pi-ai's transformMessages drops thinking from another model before convertMessages.
			if (!sameModel) continue;
			if (block.redacted) {
				blocks.push({ type: "redacted_thinking", data: block.thinkingSignature });
				continue;
			}
			const thinking = String(block.thinking ?? "");
			const signature = block.thinkingSignature;
			const signed = typeof signature === "string" && signature.trim().length > 0;
			if (thinking.trim().length === 0 && !signed) continue;
			if (!signed && !opts.allowEmptySignature) blocks.push({ type: "text", text: sanitize(thinking) });
			else blocks.push({ type: "thinking", thinking: sanitize(thinking), signature: signed ? signature : "" });
		} else if (block.type === "toolCall") {
			blocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.arguments ?? {} });
		} else {
			throw new Unencodable(`assistant content block ${block.type}`);
		}
	}
	return blocks.length > 0 ? { role: "assistant", content: blocks } : undefined;
}

/**
 * One `tool_result` block. Text-only results carry the text as a plain string, as pi-ai's
 * `convertContentBlocks` returns it. A result that carries an image is left to the fallback:
 * pi-ai 1.3.0 and 1.4.0 move the images of an *error* result out of the block and after the
 * whole run of results, and 0.99.1 does not, so the bytes depend on which pi-ai is loaded.
 */
function encodeToolResultBlock(msg: any): any {
	if (msg.content.some((c: any) => c.type === "image")) throw new Unencodable("a tool result with an image");
	const text = msg.content
		.filter((b: any) => b.type === "text")
		.map((b: any) => b.text)
		.join("\n");
	return { type: "tool_result", tool_use_id: msg.toolCallId, content: sanitize(text), is_error: msg.isError };
}

/**
 * Encode pi's messages since the captured request as Anthropic `messages`, the way pi-ai's
 * `convertMessages` does it: empty turns dropped, failed and aborted assistant turns left out,
 * a tool call that got no result answered with an error result at the end of its run, and a
 * run of consecutive tool results gathered into one user message. `cache_control` is not added
 * — pi moves its breakpoint every turn, and the hot request only appends.
 *
 * Throws `Unencodable` for anything not reproduced: a `system` message inside the transcript
 * (Anthropic carries the prompt in the top-level `system` field, so one here means pi rewrote
 * the context), an image where the policy does not allow one, an unknown content block.
 */
export function encodeAnthropicMessages(messages: any[], opts: AnthropicEncodeOptions = {}): any[] {
	const images = opts.images ?? true;
	const out: any[] = [];
	/** The tool results gathered so far, flushed as one user message. */
	let run: any[] = [];
	let pending: any[] = [];
	let answered = new Set<string>();
	const closePending = () => {
		if (pending.length === 0) return;
		for (const call of pending) {
			if (!answered.has(call.id)) run.push({ type: "tool_result", tool_use_id: call.id, content: NO_RESULT, is_error: true });
		}
		pending = [];
		answered = new Set();
	};
	const flushRun = () => {
		if (run.length > 0) out.push({ role: "user", content: run });
		run = [];
	};
	for (const original of messages) {
		const msg = original?.content == null ? { ...original, content: [] } : original;
		if (msg.role === "user") {
			closePending();
			flushRun();
			const encoded = encodeUser(msg, images);
			if (encoded) out.push(encoded);
		} else if (msg.role === "assistant") {
			closePending();
			// A dropped turn leaves the run open: pi-ai drops it before it gathers tool results.
			if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
			flushRun();
			const calls = msg.content.filter((b: any) => b.type === "toolCall");
			if (calls.length > 0) pending = calls;
			const encoded = encodeAssistant(msg, opts);
			if (encoded) out.push(encoded);
		} else if (msg.role === "toolResult") {
			answered.add(msg.toolCallId);
			run.push(encodeToolResultBlock(msg));
		} else if (msg.role === "system") {
			throw new Unencodable("a system message inside the transcript");
		} else {
			throw new Unencodable(`message role ${msg.role}`);
		}
	}
	closePending();
	flushRun();
	return out;
}

/**
 * The summary body: the captured payload with `max_tokens` replaced by the cap, the encoded
 * messages since the capture appended, and the instruction after them.
 *
 * The instruction goes inside the last appended user message when there is one — Anthropic
 * rejects a `tool_result` that does not immediately follow its `tool_use`, and a second user
 * turn after a user turn is at best merged and at worst refused, so the instruction rides along
 * with the turn that is already there rather than starting a new one.
 */
export function buildAnthropicSummaryBody(payload: any, appended: any[], instruction: string, opts: { maxTokens: number }): any {
	// `betas` is an SDK parameter (sent as the anthropic-beta header), not a body field: replaying
	// the captured payload raw would make the API reject it as an extra input.
	const { betas: _betas, ...captured } = payload;
	const messages = [...captured.messages, ...appended];
	const last = messages[messages.length - 1];
	if (last?.role === "user") {
		const content = typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
		content.push({ type: "text", text: instruction });
		messages[messages.length - 1] = { ...last, content };
	} else {
		messages.push({ role: "user", content: instruction });
	}
	return { ...captured, messages, max_tokens: opts.maxTokens, stream: true };
}

/**
 * The `anthropic-beta` header for the summary request: the betas pi-ai passed in the captured
 * payload, which the SDK would have sent as this header, plus any beta already in the captured
 * headers, duplicates dropped.
 */
export function anthropicBetaHeader(payload: any, captured: Record<string, string | null>): string | undefined {
	const header = Object.entries(captured).find(([name]) => name.toLowerCase() === "anthropic-beta")?.[1];
	const betas = [...(header ? String(header).split(",") : []), ...(Array.isArray(payload?.betas) ? payload.betas.map(String) : [])]
		.map((beta) => beta.trim())
		.filter((beta) => beta.length > 0);
	return betas.length > 0 ? [...new Set(betas)].join(",") : undefined;
}

/** The messages endpoint. `?beta=true` is what the Anthropic SDK sends on every request. */
export function anthropicMessagesUrl(base: string): string {
	return `${base.replace(/\/+$/, "")}/v1/messages?beta=true`;
}

/**
 * Fold `usage` into the outcome the way pi-ai does: a field that arrives as null is not a value
 * and does not overwrite the one already read. `message_start` carries the input side and
 * `cache_creation`, `message_delta` the output side and `output_tokens_details`.
 */
function mergeUsage(out: SummaryOutcome, usage: any): void {
	if (!usage || typeof usage !== "object") return;
	const merged = { ...(out.usage ?? {}) };
	for (const [key, value] of Object.entries(usage)) {
		if (value !== null && value !== undefined) (merged as any)[key] = value;
	}
	out.usage = merged;
}

/**
 * One Anthropic SSE event into the outcome; returns true at `message_stop`. `ping` carries
 * nothing. A signature delta completes a thinking block we have already counted by length, and
 * an `input_json_delta` is the model reaching for a tool, which the caller rejects.
 */
export function reduceAnthropicEvent(out: SummaryOutcome, event: any): boolean {
	if (event?.type === "error") throw new Error(`stream error: ${JSON.stringify(event.error ?? event).slice(0, 300)}`);
	if (event?.type === "ping") return false;
	if (event?.type === "message_start") {
		mergeUsage(out, event.message?.usage);
		return false;
	}
	if (event?.type === "content_block_start") {
		if (event.content_block?.type === "tool_use") out.toolCalls = true;
		return false;
	}
	if (event?.type === "content_block_delta") {
		const delta = event.delta ?? {};
		if (delta.type === "text_delta" && typeof delta.text === "string") out.text += delta.text;
		else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") out.reasoningChars += delta.thinking.length;
		else if (delta.type === "input_json_delta") out.toolCalls = true;
		return false;
	}
	if (event?.type === "message_delta") {
		if (event.delta?.stop_reason) out.finishReason = event.delta.stop_reason;
		mergeUsage(out, event.usage);
		return false;
	}
	return event?.type === "message_stop";
}

/** POST the body and read the Anthropic event stream to `message_stop`. */
export async function streamAnthropicSummary(
	url: string,
	headers: Record<string, string>,
	body: any,
	signal?: AbortSignal,
	fetchImpl: typeof fetch = fetch,
	idleMs = 0,
): Promise<SummaryOutcome> {
	const out: SummaryOutcome = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
	out.ms = await streamSse(url, headers, body, signal, fetchImpl, idleMs, (data) => reduceAnthropicEvent(out, JSON.parse(data)));
	return out;
}

/**
 * Why this stream is not a usable summary, in the words the fallback report uses, or undefined
 * when it is. Only `end_turn` is: `max_tokens` cut the summary short, `refusal` is the model
 * declining, `tool_use` is caught above, and a stream that never got a stop_reason is one pi-ai
 * would have rejected too ("Stream ended without finish_reason").
 */
export function anthropicStopProblem(outcome: SummaryOutcome, maxTokens: number): string | undefined {
	if (outcome.toolCalls) return "the summary called a tool";
	if (outcome.finishReason === "max_tokens") return `the summary hit the max_tokens cap (${fmt(maxTokens)})`;
	if (!outcome.finishReason) return "the summary stream ended without a stop_reason";
	if (outcome.finishReason !== "end_turn") return `the summary stopped with stop_reason ${outcome.finishReason}`;
	if (outcome.text.trim().length === 0) return "the summary came back empty";
	return undefined;
}

/** Tokens the server reused, as this API reports them. */
export function anthropicCachedTokens(outcome: SummaryOutcome): number {
	return outcome.usage?.cache_read_input_tokens ?? 0;
}

/**
 * pi Usage from an Anthropic usage block, priced the way pi-ai's `calculateCost` does: the
 * model's long-context tiers, the cache-write rate for 5-minute writes, and twice the input rate
 * for 1-hour ones.
 */
export function toAnthropicUsage(outcome: SummaryOutcome, model: any): any {
	const usage = outcome.usage ?? {};
	const input = usage.input_tokens ?? 0;
	const output = usage.output_tokens ?? 0;
	const cacheRead = usage.cache_read_input_tokens ?? 0;
	const cacheWrite = usage.cache_creation_input_tokens ?? 0;
	const longWrite = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
	const cost = costFor(model, { input, output, cacheRead, cacheWrite, cacheWrite1h: longWrite });
	return { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost };
}
