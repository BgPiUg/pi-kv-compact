/**
 * Encode pi messages the way pi-ai's openai-completions provider does
 * (`convertMessages` in @earendil-works/pi-ai/api/openai-completions), for the
 * default compat: no `requiresAssistantAfterToolResult`, `requiresThinkingAsText`
 * or `requiresToolResultName`. `requiresReasoningContentOnAssistantMessages`
 * (DeepSeek) and the `opencode-go` signature rename are reproduced; see
 * {@link EncodeOptions}.
 *
 * Only the messages that follow the captured request are encoded here, so a
 * mismatch in the text costs prompt-cache reuse only. Structure is another matter:
 * pi-ai's transformMessages also drops failed turns and answers unanswered tool calls,
 * and a request without those fixes can be rejected, so both are reproduced here. The
 * extension checks its encoding against the next payload pi sends and reports any drift.
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text"];

/**
 * A signature pi-ai may send as reasoning_details: JSON for a non-empty array of objects. pi-ai
 * checks each detail's fields too; this is broader, so a near miss falls back, never diverges.
 */
function isStructuredSignature(signature: unknown): boolean {
	if (typeof signature !== "string" || REASONING_FIELDS.includes(signature)) return false;
	try {
		const parsed = JSON.parse(signature);
		return Array.isArray(parsed) && parsed.length > 0 && parsed.every((d) => typeof d === "object" && d !== null);
	} catch {
		return false;
	}
}

/** pi-ai's sanitizeSurrogates: drop unpaired surrogates. */
export function sanitize(text: string): string {
	return text.replace(LONE_SURROGATE, "");
}

/** Thrown for a message this encoder does not reproduce; the caller falls back. */
export class Unencodable extends Error {}

/** What pi-ai answers for a tool call that got no result (transformMessages). */
const NO_RESULT = "No result provided";

function encodeUser(msg: any, images: boolean): any | undefined {
	if (typeof msg.content === "string") return { role: "user", content: sanitize(msg.content) };
	const content = msg.content
		.filter((item: any) => item.type !== "text" || item.text.length > 0)
		.map((item: any) => {
			if (item.type === "text") return { type: "text", text: sanitize(item.text) };
			if (item.type === "image") {
				// pi swaps it for a placeholder (no image input, or images blocked); fall back.
				if (!images) throw new Unencodable("an image for a model that does not take images");
				return { type: "image_url", image_url: { url: `data:${item.mimeType};base64,${item.data}` } };
			}
			throw new Unencodable(`user content part ${item.type}`);
		});
	return content.length > 0 ? { role: "user", content } : undefined;
}

/**
 * What the assistant encoding needs from the model, as pi-ai reads it from `model`:
 * - `reasoning` and `requiresReasoningContentOnAssistantMessages` together add
 *   `reasoning_content: ""` to an assistant message that has none (pi-ai:1049-1052). Every
 *   assistant message in the opencode DeepSeek samples carries the field — empty on a tool-call
 *   turn, the thinking text on an answer — and it is written last, after `tool_calls` and
 *   `reasoning_details`, so the key order and with it the bytes of the cached prefix depend on it.
 * - `provider` renames a first thinking block's `"reasoning"` signature to
 *   `reasoning_content` on `opencode-go` (pi-ai:1006-1008), which is how that proxy
 *   hands thinking back and expects to receive it.
 */
export interface EncodeOptions {
	/** Whether pi sends images to this model. */
	images?: boolean;
	/** `model.reasoning`. */
	reasoning?: boolean;
	/** `model.provider`. */
	provider?: string;
	/** `model.api`, for pi-ai's same-model check on thinking blocks. */
	api?: string;
	/** `model.id`, for pi-ai's same-model check on thinking blocks. */
	model?: string;
	/** `compat.requiresReasoningContentOnAssistantMessages`. */
	requiresReasoningContentOnAssistantMessages?: boolean;
}

/**
 * pi-ai's `isSameModel` in `transformMessages`: a thinking block is kept only when the
 * assistant message came from the model being asked, since a signature is valid only for the
 * model that produced it. A field left out of `opts` is not compared, so a caller that knows
 * only part of the identity keeps the old behavior.
 */
export function isSameModel(msg: any, opts: { provider?: string; api?: string; model?: string }): boolean {
	return (
		(opts.provider === undefined || msg.provider === opts.provider) &&
		(opts.api === undefined || msg.api === opts.api) &&
		(opts.model === undefined || msg.model === opts.model)
	);
}

function encodeAssistant(msg: any, opts: EncodeOptions): any | undefined {
	const out: any = { role: "assistant", content: null };
	const text = msg.content
		.filter((b: any) => b.type === "text" && b.text.trim().length > 0)
		.map((b: any) => sanitize(b.text))
		.join("");
	// pi-ai's transformMessages drops thinking from another model before convertMessages sees it.
	const allThinking = isSameModel(msg, opts) ? msg.content.filter((b: any) => b.type === "thinking") : [];
	const thinking = allThinking.filter((b: any) => b.thinking.trim().length > 0);
	const calls = msg.content.filter((b: any) => b.type === "toolCall");
	if (calls.some((c: any) => c.thoughtSignature)) throw new Unencodable("tool call with thoughtSignature");
	// pi-ai sends a structured signature as reasoning_details even when its thinking text is empty.
	if (allThinking.some((b: any) => isStructuredSignature(b.thinkingSignature))) {
		throw new Unencodable("structured reasoning signature");
	}
	if (text.length > 0) out.content = text;
	if (thinking.length > 0) {
		// The first block's signature names the field; pi-ai ignores any other signature.
		let signature = thinking[0].thinkingSignature;
		// opencode-go hands thinking back as `reasoning` and expects `reasoning_content` on the replay.
		if (opts.provider === "opencode-go" && signature === "reasoning") signature = "reasoning_content";
		if (REASONING_FIELDS.includes(signature)) out[signature] = thinking.map((b: any) => b.thinking).join("\n");
	}
	if (calls.length > 0) {
		out.tool_calls = calls.map((c: any) => ({
			id: c.id,
			type: "function",
			function: { name: c.name, arguments: JSON.stringify(c.arguments) },
		}));
	}
	// Last key, as pi-ai writes it: after tool_calls and reasoning_details.
	if (opts.requiresReasoningContentOnAssistantMessages && opts.reasoning && out.reasoning_content === undefined) out.reasoning_content = "";
	const hasContent = typeof out.content === "string" && out.content.length > 0;
	return hasContent || out.tool_calls ? out : undefined;
}

/** pi-ai 1.4.0 replaces a whitespace-only result with the placeholder; 0.99.1 sent the spaces. */
function encodeToolResult(msg: any): any {
	if (msg.content.some((c: any) => c.type === "image")) throw new Unencodable("tool result with an image");
	const text = msg.content
		.filter((b: any) => b.type === "text")
		.map((b: any) => b.text)
		.join("\n");
	return { role: "tool", content: sanitize(text.trim().length > 0 ? text : "(no tool output)"), tool_call_id: msg.toolCallId };
}

/**
 * Encode user, assistant and tool-result messages; throws Unencodable for
 * anything else (custom message types, images in tool results, structured
 * reasoning, user images when `images` is false), so the caller can fall back
 * to pi's own compaction. As pi-ai's transformMessages does, a missing content is
 * empty, a failed or aborted assistant turn is left out, and a tool call that got
 * no result before the next assistant or user message (or the end) is answered
 * with an error result. `opts` carries the model fields pi-ai reads while
 * encoding assistant messages; see {@link EncodeOptions}.
 */
export function encodeMessages(messages: any[], opts: EncodeOptions = {}): any[] {
	const images = opts.images ?? true;
	const out: any[] = [];
	let pending: any[] = [];
	const answered = new Set<string>();
	const closePending = () => {
		for (const call of pending) {
			if (!answered.has(call.id)) out.push({ role: "tool", content: NO_RESULT, tool_call_id: call.id });
		}
		pending = [];
		answered.clear();
	};
	for (const original of messages) {
		const msg = original?.content == null ? { ...original, content: [] } : original;
		let encoded: any;
		if (msg.role === "user") {
			closePending();
			encoded = encodeUser(msg, images);
		} else if (msg.role === "assistant") {
			closePending();
			if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
			const calls = msg.content.filter((b: any) => b.type === "toolCall");
			if (calls.length > 0) pending = calls;
			encoded = encodeAssistant(msg, opts);
		} else if (msg.role === "toolResult") {
			answered.add(msg.toolCallId);
			encoded = encodeToolResult(msg);
		} else throw new Unencodable(`message role ${msg.role}`);
		if (encoded) out.push(encoded);
	}
	closePending();
	return out;
}
