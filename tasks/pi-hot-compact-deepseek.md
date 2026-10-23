# Task: DeepSeek (`requiresReasoningContentOnAssistantMessages`) on openai-completions

Spec: `TODO.md`, section 2. Rules: `tasks/common-rules.md`. Assumes the room task is merged, and that the submodule's mock_llm has `--engine deepseek` (answers
as DeepSeek does through opencode Go; real samples in `tests/mock_llm/tests/fixtures/opencode/deepseek/`).

- `encode.ts`: take `{reasoning, requiresReasoningContentOnAssistantMessages, provider}` in the
  options; add `reasoning_content: ""` as pi-ai does (last key; byte order matters); reproduce the
  `opencode-go` signature rename. Drop the flag from `UNSUPPORTED_COMPAT`; `compatFlag`'s
  detection for DeepSeek URLs stays and is passed on.
- `cachedTokens`: also read `prompt_cache_hit_tokens` and Kimi's top-level `cached_tokens`, in
  pi-ai's order. The opencode DeepSeek samples report reuse as `usage.prompt_tokens_details.cached_tokens`
  (128-token blocks), which is the first reader; the other two stay for other providers. Update `toUsage` if it needs them.
- `checkEncoding` (the run-time comparison with pi's next request) uses the same options.
- Tests: `encodeMessages` vs pi-ai's `convertMessages` for a model with
  `{provider: "opencode-go", reasoning: true, compat: {requiresReasoningContentOnAssistantMessages:
  true, thinkingFormat: "deepseek"}}` over assistant messages with and without thinking, with
  tool calls, with the `"reasoning"` signature, and with a non-reasoning model (no field);
  the cache-token readers; the extension test that previously expected the fallback now expects a
  hot compaction against `mock_llm --engine deepseek`, with the reuse read from
  `prompt_tokens_details.cached_tokens`.
- Profile `*deepseek*`: `reasoning: "inherit"` (its `thinkingLevelMap` has no `off`).

Answered by the samples: the proxy does report a replay as a cache hit (1,280 of 1,343 tokens).

Also fix the room leftovers (`.loop/20261020-192714-room/ledger.md`):
- F7: `min_tokens 0` with room 0 sends a request with cap 0; fall back when `maxTokens <= 0`, with a test.
- F8: `tests/extension.test.ts` still has an alternation accepting both number spellings; make it exact.
- F9: `commands.ts` advises "lower min_tokens" when it is already 0.
- F10: a negative cap can be displayed (`describeThreshold`/`describeCap`); clamp it.
- F11: README says "never falls back for room", true only at the default `min_tokens`.
