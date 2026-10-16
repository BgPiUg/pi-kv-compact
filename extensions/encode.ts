/**
 * Encode pi messages the way pi-ai's openai-completions provider does
 * (`convertMessages` in @earendil-works/pi-ai/api/openai-completions), for the
 * default compat: no `requiresAssistantAfterToolResult`, `requiresThinkingAsText`,
 * `requiresToolResultName` or `requiresReasoningContentOnAssistantMessages`.
 *
 * Only the messages that follow the captured request are encoded here, so a
 * mismatch costs prompt-cache reuse, never correctness. The extension checks
 * its encoding against the next payload pi sends and reports any drift.
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text"];

/** pi-ai's sanitizeSurrogates: drop unpaired surrogates. */
export function sanitize(text: string): string {
	return text.replace(LONE_SURROGATE, "");
}

/** Thrown for a message this encoder does not reproduce; the caller falls back. */
export class Unencodable extends Error {}

function encodeUser(msg: any): any | undefined {
	if (typeof msg.content === "string") return { role: "user", content: sanitize(msg.content) };
	const content = msg.content
		.filter((item: any) => item.type !== "text" || item.text.length > 0)
		.map((item: any) => {
			if (item.type === "text") return { type: "text", text: sanitize(item.text) };
			if (item.type === "image") {
				return { type: "image_url", image_url: { url: `data:${item.mimeType};base64,${item.data}` } };
			}
			throw new Unencodable(`user content part ${item.type}`);
		});
	return content.length > 0 ? { role: "user", content } : undefined;
}

function encodeAssistant(msg: any): any | undefined {
	const out: any = { role: "assistant", content: null };
	const text = msg.content
		.filter((b: any) => b.type === "text" && b.text.trim().length > 0)
		.map((b: any) => sanitize(b.text))
		.join("");
	const thinking = msg.content.filter((b: any) => b.type === "thinking" && b.thinking.trim().length > 0);
	const calls = msg.content.filter((b: any) => b.type === "toolCall");
	if (calls.some((c: any) => c.thoughtSignature)) throw new Unencodable("tool call with thoughtSignature");
	if (text.length > 0) out.content = text;
	if (thinking.length > 0) {
		const signature = thinking[0].thinkingSignature;
		if (signature && !REASONING_FIELDS.includes(signature)) {
			// A JSON signature means structured reasoning_details, which this encoder skips.
			throw new Unencodable("structured reasoning signature");
		}
		if (signature) out[signature] = thinking.map((b: any) => b.thinking).join("\n");
	}
	if (calls.length > 0) {
		out.tool_calls = calls.map((c: any) => ({
			id: c.id,
			type: "function",
			function: { name: c.name, arguments: JSON.stringify(c.arguments) },
		}));
	}
	const hasContent = typeof out.content === "string" && out.content.length > 0;
	return hasContent || out.tool_calls ? out : undefined;
}

function encodeToolResult(msg: any): any {
	if (msg.content.some((c: any) => c.type === "image")) throw new Unencodable("tool result with an image");
	const text = msg.content
		.filter((b: any) => b.type === "text")
		.map((b: any) => b.text)
		.join("\n");
	return { role: "tool", content: sanitize(text.length > 0 ? text : "(no tool output)"), tool_call_id: msg.toolCallId };
}

/**
 * Encode user, assistant and tool-result messages; throws Unencodable for
 * anything else (custom message types, images in tool results, structured
 * reasoning), so the caller can fall back to pi's own compaction.
 */
export function encodeMessages(messages: any[]): any[] {
	const out: any[] = [];
	for (const msg of messages) {
		let encoded: any;
		if (msg.role === "user") encoded = encodeUser(msg);
		else if (msg.role === "assistant") encoded = encodeAssistant(msg);
		else if (msg.role === "toolResult") encoded = encodeToolResult(msg);
		else throw new Unencodable(`message role ${msg.role}`);
		if (encoded) out.push(encoded);
	}
	return out;
}
