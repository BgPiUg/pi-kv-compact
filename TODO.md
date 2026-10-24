# TODO

Plan (2026-10-20): three `tools/loop.py` runs from kvota, `tasks/pi-hot-compact-{room,deepseek,anthropic}.md`,
after mock_llm (submodule `tests/mock_llm`) gains DeepSeek usage and `--engine anthropic`.
Tests use mock_llm; the live check is by hand at the end.

## Support DeepSeek and Haiku (the pi-workflow-research cloud judges and take models)

Both fall back to pi's compaction today. As pi-workflow-research runs them (pi 1.3.0, from
`~/.pi/agent/models-store.json`):

| Model | API | Window | maxTokens | Falls back because |
|---|---|---|---|---|
| `opencode-go/deepseek-v4.1-flash` | `openai-completions`, base `https://opencode.ai/inference/go/v1` | 1,000,000 | 384,000 | compat `requiresReasoningContentOnAssistantMessages` (and no room, below) |
| `opencode-go/claude-haiku-5-5` (also `opencode/`) | `anthropic-messages`, base `https://opencode.ai/inference/go` | 1,000,000 | 128,000 | `API anthropic-messages is not openai-completions` (and no room) |

pi-workflow-research leaves `reserveTokens` at pi's default (16,384) for both, by decision: the
fix for the room belongs here, not in their settings.

### 1. Room for the summary at pi's default reserve (both)

With `reserveTokens` 16,384, pi compacts once the context passes window − 16,384, so
`tokensBefore + max_tokens (16,384) + 1,024 > contextWindow` holds and the hot path returns
"no room in the context window for the summary" every time. The same holds for any model without
a `reserveTokens` override.

- Cap `max_tokens` at the room left (`contextWindow − tokensBefore − 1,024`) instead of falling
  back, and fall back only when that is below a floor: `min_tokens`, 12,288 (decided 2026-10-20). Summaries measured so far took
  1.2K–5.5K tokens; reasoning is the unknown, so record reasoning and summary tokens separately.
- `/hot-compact status` and the `threshold` warning should say what the cap will be, not only
  that `reserveTokens < max_tokens + 1,024`.

### 2. DeepSeek: reproduce `requiresReasoningContentOnAssistantMessages`

pi-ai's `convertMessages` (`api/openai-completions.js`, ~line 1049) does one thing with this
flag: an assistant message gets `reasoning_content: ""` when the model has `reasoning` and the
message has no `reasoning_content` yet. It is set after `tool_calls` and `reasoning_details`,
so it is the last key; key order changes the bytes and so the cache prefix.

- In `encode.ts`, take the flag (and `model.reasoning`) in the options and add the field in the
  same place. Then drop it from `UNSUPPORTED_COMPAT`.
- Also reproduce the opencode-go rename a few lines above it, which `encode.ts` does not have
  today: when `model.provider === "opencode-go"` and the first thinking block's signature is
  `"reasoning"`, pi-ai writes the text as `reasoning_content`. Without it every assistant
  message with thinking encodes differently from what pi sent.
- `cachedTokens` reads `prompt_tokens_details.cached_tokens` and llama.cpp's `timings.cache_n`.
  Read DeepSeek's `prompt_cache_hit_tokens` and Kimi's top-level `cached_tokens` too, in pi-ai's
  order (`api/openai-completions.js`, ~line 1167).
- Tests: compare `encodeMessages` with pi-ai's `convertMessages` for a model with
  `{provider: "opencode-go", reasoning: true, compat: {requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek"}}`,
  over assistant messages with and without thinking, with tool calls, and with the
  `"reasoning"` signature.
- Measure: DeepSeek's prefix cache is best-effort (64-token units) and opencode's proxy sits in
  front of it; check that a replay is reported as a cache hit at all before relying on it.

### 3. Haiku: an `anthropic-messages` path

A second encoder and request, chosen by `model.api`. What has to match pi-ai's
`api/anthropic-messages.js`:

- **Capture.** `before_provider_request` gives the Anthropic body (`system`, `tools`,
  `messages`, `thinking`, `max_tokens`, `stream`). Keep it as captured; replace only
  `max_tokens` and append messages.
- **Encode the messages since the capture** as pi-ai's `convertMessages` does: text and
  `thinking` blocks with their `signature` (or `redacted_thinking`), `tool_use` blocks, tool
  results gathered into one user message of `tool_result` blocks. Thinking blocks must survive
  unchanged: Anthropic rejects a tool-use turn whose thinking was altered.
- **Cache breakpoints.** pi-ai puts `cache_control` on the system prompt, the last tool and the
  last block of the last user message (~line 1219). The captured request's breakpoint already marks
  the prefix the server cached. Leave it where it is, add none on the appended messages (one
  read is all the summary needs, and there is a limit of 4), and check the reuse in
  `usage.cache_read_input_tokens`. The cache lives 5 minutes (1 hour with
  `cacheRetention: "long"` where the model supports it), so compact in the run that crossed
  the trigger, as now.
- **Keep thinking, tools and `tool_choice` as captured.** On Anthropic a change to any of them
  invalidates the cached messages. `forceAdaptiveThinking` models send
  `thinking: {type: "adaptive"}`; `reasoning: "off"` would cost the whole cache there, as on
  Halogen. Add a built-in profile for `*claude-*` that pins `reasoning: "inherit"`.
- **The instruction** goes last as user text. If the last appended message is the user's
  `tool_result` message, add it as a text block of that message rather than a second user turn.
- **Request.** `POST <baseUrl>/v1/messages` (check how pi-ai's Anthropic client joins it to
  `https://opencode.ai/inference/go`), with the auth `getApiKeyAndHeaders` returns, the
  captured `anthropic-version` and `anthropic-beta` headers, and `stream: true`.
- **Stream.** SSE events `message_start` (input usage, cache reads), `content_block_delta`
  (`thinking_delta`, `signature_delta`, `text_delta`), `message_delta` (`stop_reason`, output
  usage), `message_stop`. Accept only `stop_reason: "end_turn"`; `tool_use`, `max_tokens`,
  `refusal` or an empty text fall back, as for the other API.
- **Encoding check at run time.** Compare each encoding with the next request pi sends, as for
  openai-completions, and count a difference once.
- **Tests:** the encoder against pi-ai's Anthropic `convertMessages` (thinking with signatures,
  redacted thinking, tool use and results, images left out as now), the SSE parser on
  recorded streams, and the fallback reasons.

## Status (2026-10-24)

Sections 1–3 are implemented, tested against mock_llm (`--engine deepseek`, `--engine anthropic`) and
verified live with `tools/paid-compact-check.py` (a real pi session, three files read, a forced
`compact` over RPC, then a question only the summary can answer):

| Model | Tokens before | Cache read on the summary | Fresh input | Summary / reasoning tokens | Recalled |
|---|---|---|---|---|---|
| `opencode-go/deepseek-v4.1-flash` | 42,527 | 42,496 | 406 | 419 / 0 | 3 of 3 |
| `opencode-go/claude-haiku-5-5` | 75,740 | 75,734 | 586 | 572 / 260 | 3 of 3 |

No fallbacks, no encoder mismatches. Not yet seen live: a DeepSeek summary that reasons, a
compaction after a long thinking history, and a `pi-workflow-research` run on these models.

Open leftovers: Anthropic F2 (thinking from another model is replayed; unreachable, a model change
falls back); DeepSeek F1 (`compatFlag` treats an explicit `null` as false, where pi-ai treats it as
unset) and F3 (the encoder does not mirror pi-ai's cross-model thinking drop; also unreachable).

### How to verify (both)

A pi session on each model past its trigger, then `/hot-compact status`: the compaction is hot,
the reuse is near the context size, and a follow-up question that only the summary can answer
gets the right answer (the README's three-`read` check). Then a pi-workflow-research judge or
take on that model; none has compacted yet, so a forced `/compact` in a long session is the
practical test.
