/**
 * Built-in per-model defaults, from measurements. A profile's `match` is a glob (`*`, `?`,
 * case-insensitive) on `<provider>/<model id>`; the first match applies. User settings
 * override these (see readSettings in index.ts).
 */

export interface ModelSettings {
	enabled?: boolean;
	reasoning?: "inherit" | "off";
	/** Cap for reasoning plus summary, as `max_tokens` in the settings block. */
	max_tokens?: number;
	/** Least room the summary needs to be worth sending hot, as `min_tokens` in the settings block. */
	min_tokens?: number;
	drop_retried_failures?: boolean;
	/** Summarize the messages pi keeps too, as `summarize_kept` in the settings block. */
	summarize_kept?: boolean;
}

export interface Profile extends ModelSettings {
	match: string;
	/** What was measured, and when. */
	note: string;
}

export const PROFILES: Profile[] = [
	{
		match: "*qwen3.8-flash-next*",
		reasoning: "inherit",
		max_tokens: 16384,
		note:
			"Halogen 0.18.3 (2026-10-16): any change to thinking or reasoning_effort re-renders the prompt " +
			"and nothing is reused, so reasoning stays as pi sent it. Summaries of 236K–293K-token sessions " +
			"took 2.0K–2.8K tokens.",
	},
	{
		match: "*Spark_X2.5_4B*",
		reasoning: "off",
		max_tokens: 8192,
		note:
			"llama.cpp on n5-pro (2026-10-16), a 235K-token session: reasoning off kept the whole cache " +
			"and wrote a 2.3K-token summary in 5 min; with reasoning on (medium) one of four summaries ran " +
			"past 16,384 tokens and the others took 2.8K–5.5K tokens and 6–12 min.",
	},
	{
		match: "*claude-*",
		reasoning: "inherit",
		note:
			"Anthropic's prompt cache (2026-10-24): the cached prefix is keyed on the whole rendered " +
			"prompt, so `thinking`, `tools` and `tool_choice` have to come back exactly as pi sent them " +
			"and only `max_tokens` is replaced. The cache lives 5 minutes (an hour where pi sends " +
			"`cacheRetention: \"long\"`), which is why the summary is sent right after a turn rather " +
			"than from a later process. Reasoning stays as pi sent it: there is no way to turn thinking " +
			"off here without rewriting that prefix, so `reasoning: \"off\"` falls back.",
	},
	{
		match: "*deepseek*",
		reasoning: "inherit",
		note:
			"DeepSeek through the opencode Go proxy (samples 2026-10-22): the model's thinkingLevelMap has " +
			"no off, so reasoning stays as pi sent it; the replay carries reasoning_content on every " +
			"assistant turn and the proxy reports reuse in whole 128-token blocks.",
	},
];

/** A glob on `<provider>/<model id>`: `*` any run, `?` one character, case-insensitive. */
export function globMatch(pattern: string, text: string): boolean {
	const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${re}$`, "i").test(text);
}
