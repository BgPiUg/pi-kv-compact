# Task: room for the summary at pi's default reserve

Spec: `TODO.md`, "Support DeepSeek and Haiku", section 1. Rules: `tasks/common-rules.md`.

- Replace the "no room in the context window" fallback in `hotCompactOrFail` by a cap:
  `max_tokens = min(settings, model.maxTokens, contextWindow - tokensBefore - 1024)`; fall back
  only below a floor: a setting `min_tokens`, default **12,288**, in `ModelSettings`, profiles and
  `/hot-compact`'s help/status like the existing ones. At pi's default reserve (16,384) the room
  at the trigger is at most 15,360, so this falls back when the crossing turn overshoots by
  more than ~3K tokens; say so in the README.
- Record reasoning and summary tokens separately in `details.hotCompact` and in `state.last`
  (`reasoningChars` is counted already; use `usage.completion_tokens_details.reasoning_tokens`
  when present, else the character count, labelled as such).
- `status` and `threshold` say what the cap will be at the current context size, not only that
  `reserveTokens < max_tokens + 1024`. Update `describeThreshold` in `commands.ts`.
- A summary that hits the cap still falls back (finish_reason length), with the cap in the reason.
- Tests (against mock_llm where a request is sent): pi's default reserve (16,384) with a 1M window at the trigger gives a capped hot
  compaction; a window with less room than the floor falls back with that reason; the cap never
  exceeds `model.maxTokens`; status/threshold text.

Done: `npm test` passes; the three-`read` check from the README is untouched.
