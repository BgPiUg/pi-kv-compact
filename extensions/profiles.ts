/**
 * Built-in per-model defaults, from measurements. A profile's `match` is a glob (`*`, `?`,
 * case-insensitive) on `<provider>/<model id>`; the first match applies. User settings
 * override these (see readSettings in index.ts).
 */

export interface ModelSettings {
	enabled?: boolean;
	reasoning?: "inherit" | "off";
	max_tokens?: number;
	drop_retried_failures?: boolean;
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
			"llama.cpp on n5-pro (2026-10-16): reasoning off keeps the whole cache; with reasoning on " +
			"(medium) one of three summaries of a 235K-token session ran past 16,384 tokens, the others " +
			"took 2.8K and 3.8K.",
	},
];

/** A glob on `<provider>/<model id>`: `*` any run, `?` one character, case-insensitive. */
export function globMatch(pattern: string, text: string): boolean {
	const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${re}$`, "i").test(text);
}
