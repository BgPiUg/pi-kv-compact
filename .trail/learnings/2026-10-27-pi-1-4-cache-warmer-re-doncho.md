---
title: pi 1.4 cache warmer re-sends fire before_provider_request
author: Doncho
date: 2026-10-27
branch: master
cost: { minutes: 5, tokens: 89847 }
touches:
  - README.md
  - extensions/commands.ts
  - extensions/index.ts
  - package-lock.json
  - package.json
  - tests/extension.test.ts
---

## Decided
- pi 1.4's CacheWarmer (core/cache-warmer.js) replays the last agent request with `maxTokens: 1` through the same request options, which include the agent loop's `onPayload` (agent-loop.js spreads `config` into streamFn's options; sdk.js `buildRequestOptions` keeps them). So every warm re-send fires `before_provider_request` with an agent payload.

## Tried and ruled out
- Budget-based Claude thinking (`budget_tokens` ≥ the hot `max_tokens`) is not a 400: pi sends the `interleaved-thinking-2025-05-14` beta on those models, which lets the budget exceed `max_tokens`, and the hot path replays the captured headers.

## Watch out
- The capture handler treats a warm re-send as a new request and clears `state.since`. In `cacheWarming: "idle"` a later `/compact` or the pre-prompt threshold compaction then summarizes without the final reply (reproduced: hot path succeeds, final reply absent). In the default `"streaming"` mode, a warm during a long tool run makes the next checkEncoding count a false mismatch.
- Warming only runs for models with a `promptCache` lifetime in pi's catalog (Claude), and only for replayable requests (`isReplayable`).
