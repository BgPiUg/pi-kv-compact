/**
 * mock_llm (the submodule in tests/mock_llm, a Python mock of llama.cpp and Halogen) as a test
 * server: its own process on an OS-assigned port, stopped by `stop()`. The first stdout line
 * names the port. `python3` with aiohttp and msgspec is required; a missing submodule fails
 * loudly (`git submodule update --init`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MOCK_DIR = join(dirname(fileURLToPath(import.meta.url)), "mock_llm");

const FIRST_LINE = /^mock-llm listening on (http:\/\/\S+) pid=\d+$/;

export interface Mock {
	/** e.g. http://127.0.0.1:41234, no trailing slash; the OpenAI routes are under /v1. */
	url: string;
	/** The request log (`/__mock/requests`): bodies, headers, scenario and cache figures. */
	requests(): Promise<any[]>;
	/** Drop the log, so a test sees only the requests it made. */
	clear(): Promise<void>;
	stop(): Promise<void>;
}

export async function startMock(args: string[] = []): Promise<Mock> {
	if (!existsSync(join(MOCK_DIR, "mock_llm", "__main__.py"))) {
		throw new Error(`mock_llm is missing in ${MOCK_DIR}: run git submodule update --init`);
	}
	const logDir = mkdtempSync(join(tmpdir(), "hot-compact-mock-"));
	const child: ChildProcess = spawn("python3", ["-m", "mock_llm", "--port", "0", "--log", join(logDir, "requests.jsonl"), ...args], {
		cwd: MOCK_DIR,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr!.on("data", (d) => (stderr += d));
	const url = await new Promise<string>((resolve, reject) => {
		let buffer = "";
		const timer = setTimeout(() => reject(new Error(`mock_llm did not start in 15 s: ${stderr}`)), 15_000);
		child.stdout!.on("data", (d) => {
			buffer += d;
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			clearTimeout(timer);
			const match = FIRST_LINE.exec(buffer.slice(0, newline).trim());
			if (match) resolve(match[1]);
			else reject(new Error(`unexpected first line from mock_llm: ${buffer.slice(0, newline)}`));
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`mock_llm exited with ${code}: ${stderr}`));
		});
	});
	return {
		url,
		requests: async () => {
			const res = await fetch(`${url}/__mock/requests`);
			const body: any = await res.json();
			return Array.isArray(body) ? body : body.requests;
		},
		stop: async () => {
			if (child.exitCode === null) {
				const exited = new Promise((resolve) => child.once("exit", resolve));
				child.kill("SIGTERM");
				await exited;
			}
			rmSync(logDir, { recursive: true, force: true });
		},
		clear: async () => {
			await fetch(`${url}/__mock/requests/clear`, { method: "POST" });
		},
	};
}
