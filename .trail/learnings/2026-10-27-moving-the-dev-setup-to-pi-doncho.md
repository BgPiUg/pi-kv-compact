---
title: Moving the dev setup to pi 1.4.0
author: Doncho
date: 2026-10-27
branch: master
cost: { minutes: 10, tokens: 75728 }
touches:
  - README.md
  - extensions/anthropic.ts
  - extensions/encode.ts
  - package-lock.json
  - package.json
  - tasks/common-rules.md
  - Makefile
  - tools/paid-compact-check.py
  - tests/encode.test.ts
---

## Decided
- package.json pins pi-coding-agent and pi-tui at 1.4.0; the encoders mirror pi-ai 1.4.0.
- `make link` points all five `node_modules/@earendil-works/*` packages at one installed release (`~/.pi/agent/install/releases/<current-version>`), so pi-ai matches pi-coding-agent.

## Tried and ruled out
- Linking pi-ai and pi-telemetry to `~/.pi/agent/npm`: that holds pi-ai 0.99.1, so the tests checked the encoder against an older pi-ai than the pi they ran with, and the 0.99.1 → 1.4.0 changes went unnoticed.

## Watch out
- pi-ai 1.4.0 openai-completions sends `(no tool output)` for a whitespace-only tool result (`textResult.trim().length > 0`); 0.99.1 sent the spaces. `encodeToolResult` follows 1.4.0. The generated-transcript tests in tests/encode.test.ts caught it once pi-ai was 1.4.0.
- 1.4.0 also changed how tool additions in mid-conversation system messages and Anthropic error-result images are encoded; both encoders already fall back on those, so no change was needed.
- When bumping pi, check every package's real version (`readlink` + package.json), not just pi-coding-agent's.
