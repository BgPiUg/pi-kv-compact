/**
 * The summary request: the captured payload with the new messages and a summary
 * instruction appended, sent as a stream (a long summary would otherwise outlive
 * the HTTP client's headers timeout), parsed into what the summary needs.
 */

export type ReasoningMode = "off" | "inherit";

/** A summary stream is capped: a server that keeps sending must not grow memory without bound. */
export const MAX_STREAM_BYTES = 8 * 1024 * 1024;
/** At most this much of an error response is read for the fallback reason. */
const MAX_ERROR_BODY = 4096;

/**
 * The payload pi sent last, plus `appended` and the instruction as a new user
 * message. Everything before the appended messages is left byte-identical so the
 * server can reuse its cache. `tool_choice` is removed: on Halogen "none" drops
 * the tools from the rendered prompt and the prefix diverges at once.
 */
export function buildSummaryBody(
	payload: any,
	appended: any[],
	instruction: string,
	opts: { maxTokens: number; reasoning: ReasoningMode; llamaCpp?: boolean },
): any {
	const body: any = { ...payload };
	body.messages = [...payload.messages, ...appended, { role: "user", content: instruction }];
	body.stream = true; // pi streams too; stream_options is left as pi sent it (some servers take none)
	delete body.tool_choice;
	const capKeys = ["max_completion_tokens", "max_tokens"].filter((k) => k in body);
	for (const k of capKeys.length > 0 ? capKeys : ["max_completion_tokens"]) body[k] = opts.maxTokens;
	if (opts.reasoning === "off") reasoningOff(body, opts.llamaCpp ?? false);
	return body;
}

/**
 * Switch reasoning off in whichever dialect the payload uses. Whether that keeps the
 * cache depends on the server's chat template: on llama.cpp with Spark only the
 * generation prefix changed (the whole prompt was reused); on Halogen 0.18.3 either
 * knob changes the prompt from token 32 on, so nothing is reused. Hence opt-in.
 */
function reasoningOff(body: any, llamaCpp: boolean): void {
	if ("reasoning_effort" in body) body.reasoning_effort = "none";
	if (body.thinking && typeof body.thinking === "object") body.thinking = { type: "disabled" };
	if ("enable_thinking" in body) body.enable_thinking = false;
	// As pi sends thinking "off" for chat-template models: enable_thinking false, and the
	// effort omitted (the Qwen 3.8 thinking-level overrides mark it omitWhenOff). llama.cpp
	// gets this whatever pi sent: it does not switch thinking off for reasoning_effort "none"
	// (Ornith 1.5 still reasoned, about half as much). Other servers only get it when pi
	// sent it, since a stricter server may reject a field it does not know.
	if (llamaCpp || (body.chat_template_kwargs && "enable_thinking" in body.chat_template_kwargs)) {
		const { reasoning_effort: _effort, ...kwargs } = body.chat_template_kwargs ?? {};
		body.chat_template_kwargs = { ...kwargs, enable_thinking: false };
	}
	if (body.reasoning && typeof body.reasoning === "object") body.reasoning = { ...body.reasoning, effort: "none" };
}

export interface SummaryOutcome {
	text: string;
	reasoningChars: number;
	toolCalls: boolean;
	finishReason?: string;
	usage?: any;
	timings?: any;
	ms: number;
}

/**
 * POST the body and hand every SSE `data:` payload to `onData`, which returns true to stop
 * reading. Throws on an HTTP error, and when nothing arrives for `idleMs` (0: no limit), as
 * pi's own requests do. Returns the elapsed milliseconds. The idle timer is reset by the
 * response and by each chunk, not by the events: a server that sends bytes we ignore still
 * holds the connection open, and so does the request.
 */
export async function streamSse(
	url: string,
	headers: Record<string, string>,
	body: any,
	signal: AbortSignal | undefined,
	fetchImpl: typeof fetch,
	idleMs: number,
	onData: (data: string) => boolean,
): Promise<number> {
	const started = Date.now();
	const idle = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const touch = () => {
		if (idleMs <= 0) return;
		clearTimeout(timer);
		timer = setTimeout(() => idle.abort(new Error(`no data from the server for ${idleMs / 1000} s`)), idleMs);
	};
	touch();
	try {
		await readSse(url, headers, body, signal ? AbortSignal.any([signal, idle.signal]) : idle.signal, fetchImpl, touch, onData);
	} catch (error) {
		throw idle.signal.aborted && !signal?.aborted ? idle.signal.reason : error;
	} finally {
		clearTimeout(timer);
	}
	return Date.now() - started;
}

/** The start of an error response's body: an error page can be arbitrarily large. */
async function errorBody(res: Response): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	try {
		while (bytes < MAX_ERROR_BODY) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.length;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return text.slice(0, MAX_ERROR_BODY);
}

async function readSse(
	url: string,
	headers: Record<string, string>,
	body: any,
	signal: AbortSignal,
	fetchImpl: typeof fetch,
	touch: () => void,
	onData: (data: string) => boolean,
): Promise<void> {
	// A redirect would re-send the conversation (and its headers) to another origin.
	const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
	touch();
	if (!res.ok || !res.body) {
		const text = await errorBody(res).catch(() => "");
		throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const handle = (line: string): boolean => {
		if (!line.startsWith("data:")) return false;
		const data = line.slice(5).trim();
		return data.length > 0 && onData(data);
	};
	let done = false;
	let total = 0;
	try {
		while (!done) {
			const { value, done: eof } = await reader.read();
			if (eof) break;
			touch();
			total += value.length;
			if (total > MAX_STREAM_BYTES) throw new Error(`the summary stream passed ${MAX_STREAM_BYTES / (1024 * 1024)} MiB`);
			buffer += decoder.decode(value, { stream: true });
			let newline: number;
			while (!done && (newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).replace(/\r$/, "");
				buffer = buffer.slice(newline + 1);
				done = handle(line);
			}
		}
		if (!done) {
			// Flush a code point split across the last chunk (an incomplete one becomes U+FFFD).
			buffer += decoder.decode();
			if (buffer.length > 0) handle(buffer.trim());
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

/**
 * POST the body and read the SSE stream to the end. Throws on HTTP or stream errors, and
 * when nothing arrives for `idleMs` (0: no limit), as pi's own requests do.
 */
export async function streamSummary(
	url: string,
	headers: Record<string, string>,
	body: any,
	signal?: AbortSignal,
	fetchImpl: typeof fetch = fetch,
	idleMs = 0,
): Promise<SummaryOutcome> {
	const out: SummaryOutcome = { text: "", reasoningChars: 0, toolCalls: false, ms: 0 };
	out.ms = await streamSse(url, headers, body, signal, fetchImpl, idleMs, (data) => {
		if (data === "[DONE]") return true;
		const chunk = JSON.parse(data);
		if (chunk.error) throw new Error(`stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`);
		const choice = chunk.choices?.[0];
		const delta = choice?.delta ?? {};
		if (typeof delta.content === "string") out.text += delta.content;
		for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
			if (typeof delta[field] === "string") out.reasoningChars += delta[field].length;
		}
		if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) out.toolCalls = true;
		if (choice?.finish_reason) out.finishReason = choice.finish_reason;
		if (chunk.usage) out.usage = chunk.usage;
		if (chunk.timings) out.timings = chunk.timings;
		return false;
	});
	return out;
}

/**
 * Prompt tokens the server reused, read in pi-ai's order (`parseChunkUsage` in pi-ai's
 * openai-completions.js:1167): OpenAI/OpenRouter's `prompt_tokens_details.cached_tokens`,
 * DeepSeek's `prompt_cache_hit_tokens`, Kimi's top-level `cached_tokens`, and last llama.cpp's
 * `timings.cache_n`, which is not a usage field at all. The opencode DeepSeek samples report
 * reuse as `prompt_tokens_details.cached_tokens` in whole 128-token blocks, so that stays the
 * first reader; the other two are for providers that put the count elsewhere. A zero from an
 * earlier reader wins over a later one, as it does in pi-ai: `??`, not `||`.
 */
export function cachedTokens(outcome: SummaryOutcome): number {
	const usage = outcome.usage;
	return usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? usage?.cached_tokens ?? outcome.timings?.cache_n ?? 0;
}
