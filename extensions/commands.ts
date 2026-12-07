/**
 * Helpers for the /hot-compact command: the compaction threshold, which is pi's own
 * setting (`compaction.reserveTokens`, per model under `compaction.modelOverrides`),
 * and statistics read back from the session's compaction entries.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** pi's default `compaction.reserveTokens`. */
export const PI_DEFAULT_RESERVE = 16384;

/** What pi leaves free on top of the summary's own room, so the reply itself cannot overflow. */
export const SUMMARY_SLACK = 1024;

/** customType of the session entry recorded when the hot path falls back to pi's compaction. */
export const FALLBACK_ENTRY = "hot-compact-fallback";

/**
 * customType of the session entry recorded when the hot path produces a summary.
 *
 * Pi renders its own compaction line from `tokensBefore` alone (`createCompactionSummaryMessage`
 * never sees the entry's `details`; `usage` only becomes a "tokens billed" notice), and
 * `compactionSummary` has no extension renderer hook. This companion entry carries what that line
 * cannot show: the cache reuse and the summary/reasoning split. Custom entries do not enter the LLM
 * context, so it costs nothing.
 */
export const RESULT_ENTRY = "hot-compact-result";

export const HELP = [
	"/hot-compact [status]        state, settings and this session's compaction statistics",
	"/hot-compact threshold       when pi compacts with the current model, and the cap the summary gets there",
	"/hot-compact threshold 75%   compact at 75% of the context window (saved in settings.json)",
	"/hot-compact help            this list",
	"",
	"max_tokens caps the summary request; min_tokens (12,288) is the least room the window must leave",
	"for it, below which the hot path falls back to pi's own compaction. min_tokens 0 drops the floor;",
	"a window that leaves the summary no room at all falls back either way, since no server takes a cap of 0.",
].join("\n");

export const SUBCOMMANDS = [
	{ value: "status", label: "status", description: "state, settings and compaction statistics" },
	{ value: "threshold", label: "threshold", description: "show or set when pi compacts (e.g. threshold 75%)" },
	{ value: "help", label: "help", description: "list the /hot-compact options" },
];

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function readJson(path: string): any {
	if (!existsSync(path)) return {};
	return JSON.parse(readFileSync(path, "utf8"));
}

function tryReadJson(path: string): any {
	try {
		return readJson(path);
	} catch {
		return {};
	}
}

/** A pi setting at `path`, project settings over global ones, as pi merges them; undefined if unset. */
export function piSetting(cwd: string, path: string[]): unknown {
	for (const file of [join(cwd, ".pi", "settings.json"), join(agentDir(), "settings.json")]) {
		let value: any = tryReadJson(file);
		for (const key of path) value = value && typeof value === "object" ? value[key] : undefined;
		if (value !== undefined) return value;
	}
	return undefined;
}

export const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : "n/a");
const secs = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)} s`);

/**
 * Price a usage split the way pi-ai's `calculateCost` does, including the model's
 * long-context cost tiers, its 1-hour cache writes and the `totalFromProvider` marker
 * (false: this total was computed here, not reported by the provider). The rates are
 * per million tokens.
 */
export function costFor(
	model: any,
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number; imageOutput?: number },
): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; totalFromProvider: boolean } {
	const base = model?.cost ?? {};
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates = base;
	let matched = -1;
	for (const tier of base.tiers ?? []) {
		if (typeof tier?.inputTokensAbove === "number" && inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched) {
			rates = tier;
			matched = tier.inputTokensAbove;
		}
	}
	const longWrite = usage.cacheWrite1h ?? 0;
	const shortWrite = Math.max(0, usage.cacheWrite - longWrite);
	// Image tokens are priced apart, as pi-ai does; without the provider's split, all
	// output counts as image tokens so the image price never undercharges.
	const imageRate = base.imageOutput;
	const imageTokens = imageRate === undefined ? 0 : Math.min(usage.output, usage.imageOutput ?? usage.output);
	const cost = {
		input: ((rates.input ?? 0) / 1e6) * usage.input,
		// The association matters: pi-ai multiplies first and divides once, and the tests
		// compare the floating-point result bit for bit.
		output: ((rates.output ?? 0) * (usage.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1e6,
		cacheRead: ((rates.cacheRead ?? 0) / 1e6) * usage.cacheRead,
		cacheWrite: ((rates.cacheWrite ?? 0) * shortWrite + (rates.input ?? 0) * 2 * longWrite) / 1e6,
		total: 0,
		totalFromProvider: false,
	};
	cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
	return cost;
}

/**
 * A cap as it is displayed. `summaryCap` follows the room off a token estimate that can pass the
 * window, and a negative cap is never sent (the hot path falls back on it), so the reports floor it
 * at zero while the room beside it keeps its sign: "0 there, with -524 of room" says both.
 */
const shownCap = (cap: number) => Math.max(0, cap);

/** "75%", "75" or "0.75" as a fraction of the window; undefined unless 1–99%. */
export function parseThreshold(text: string): number | undefined {
	const m = /^\s*(\d+(?:\.\d+)?)\s*(%?)\s*$/.exec(text);
	if (!m) return undefined;
	let value = Number(m[1]);
	if (m[2] === "%" || value > 1) value /= 100;
	return value >= 0.01 && value <= 0.99 ? value : undefined;
}

export interface Threshold {
	key: string;
	window: number;
	reserve: number;
	/** Where the value comes from: the setting that wins, as pi resolves it. */
	source: string;
	/** The context size above which pi compacts. */
	at: number;
	/** The model's own output cap, 0 or undefined when it names none. */
	modelMaxTokens?: number;
}

/**
 * The room a summary has at `tokensBefore`, and the cap that room and the settings allow:
 * no more than `max_tokens`, no more than the model may write, and no more than what the
 * window leaves over the context less {@link SUMMARY_SLACK}. Whether the hot path runs at all
 * rests on `room`, not on the cap: a small `max_tokens` is a choice, no room is a wall.
 */
export function summaryCap(opts: {
	window?: number;
	tokensBefore: number;
	maxTokens: number;
	modelMaxTokens?: number;
}): { room: number; cap: number } {
	const room = (opts.window ?? Infinity) - opts.tokensBefore - SUMMARY_SLACK;
	let cap = opts.maxTokens;
	if (opts.modelMaxTokens && opts.modelMaxTokens > 0) cap = Math.min(cap, opts.modelMaxTokens);
	// Floored, because a token estimate can be fractional and `max_tokens` may not be.
	return { room, cap: Math.floor(Math.min(cap, room)) };
}

/**
 * pi's effective reserveTokens for a model: project settings merged over global ones, then
 * the model override, then the ordinary setting, then pi's default. Read from the files, so
 * a change made since pi started shows here before pi applies it.
 */
export function threshold(model: any, cwd: string): Threshold {
	const key = `${model.provider}/${model.id}`;
	const window = model.contextWindow ?? 0;
	const layers = [
		{ name: "project", settings: tryReadJson(join(cwd, ".pi", "settings.json")).compaction ?? {} },
		{ name: "global", settings: tryReadJson(join(agentDir(), "settings.json")).compaction ?? {} },
	];
	let reserve = PI_DEFAULT_RESERVE;
	let source = "pi's default";
	const pick = (value: any) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	const override = layers.find((l) => pick(l.settings.modelOverrides?.[key]?.reserveTokens));
	const ordinary = layers.find((l) => pick(l.settings.reserveTokens));
	if (override) {
		reserve = override.settings.modelOverrides[key].reserveTokens;
		source = `${override.name} compaction.modelOverrides["${key}"].reserveTokens`;
	} else if (ordinary) {
		reserve = ordinary.settings.reserveTokens;
		source = `${ordinary.name} compaction.reserveTokens`;
	}
	return { key, window, reserve, source, at: Math.max(0, window - reserve), modelMaxTokens: model?.maxTokens };
}

/**
 * The threshold report: where pi compacts, and what the summary is capped at there and now.
 * The cap is the smaller of `max_tokens`, the model's own cap and the room; the hot path
 * falls back only when the room itself is under `min_tokens`.
 */
export function describeThreshold(
	t: Threshold,
	settings: { maxTokens: number; minTokens: number },
	usage?: { tokens: number | null; percent: number | null },
): string {
	const lines = [
		`${t.key}: compacts above ${fmt(t.at)} of ${fmt(t.window)} tokens (${pct(t.at, t.window)}); reserveTokens ${fmt(t.reserve)} from ${t.source}`,
	];
	const capAt = (tokensBefore: number) =>
		summaryCap({ window: t.window, tokensBefore, maxTokens: settings.maxTokens, modelMaxTokens: t.modelMaxTokens });
	if (usage?.tokens != null) {
		const now = capAt(usage.tokens);
		lines.push(`context now: ${fmt(usage.tokens)} tokens (${pct(usage.tokens, t.window)}); the summary gets ${fmt(shownCap(now.cap))} there, with ${fmt(now.room)} of room`);
	}
	if (!(t.window > 0)) return lines.join("\n");
	const trigger = capAt(t.at);
	lines.push(
		`at the trigger the room is ${fmt(trigger.room)} tokens, so the cap is ${fmt(shownCap(trigger.cap))} ` +
			`(max_tokens ${fmt(settings.maxTokens)}${t.modelMaxTokens ? `, model maxTokens ${fmt(t.modelMaxTokens)}` : ""}, min_tokens ${fmt(settings.minTokens)})`,
	);
	if (trigger.room < settings.minTokens) {
		// The fraction of the window that still leaves `min_tokens` of room at the trigger.
		const fits = Math.floor(((t.window - settings.minTokens - SUMMARY_SLACK) / t.window) * 100);
		const room = `warning: only ${fmt(trigger.room)} tokens are left for the summary at this threshold, below min_tokens ${fmt(settings.minTokens)}: ` + "the hot path falls back and pi's compaction runs instead";
		// With the floor already at 0 there is nothing left to lower, so the advice is only the window.
		const advice = settings.minTokens > 0 ? "lower min_tokens or pick a larger window" : "pick a larger window";
		lines.push(fits >= 1 ? `${room}; /hot-compact threshold ${fits}% or lower leaves room` : `${room}, and no threshold of a ${fmt(t.window)}-token window leaves it: ${advice}`);
	}
	return lines.join("\n");
}

/**
 * What the summary gets at the current context size: the cap, the room it came from, and whether
 * that room is enough for the hot path to run at all. Empty when there is nothing to say (no
 * window size, no current context).
 */
export function describeCap(
	settings: { maxTokens: number; minTokens: number },
	model: any,
	usage?: { tokens: number | null; percent: number | null },
): string[] {
	const window = model?.contextWindow;
	if (!(window > 0) || usage?.tokens == null) return [];
	const { room, cap } = summaryCap({ window, tokensBefore: usage.tokens, maxTokens: settings.maxTokens, modelMaxTokens: model?.maxTokens });
	const lines = [
		`summary cap now: ${fmt(shownCap(cap))} tokens at ${fmt(usage.tokens)} of ${fmt(window)} tokens (room ${fmt(room)}; ` +
			`max_tokens ${fmt(settings.maxTokens)}${model?.maxTokens ? `, model maxTokens ${fmt(model.maxTokens)}` : ""})`,
	];
	if (room < settings.minTokens) lines.push(`  only ${fmt(room)} of room, below min_tokens ${fmt(settings.minTokens)}: the hot path falls back here and pi's compaction runs`);
	return lines;
}

/** A lock directory, as proper-lockfile (pi's settings writer) makes: `<file>.lock`. */
function withLock<T>(file: string, fn: () => T): T {
	const lock = `${file}.lock`;
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error: any) {
			if (error?.code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock); // stale, as proper-lockfile judges it
			} catch {
				// Released meanwhile.
			}
			if (Date.now() > deadline) throw new Error(`${file} is locked`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
		}
	}
	try {
		return fn();
	} finally {
		rmdirSync(lock);
	}
}

/**
 * Set the model's `compaction.modelOverrides[...].reserveTokens` in the global settings.json so
 * pi compacts at `fraction` of the window. Returns the new reserve and whether a project
 * setting still overrides it.
 */
export function setThreshold(model: any, fraction: number, cwd: string): { reserve: number; file: string; shadowed?: string } {
	const window = model.contextWindow;
	if (!(window > 0)) throw new Error(`the model has no context window size`);
	const reserve = window - Math.floor(window * fraction);
	const key = `${model.provider}/${model.id}`;
	const file = join(agentDir(), "settings.json");
	withLock(file, () => {
		const settings = readJson(file); // throws on a broken file rather than overwrite it
		settings.compaction ??= {};
		settings.compaction.modelOverrides ??= {};
		settings.compaction.modelOverrides[key] = { ...settings.compaction.modelOverrides[key], reserveTokens: reserve };
		// A fresh name, created exclusively (an existing file or symlink there fails), with
		// the settings file's own mode, so the rename neither follows a link nor widens it.
		const tmp = `${file}.hot-compact.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o644;
		try {
			writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode });
			chmodSync(tmp, mode);
			renameSync(tmp, file);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
	});
	const now = threshold(model, cwd);
	return { reserve, file, shadowed: now.reserve !== reserve ? now.source : undefined };
}

/** Statistics from the session's compaction entries and recorded fallbacks. */
export function sessionStats(entries: any[]): string[] {
	const compactions = entries.filter((e) => e?.type === "compaction");
	const fallbacks = entries.filter((e) => e?.type === "custom" && e.customType === FALLBACK_ENTRY);
	if (compactions.length === 0 && fallbacks.length === 0) return ["this session: no compactions yet"];
	const hot = compactions.filter((e) => e.details?.hotCompact);
	const own = compactions.filter((e) => !e.fromHook);
	const other = compactions.length - hot.length - own.length;
	const lines = [
		`this session: ${compactions.length} compaction${compactions.length === 1 ? "" : "s"}, ${hot.length} hot, ${own.length} by pi` +
			(other > 0 ? `, ${other} by another extension` : ""),
	];
	if (hot.length > 0) {
		const sum = (f: (h: any) => number) => hot.reduce((acc, e) => acc + (Number(f(e.details.hotCompact)) || 0), 0);
		const prompt = sum((h) => h.promptTokens);
		const cached = sum((h) => h.cachedTokens);
		const ms = sum((h) => h.ms);
		const before = hot.reduce((acc, e) => acc + (e.tokensBefore ?? 0), 0);
		// The summary alone. `completionTokens` covers the reasoning too, so an entry whose split
		// is unknown (it reasoned, but reported no reasoning tokens) is counted as output, not as
		// a summary — the same distinction `state.last` draws per compaction.
		const split = hot.filter((e) => typeof e.details.hotCompact.summaryTokens === "number");
		const unsplit = hot.filter((e) => typeof e.details.hotCompact.summaryTokens !== "number" && ((e.details.hotCompact.reasoningTokens ?? 0) > 0 || (e.details.hotCompact.reasoningChars ?? 0) > 0));
		const avg = (list: any[], k: string) => list.reduce((acc, e) => acc + (Number(e.details.hotCompact[k]) || 0), 0) / list.length;
		const summary = split.length > 0 ? avg(split, "summaryTokens") : avg(hot, "completionTokens");
		const word = split.length === 0 && unsplit.length > 0 ? "output" : "summary";
		const caveat = split.length > 0 && split.length < hot.length ? ` (the split is known for ${split.length} of ${hot.length})` : "";
		const reasoned = hot.filter((e) => (e.details.hotCompact.reasoningTokens ?? 0) > 0 || (e.details.hotCompact.reasoningChars ?? 0) > 0);
		let reasoning = "";
		if (reasoned.length > 0) {
			const inTokens = reasoned.filter((e) => typeof e.details.hotCompact.reasoningTokens === "number");
			reasoning = inTokens.length > 0 ? ` + ${fmt(avg(inTokens, "reasoningTokens"))} reasoning tokens` : ` + ${fmt(avg(reasoned, "reasoningChars"))} reasoning chars`;
		}
		lines.push(
			`  hot: ${fmt(before / hot.length)} tokens → ${fmt(summary)}-token ${word}${reasoning} on average${caveat}; ` +
				`reused ${fmt(cached)} of ${fmt(prompt)} prompt tokens (${pct(cached, prompt)}); ${secs(ms / hot.length)} average, ${secs(ms)} total`,
		);
	}
	const priced = own.filter((e) => e.usage);
	if (priced.length > 0) {
		const sum = (k: string) => priced.reduce((acc, e) => acc + (e.usage[k] ?? 0), 0);
		const before = own.reduce((acc, e) => acc + (e.tokensBefore ?? 0), 0);
		lines.push(
			`  pi: ${fmt(before / own.length)} tokens → ${fmt(sum("output") / priced.length)} output tokens on average; ` +
				`prompts ${fmt(sum("input") + sum("cacheRead"))} tokens, ${fmt(sum("cacheRead"))} cached (${pct(sum("cacheRead"), sum("input") + sum("cacheRead"))})`,
		);
	}
	if (fallbacks.length > 0) {
		const reasons = new Map<string, number>();
		for (const f of fallbacks) reasons.set(f.data?.reason ?? "?", (reasons.get(f.data?.reason ?? "?") ?? 0) + 1);
		lines.push(`  fell back ${fallbacks.length}×: ${[...reasons].map(([r, n]) => (n > 1 ? `${r} (${n}×)` : r)).join("; ")}`);
	}
	return lines;
}

/**
 * The companion line and the expanded rows for a hot compaction, from the compaction entry pi
 * saved. It reads only what `details.hotCompact` recorded, so it describes the compaction that
 * actually landed. A summary whose split is unknown is called output, as `state.last` and
 * `sessionStats` call it: that count includes the reasoning.
 */
export function resultEntry(compaction: any): { line: string; rows: string[] } {
	const h = compaction?.details?.hotCompact ?? {};
	const num = (v: unknown) => (typeof v === "number" ? v : undefined);
	const prompt = num(h.promptTokens) ?? 0;
	const cached = num(h.cachedTokens) ?? 0;
	const reasoningTokens = num(h.reasoningTokens);
	const reasoningChars = num(h.reasoningChars) ?? 0;
	const output =
		num(h.summaryTokens) !== undefined ? `${fmt(h.summaryTokens)} summary` : `${fmt(num(h.completionTokens) ?? 0)} output`;
	const reasoning =
		reasoningTokens !== undefined ? ` + ${fmt(reasoningTokens)} reasoning` : reasoningChars > 0 ? ` + ~${fmt(reasoningChars)} reasoning chars` : "";
	const checks = h.encoderChecks;
	const wrote = num(h.cacheCreationTokens) ?? 0;
	return {
		line: `${fmt(compaction?.tokensBefore ?? 0)} → ${output}${reasoning} · ${pct(cached, prompt)} cache reuse · ${secs(num(h.ms) ?? 0)}`,
		rows: [
			`reused ${fmt(cached)} of ${fmt(prompt)} prompt tokens · ${fmt(Math.max(prompt - cached, 0))} uncached prefill`,
			...(wrote > 0 ? [`wrote ${fmt(wrote)} to the cache`] : []),
			...(num(h.cutAt) !== undefined
				? [`summarized up to pi's cut point: the first ${fmt(h.cutAt)} of ${fmt(h.capturedMessages ?? 0)} captured messages`]
				: typeof h.whole === "string"
					? [`summarized the whole conversation, the kept messages too: ${h.whole}`]
					: []),
			`model ${h.model ?? "?"} · cap ${num(h.maxTokens) !== undefined ? fmt(h.maxTokens) : "?"} · reasoning ${h.reasoning ?? "?"}`,
			...(typeof h.llamaCpp === "boolean" ? [`llama.cpp ${h.llamaCpp ? "detected" : "not detected"} (${h.llamaCppReason ?? "?"})`] : []),
			...(checks ? [`encoder checks so far: ${checks.ok ?? 0} matched, ${checks.mismatched ?? 0} differed, ${checks.unencodable ?? 0} skipped`] : []),
		],
	};
}
