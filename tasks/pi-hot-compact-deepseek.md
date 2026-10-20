# Task: DeepSeek (`requiresReasoningContentOnAssistantMessages`) on openai-completions

Spec: `TODO.md`, section 2. Rules: `tasks/common-rules.md`. Assumes the room task is merged, and mock_llm's DeepSeek usage option
(`prompt_cache_hit_tokens`) is in the submodule.

- `encode.ts`: take `{reasoning, requiresReasoningContentOnAssistantMessages, provider}` in the
  options; add `reasoning_content: ""` as pi-ai does (last key; byte order matters); reproduce the
  `opencode-go` signature rename. Drop the flag from `UNSUPPORTED_COMPAT`; `compatFlag`'s
  detection for DeepSeek URLs stays and is passed on.
- `cachedTokens`: also read `prompt_cache_hit_tokens` and Kimi's top-level `cached_tokens`, in
  pi-ai's order. Update `toUsage` if it needs them.
- `checkEncoding` (the run-time comparison with pi's next request) uses the same options.
- Tests: `encodeMessages` vs pi-ai's `convertMessages` for a model with
  `{provider: "opencode-go", reasoning: true, compat: {requiresReasoningContentOnAssistantMessages:
  true, thinkingFormat: "deepseek"}}` over assistant messages with and without thinking, with
  tool calls, with the `"reasoning"` signature, and with a non-reasoning model (no field);
  the cache-token readers; the extension test that previously expected the fallback now expects a
  hot compaction against mock_llm in its DeepSeek usage mode, with the reuse read from
  `prompt_cache_hit_tokens`.
- Profile `*deepseek*`: `reasoning: "inherit"` (its `thinkingLevelMap` has no `off`).

Not done by the loop: whether DeepSeek's proxy reports a replay as a cache hit.
