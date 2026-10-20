# Task: an `anthropic-messages` path (Haiku, `opencode-go/claude-haiku-5-5`)

Spec: `TODO.md`, section 3. Rules: `tasks/common-rules.md`. Assumes the room task is merged, and mock_llm's `--engine anthropic`
(`/v1/messages`) is in the submodule.
Keep the openai-completions code path untouched in behaviour; share only what is really common
(fallBack, settings, file operations, the instruction) and choose the path by `model.api`.

- New `extensions/anthropic.ts`: the encoder (`convertMessages` of
  `pi-ai/api/anthropic-messages.js`), body builder, SSE parser, URL/headers. Everything in the
  TODO's bullets: capture as is, only `max_tokens` replaced and messages appended; thinking blocks
  with signatures / `redacted_thinking` unchanged; tool results gathered into one user message; the
  instruction as a text block of a trailing `tool_result` user message, else a user message; no new
  `cache_control`; thinking, tools and `tool_choice` as captured; `stream: true`.
- Profile for `*claude-*`: `reasoning: "inherit"`. The `off` setting on this API falls back
  with a reason, it never changes `thinking`.
- Parse `message_start`, `content_block_delta` (text, thinking, signature), `message_delta`,
  `message_stop`, `error` events and ping; accept only `stop_reason: "end_turn"`. Cache reads from
  `usage.cache_read_input_tokens` (add `cache_creation_input_tokens` to the status text).
- Run-time encoding check against the next payload pi sends, as for the other API.
- Tests: encoder vs pi-ai's Anthropic `convertMessages` (thinking with signatures, redacted,
  tool use and results, images left out as now); the SSE parser on mock_llm's anthropic streams and on its recorded opencode samples
  (`tests/mock_llm/tests/fixtures/opencode/haiku/`); every fallback reason; an end-to-end
  `hotCompact` against mock_llm `--engine anthropic`, with the reuse from
  `cache_read_input_tokens`.
- README: supported APIs table, the 5-minute cache note, and the verification recipe.

Not done by the loop: a live run against opencode-go.
