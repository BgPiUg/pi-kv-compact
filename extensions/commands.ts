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

/** customType of the session entry recorded when the hot path falls back to pi's compaction. */
export const FALLBACK_ENTRY = "hot-compact-fallback";

export const HELP = [
	"/hot-compact [status]        state, settings and this session's compaction statistics",
	"/hot-compact threshold       when pi compacts with the current model",
	"/hot-compact threshold 75%   compact at 75% of the context window (saved in settings.json)",
	"/hot-compact help            this list",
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

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : "n/a");
const secs = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)} s`);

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
	return { key, window, reserve, source, at: Math.max(0, window - reserve) };
}

export function describeThreshold(t: Threshold, maxTokens: number, usage?: { tokens: number | null; percent: number | null }): string {
	const lines = [
		`${t.key}: compacts above ${fmt(t.at)} of ${fmt(t.window)} tokens (${pct(t.at, t.window)}); reserveTokens ${fmt(t.reserve)} from ${t.source}`,
	];
	if (usage?.tokens != null) lines.push(`context now: ${fmt(usage.tokens)} tokens (${pct(usage.tokens, t.window)})`);
	if (t.reserve < maxTokens + 1024 && t.window > maxTokens + 1024) {
		const fits = Math.floor(((t.window - maxTokens - 1024) / t.window) * 100);
		lines.push(
			`warning: reserveTokens is below max_tokens + 1024 (${fmt(maxTokens + 1024)}): when pi compacts at this threshold the hot summary ` +
				`has no room and pi's compaction runs instead; /hot-compact threshold ${fits}% or lower leaves room`,
		);
	}
	return lines.join("\n");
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
		lines.push(
			`  hot: ${fmt(before / hot.length)} tokens → ${fmt(sum((h) => h.completionTokens) / hot.length)}-token summary on average; ` +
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
