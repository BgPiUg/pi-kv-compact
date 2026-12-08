# How it works

Pi's own compaction serializes the conversation to text (`[User]: …`, `[Assistant tool calls]: …`,
tool results cut to 2,000 characters, reasoning dropped) and sends it as one new message under a
different system prompt. The server has never seen that prompt, so it processes all of it, and the
summarizer sees a reduced copy of the session.

This extension replays the last request pi sent instead, appends the messages since then and a
summary instruction, and sends that. Everything before the appended messages is byte-identical to
what the server just processed, so it resumes from its cache: only the appended tokens are new,
and the model summarizes the full context it was working in, tool calls and reasoning included.

Everything else stays pi's: when to compact, the cut point, the kept tail (`keepRecentTokens`),
split turns, the compaction entry. Only the summary request changes.

## The cut point

Like pi's own summary, the hot one covers only the messages before pi's cut point. The replayed
request is cut there, the messages pi keeps word for word are left out, and the instruction says
they follow the summary. A split turn's prefix is summarized along with the rest, not on its own.
The cut is made only where pi's messages to summarize, encoded the way pi-ai encodes them, match
the captured request exactly; otherwise the summary covers the whole conversation, kept messages
included, as it did before. The `[hot-compact]` transcript line, expanded with Ctrl+O, says
which one happened, and why.

The cut request is a prefix of the one the server cached, so servers that reuse any matching
prefix (llama.cpp, DeepSeek, OpenAI) still serve it from the cache. Anthropic reads its cache at
breakpoints, and pi's breakpoint sits on the last message, which the cut would drop, so on
anthropic-messages the summary always covers the whole conversation. `summarize_kept: true` does
the same on every API.

## Retried failures

The summary uses pi's format, with one addition: it leaves out tool calls that were mistakes in
the call itself and that a later call did correctly (misnamed arguments, edit text that did not
match, a script with a syntax error), and keeps failures that are facts about the project
(failing tests, hangs, missing commands, abandoned approaches). Models such as Qwen 3.8 often
get a call wrong and fix it a try or two later; listing those attempts in the summary costs room
and invites the same mistakes. `drop_retried_failures: false` turns this off.

## How it stays exact

- `before_provider_request` gives the exact JSON body of each agent request; the last one is kept.
  Pi's own summarization requests do not reach this hook in pi 1.8.0: they call
  `agent.streamFunction` directly, without `onPayload`. The `PI_SUMMARIZER_SYSTEM` check is a
  defensive guard for a pi that routes them through the hook; on `anthropic-messages` it also
  checks the top-level `system` field, where the summarizer prompt would sit. If
  another extension later in the chain replaces the body, the extension keeps the body as it was
  when its own handler ran. A request whose messages equal the kept one's is a re-send, not a
  new turn, and is ignored. Pi's cache warmer sends one shortly before the prompt cache expires:
  the same request with a one-token cap. Taking it would drop the messages since the real request,
  and the summary would then leave out the last reply.
- Messages that end after it (`message_end`) are converted with pi's `convertToLlm` and encoded the
  way pi-ai encodes them for the API in use: `extensions/encode.ts` for openai-completions (default
  compat), `extensions/anthropic.ts` for anthropic-messages. The tests compare each encoding with
  pi-ai's own `convertMessages`, and at run time each encoding is compared with what pi actually
  sends next; a difference is counted and reported once (it costs cache reuse, not correctness).
  As pi-ai does, failed and aborted turns are left out and a tool call that got no result is
  answered with `No result provided`, since servers reject the request otherwise. On the Anthropic
  side the run-time comparison ignores `cache_control`, since pi moves its breakpoint every turn
  and the two would differ in a place this extension deliberately does not write.
- `tool_choice` is removed: on Halogen `"none"` drops the tools from the rendered prompt.
- The DeepSeek `reasoning_content` field and the `opencode-go` signature rename are reproduced in
  the same place and the same order pi-ai writes them, because the key order is part of the bytes
  the server cached. See [DeepSeek](configuration.md#deepseek).
- The reuse is read wherever the provider puts it, in pi-ai's order: `usage.prompt_tokens_details.cached_tokens`
  (OpenAI, OpenRouter, and the opencode DeepSeek proxy), `usage.prompt_cache_hit_tokens` (DeepSeek's
  own field), `usage.cached_tokens` (Kimi), and last `timings.cache_n` (llama.cpp, which reports it
  outside `usage` entirely). A zero an earlier reader reported stays a zero. On `anthropic-messages`
  it is `usage.cache_read_input_tokens`, with `cache_creation_input_tokens` reported alongside so a
  write is visible rather than hidden inside the prompt count.
- The headers pi sent with the captured request (`before_provider_headers`) are reused, so routing
  headers such as session affinity send the summary to the same server slot. Headers of other
  requests (pi's own summaries, another extension's) are not, and the model's credentials are
  resolved afresh and win over captured ones: captured credential headers (`authorization`,
  `proxy-authorization`, `cookie`, `x-api-key`, `api-key`, `x-goog-api-key`) are never replayed.
  With several llama.cpp slots and no affinity, the request can land on a slot without the cache.
  The summary request does not follow redirects: a 3xx is a failed summary, so the conversation
  and its headers cannot be re-sent to another origin. On `anthropic-messages` the fresh key goes
  out as a bare `x-api-key` rather than a bearer token, and the captured `anthropic-version` is
  kept: the cached prefix was written under it. An `anthropic-beta` set in the provider's own headers is
  replayed too; pi-ai's own betas arrive in the captured payload as `betas`, and the replay sends
  them as the `anthropic-beta` header rather than as a body field.
- Pi carries file lists over only from its own summaries, so the extension merges the previous
  compaction's `readFiles`/`modifiedFiles` itself and appends them as pi does.
