#!/usr/bin/env python3
"""Forced /compact on a real model, with pi-hot-compact loaded: did the hot path run, and did the
provider reuse the cache?

    tools/paid-compact-check.py MODEL [--thinking LEVEL] [--files N] [--mock URL | --local] [--turns]
                                      [--settings JSON]

MODEL is provider/id, e.g. opencode-go/deepseek-v4.1-flash or opencode-go/claude-haiku-5-5.
PAID unless --mock is given: the session reads N files (~13K tokens each) with the read tool,
then `compact` is sent over pi's RPC mode, then a question only the summary can answer.
The key is never read here: pi runs ~/.pi/agent/bin/opencode-key itself. With --mock URL the
model's baseUrl points at a mock_llm server (any key) and nothing is spent. With --local the
provider comes from your own ~/.pi/agent/models.json (linked, not copied), for a server of your
own such as halogen-flash-server.

--turns reads one file per prompt instead of all of them in one, so pi's cut point falls between
turns: the first file's codeword is then only in the summary, and with the cut on, the summary
request stops at that point (details.hotCompact.cutAt). --settings sets the pi-hot-compact block,
e.g. '{"summarize_kept": true}' for the whole-conversation summary to compare against.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORDS = ("amber basalt cobalt dune ember fjord garnet harbor indigo juniper kelp lagoon meadow nectar "
         "obsidian prairie quartz ridge saffron tundra umber valley willow xenon yarrow zephyr").split()
CODEWORDS = ["HERON-7741", "OTTER-2096", "LYNX-5318", "FINCH-8830", "MARTEN-1457", "CRANE-6602"]


def make_file(path: Path, index: int) -> str:
    rng = random.Random(index)
    word = CODEWORDS[index]
    lines = []
    for n in range(1, 521):
        lines.append(f"{n:04d} " + " ".join(rng.choice(WORDS) + str(rng.randrange(100)) for _ in range(9)))
    lines[259] = f"0260 The codeword of {path.name} is {word}. Remember it."
    path.write_text("\n".join(lines) + "\n")
    return word


class Rpc:
    def __init__(self, cmd: list[str], env: dict[str, str], cwd: Path):
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  env=env, cwd=cwd, text=True, bufsize=1)
        self.events: list[dict] = []
        self.err: list[str] = []
        self.cv = threading.Condition()
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        self.n = 0

    def _read(self):
        for line in self.p.stdout:
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            with self.cv:
                self.events.append(rec)
                self.cv.notify_all()

    def _read_err(self):
        for line in self.p.stderr:
            self.err.append(line.rstrip())

    def send(self, rec: dict) -> str:
        self.n += 1
        rec = {**rec, "id": f"c{self.n}"}
        self.p.stdin.write(json.dumps(rec) + "\n")
        self.p.stdin.flush()
        return rec["id"]

    def wait(self, pred, timeout: float):
        with self.cv:
            if not self.cv.wait_for(lambda: any(pred(e) for e in self.events), timeout):
                kinds = [e.get("type") + ":" + str(e.get("message", {}).get("role", "")) for e in self.events[-12:]]
                raise TimeoutError(f"no matching event; last events {kinds}; stderr tail:\n" + "\n".join(self.err[-15:]))
            return next(e for e in self.events if pred(e))

    def wait_after(self, mark: int, pred, timeout: float):
        with self.cv:
            if not self.cv.wait_for(lambda: any(pred(e) for e in self.events[mark:]), timeout):
                kinds = [e.get("type") for e in self.events[-12:]]
                raise TimeoutError(f"no matching event; last events {kinds}; stderr tail:\n" + "\n".join(self.err[-15:]))

    def prompt(self, text: str, timeout: float = float(os.environ.get("RPC_TIMEOUT", 900))) -> None:
        mark = len(self.events)
        cid = self.send({"type": "prompt", "message": text})
        r = self.wait(lambda e: e.get("id") == cid and e.get("type") == "response", 60)
        if not r.get("success"):
            raise RuntimeError(f"prompt refused: {r}")
        self.wait_after(mark, lambda e: e.get("type") == "agent_settled", timeout)

    def last_assistant_text(self) -> str:
        for e in reversed(self.events):
            if e.get("type") == "message_end" and e.get("message", {}).get("role") == "assistant":
                return "".join(b.get("text", "") for b in e["message"].get("content", []) if b.get("type") == "text")
        return ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("--thinking", default="high")
    ap.add_argument("--files", type=int, default=3)
    ap.add_argument("--mock")
    ap.add_argument("--local", action="store_true")
    ap.add_argument("--turns", action="store_true")
    ap.add_argument("--settings", default="{}")
    a = ap.parse_args()
    provider = a.model.split("/")[0]
    work = Path(tempfile.mkdtemp(prefix="paid-compact-"))
    agent, proj = work / "agent", work / "proj"
    agent.mkdir()
    proj.mkdir()
    store = Path.home() / ".pi/agent/models-store.json"
    if store.exists():
        (agent / "models-store.json").write_text(store.read_text())
    (agent / "settings.json").write_text(json.dumps({"pi-hot-compact": json.loads(a.settings)}))
    if a.local:
        (agent / "models.json").symlink_to(Path.home() / ".pi/agent/models.json")
    else:
        prov = {"apiKey": "mock"} if a.mock else {"apiKey": "!$HOME/.pi/agent/bin/opencode-key"}
        if a.mock:
            prov["baseUrl"] = a.mock
        (agent / "models.json").write_text(json.dumps({"providers": {provider: prov}}))
    words = [make_file(proj / f"file{chr(97 + i)}.txt", i) for i in range(a.files)]
    env = {**os.environ, "PI_CODING_AGENT_DIR": str(agent)}
    env.pop("OPENCODE_API_KEY", None) if a.mock else None
    cmd = ["pi", "--mode", "rpc", "--offline", "--no-extensions", "-e", str(ROOT / "extensions/index.ts"),
           "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--tools", "read",
           "--session-dir", str(work / "sess"), "--model", a.model, "--thinking", a.thinking]
    rpc = Rpc(cmd, env, proj)
    try:
        files = [f"file{chr(97 + i)}.txt" for i in range(a.files)]
        for names in ([[f] for f in files] if a.turns else [files]):
            rpc.prompt(f"Read each of these files completely with the read tool: {', '.join(names)}. Then reply with just: done.")
        print("session built; assistant said:", rpc.last_assistant_text().strip()[:80])
        cid = rpc.send({"type": "compact"})
        r = rpc.wait(lambda e: e.get("id") == cid and e.get("type") == "response", 900)
        data = r.get("data") or {}
        details = (data.get("details") or {})
        print("compact success:", r.get("success"), r.get("error", ""))
        print("tokensBefore:", data.get("tokensBefore"), "estimatedTokensAfter:", data.get("estimatedTokensAfter"))
        print("usage:", json.dumps(data.get("usage")))
        print("details:", json.dumps(details)[:800])
        hot = bool(details.get("hotCompact"))
        hc = details.get("hotCompact") or {}
        rpc.prompt("What was the codeword in each of the files? List them in order, one per line.")
        answer = rpc.last_assistant_text()
        print("answer:", answer.strip())
        missing = [w for w in words if w not in answer]
        cache = (data.get("usage") or {}).get("cacheRead")
        before = data.get("tokensBefore") or 0
        print()
        print(f"hot compaction taken : {hot}")
        print(f"cache read on summary: {cache} of ~{before} tokens before")
        if hot:
            print(f"summary request      : {hc.get('cachedTokens')} of {hc.get('promptTokens')} prompt tokens reused, "
                  f"{hc.get('summaryTokens', hc.get('completionTokens'))} summary + {hc.get('reasoningTokens', hc.get('reasoningChars'))} reasoning, "
                  f"{(hc.get('ms') or 0) / 1000:.1f} s")
            print("covered              : " + (f"up to pi's cut point, the first {hc['cutAt']} of {hc.get('capturedMessages')} captured messages"
                                                if "cutAt" in hc else f"the whole conversation ({hc.get('whole')})"))
        print(f"codewords recalled   : {len(words) - len(missing)}/{len(words)}" + (f" (missing {missing})" if missing else ""))
        fb = [l for l in rpc.err if "hot-compact" in l]
        print("extension stderr     :", fb[-3:] or "-")
        return 0 if (hot and not missing) else 1
    finally:
        rpc.p.terminate()


if __name__ == "__main__":
    sys.exit(main())
