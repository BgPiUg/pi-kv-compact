# pi-hot-compact

Compaction summaries for [pi](https://pi.dev/) that reuse the conversation's KV cache.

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

The summary uses pi's format, with one addition: it leaves out tool calls that were mistakes in
the call itself and that a later call did correctly (misnamed arguments, edit text that did not
match, a script with a syntax error), and keeps failures that are facts about the project
(failing tests, hangs, missing commands, abandoned approaches). Models such as Qwen 3.8 often
get a call wrong and fix it a try or two later; listing those attempts in the summary costs room
and invites the same mistakes. `drop_retried_failures: false` turns this off.

## Supported APIs

| `model.api` | | |
|---|---|---|
| `openai-completions` | yes | Halogen, llama.cpp, the opencode Go proxy (DeepSeek), OpenRouter, Kimi — anything speaking the Chat Completions wire shape |
| `anthropic-messages` | yes | Anthropic and the proxies that mirror it (opencode `claude-*`); see [Anthropic](#anthropic) |
| anything else | no | falls back to pi's compaction, naming the API |

## Measured

Three `read` turns (PRD.md, two pi docs), then a compaction, then a question only the summary can
answer (2026-10-16):

| Server | Context | Prompt tokens reused | Summary | Time |
|---|---|---|---|---|
| Halogen 0.18.3, Qwen 3.8 Flash Next | 28,051 | 28,029 of 28,288 (99%) | 1,161 tokens | 30 s |
| llama.cpp, Spark X2.5 4B Q8_0 (n5-pro) | 30,620 | 30,619 of 30,873 (99%) | 1,294 tokens | 92 s |

Both answered the follow-up correctly from the compacted context.

Pi's default compaction on the same Spark session took about 70 s: its summary request had only
1,379 input tokens, because every tool result is cut to 2,000 characters, so the summarizer saw the
first 2,000 characters of PRD.md. At this size generation dominates both, and the hot path is not
faster; what it buys is a summary of the full context. It should also win on time in long sessions,
where pi's re-serialized text (hundreds of tool calls and results) has to be processed from
scratch, but that is not measured yet.

The summary stopping at pi's cut point, against the whole conversation (`summarize_kept: true`), on
Halogen with Qwen 3.8 Flash Next, thinking low (2026-10-27). Each session is three turns that read
one ~13K-token file each, followed by a compaction (about 62K tokens before it) and a question about
the codeword in each file:

| Summary covers | Prompt tokens reused | Summary + reasoning | Time | Codewords recalled |
|---|---|---|---|---|
| Up to pi's cut point (8 of 14 messages) | 41,443 of 41,877 (99.0%) | 260 + 149 tokens | 12.0 s | 3/3 |
| The whole conversation | 61,779 of 62,191 (99.3%) | 392 + 186 tokens | 16.4 s | 3/3 |

The cut request is a prefix of the one Halogen cached, so only the instruction was new in both
runs, about 430 tokens. Pi cut in the middle of the second turn, so the first two files' codewords
were only in the summary. pi kept about 12K tokens either way. To repeat it:
`tools/paid-compact-check.py halogen-flash-server/halogen-qwen3.8-flash-next --local --turns
--files 3 --thinking low`, and again with `--settings '{"summarize_kept": true}'`.

## Install

```sh
pi install npm:pi-kv-compact    # into your pi profile
pi -e npm:pi-kv-compact         # or just this run
```

From a checkout, `pi install ./`. The npm package is `pi-kv-compact`; the project, the
`/hot-compact` command and the `pi-hot-compact` settings block keep their name.

Then set the trigger with pi's own per-model override (or `/hot-compact threshold 75%`).
`reserveTokens` is what pi keeps free, so 25% of a 524,288 window compacts at 75%, leaving room to
write the summary:

```json
{
  "compaction": {
    "modelOverrides": {
      "halogen-flash-server/halogen-qwen3.8-flash-next": { "reserveTokens": 131072 }
    }
  }
}
```

Don't run it together with another extension that writes compaction summaries
(`session_before_compact`), such as pi-ultra-compact: pi runs every handler, so each makes its
own summary request, and the last one to return a summary wins.

## Settings

Under `"pi-hot-compact"` in the global `~/.pi/agent/settings.json` (a project `.pi/settings.json`
is not read for this block):

| Setting | Default | |
|---|---|---|
| `enabled` | `true` | `false` leaves every compaction to pi |
| `reasoning` | `"inherit"` | `"off"` disables reasoning for the summary request. Faster, but it can cost the cache: on Halogen it changes the prompt from token 32 on (nothing reused); on llama.cpp it changes only the generation prefix (all reused). See below for how it is switched off |
| `max_tokens` | `16384` | Cap for reasoning plus summary, and no more than the model's own `maxTokens` or the room the window leaves (see below). A summary that hits it is discarded and pi's compaction runs |
| `min_tokens` | `12288` | The least room the window must leave the summary for the hot path to run at all; below it pi's compaction runs. A whole number, or `0` for no floor |
| `drop_retried_failures` | `true` | Ask the summary to leave out call mistakes that were retried successfully, and keep real failures |
| `summarize_kept` | `false` | `true` summarizes the whole conversation, the messages pi keeps included, instead of stopping at pi's cut point. anthropic-messages always does |
| `models` | | Per-model values of the settings above, keyed by `<provider>/<model id>` or a glob on it (`*`, `?`, case-insensitive) |

The right values depend on the model and the server, so they resolve per model, each one
separately, in this order (later wins):

1. the defaults above;
2. the first built-in profile (`extensions/profiles.ts`) whose glob matches the model;
3. the settings at the top of the block;
4. the block's `models` entry for the model: its exact key, else the first glob that matches.

```json
{
  "pi-hot-compact": {
    "models": {
      "llamacpp-n5/*": { "reasoning": "off", "max_tokens": 8192 },
      "halogen-flash-server/halogen-qwen3.8-flash-next": { "max_tokens": 24576 }
    }
  }
}
```

Built-in profiles, from measurements:

| Model | `reasoning` | `max_tokens` | Why |
|---|---|---|---|
| `*qwen3.8-flash-next*` | `inherit` | 16384 | Halogen 0.18.3 re-renders the prompt for any change to `thinking` or `reasoning_effort` (also from `medium` to `low` or `high`), and nothing is reused. Summaries of 236K–293K-token sessions took 2.0K–2.8K tokens |
| `*Spark_X2.5_4B*` | `off` | 8192 | llama.cpp keeps the whole cache with reasoning off: a 235K-token session took a 2.3K-token summary in 5 min. With reasoning on (`medium`) one of four summaries ran past 16,384 tokens; the others took 2.8K–5.5K tokens and 6–12 min |
| `*claude-*` | `inherit` | 16384 (default) | Anthropic's prompt cache is keyed on the whole rendered prompt, so `thinking`, `tools` and `tool_choice` must come back exactly as pi sent them and only `max_tokens` is replaced. The cache lives 5 minutes (an hour where pi sends `cacheRetention: "long"`); `reasoning: "off"` would rewrite that prefix, so it falls back |
| `*deepseek*` | `inherit` | 16384 (default) | DeepSeek's own `thinkingLevelMap` has no `off`, and the replay has to carry `reasoning_content` on every assistant turn, so the profile pins only `reasoning` and leaves the cap at the default. The opencode Go proxy reports reuse in whole 128-token blocks (samples 2026-10-22) |

`"off"` switches reasoning off in the dialect pi used for the request (`thinking`,
`reasoning_effort`, `enable_thinking`, `chat_template_kwargs`, `reasoning`). On llama.cpp it also
sets `chat_template_kwargs.enable_thinking: false`, whatever pi sent: llama.cpp hands
`reasoning_effort` to the chat template, and only some templates honor `"none"` (Spark X2.5 does;
Ornith 1.5 still reasoned, about half as much). The server is recognized by its model list
(`GET <baseUrl>/models` says `owned_by: "llamacpp"`), asked once per base URL and model; other
servers do not get the field, since a strict one may reject it. The compaction details record the
answer and why (`llamaCpp`, `llamaCppReason`: the model's `owned_by`, an HTTP error, a list that
took over 5 s, ...).

Whether reasoning `"off"` keeps the cache on llama.cpp depends on the chat template, and the
server's `--reasoning-preserve` (or `preserve_thinking: true` in `chat-template-kwargs`) can decide
it. Laguna S 2.1's template drops every earlier `<think>` block from the prompt when thinking is
off unless `preserve_thinking` is set: without the flag a 27K-token summary reused 8% of the
prompt, with it 98.6%. Measured on llama.cpp build 10819 (2026-10-16, ms-s1-max):

| Model, reasoning `off` | Context | Prompt tokens reused | Summary |
|---|---|---|---|
| Ornith 1.5 35B-A3B (`reasoning_effort: "none"` alone still reasons) | 27,567 | 27,568 of 27,959 (98.6%) | 526 tokens, 11 s |
| Laguna S 2.1 Q5_K_XL, no draft, `--reasoning-preserve` | 26,592 | 26,591 of 26,976 (98.6%) | 201 tokens, 10 s |
| Laguna S 2.1, as above, a 235K-token pi session (117K Laguna tokens) | 116,758 | 116,757 of 117,142 (99.7%) | 1,540 tokens, 98 s |
| Laguna S 2.1, the same session, pi's own compaction (not hot, for comparison) | 116,758 | 0 of 73,146 | 2,306 tokens, 251 s |

Laguna's summaries were short and listed steps rather than content (the small session's
summary did not name the product it had read about). Its DFlash draft does not load on upstream
llama.cpp yet (`wrong number of tensors; expected 76, got 69`); Poolside's `laguna` fork does.

`reasoning` has no levels: changing only the effort costs the cache on Halogen just as `off`
does, and buys nothing over `off` where the cache survives.

`/hot-compact status` shows the values for the current model and where each one comes from.

### Room for the summary

Pi compacts once the context passes `contextWindow − reserveTokens`, so the summary has to be
written in whatever the window still has over the conversation. The request is capped at that
room rather than falling back when it is tight:

```
max_tokens = min(max_tokens, model.maxTokens, contextWindow − tokens before − 1024)
```

The 1,024 is what pi keeps free over the summary itself. A small cap is a choice and no room is
a wall, so the fallback rests on the room alone: under `min_tokens` the hot path stands down and
pi's own compaction runs.

At pi's default reserve (16,384) the room at the trigger is at most 15,360, under the default
`max_tokens` of 16,384, so a compaction there is always capped — and with the default
`min_tokens` of 12,288 one that lands exactly on the trigger never falls back for room. Only the
overshoot can. The floor is what it has to stay inside: 15,360 − 12,288 = 3,072, so a turn that
crosses the trigger by more than about 3K tokens leaves less than `min_tokens` and pi's
compaction runs instead. Raise `min_tokens` to insist on more room — above 15,360 it refuses even
an exact-trigger compaction, and `threshold` says so — lower it to take a hot compaction on less,
or set it to `0` to drop the floor and take whatever room the window leaves, down to the last
token. A window that leaves nothing is still a fallback: a cap of 0 is not a request a server
accepts, so the hot path stands down rather than send one.

`/hot-compact status` and `/hot-compact threshold` both say what the cap will be — at the
current context size, and at the trigger — and `threshold` warns when the room at the trigger is
under the floor, with a percentage that would leave room.

The two halves of that cap are recorded separately, because the summary is measured (1.2K–5.5K
tokens in the runs so far) and the reasoning is not. A hot compaction's `details.hotCompact`
carries `summaryTokens` and `reasoningTokens` where the server reports
`usage.completion_tokens_details.reasoning_tokens`, and `reasoningChars` always — the characters
this extension counted, which is the only reasoning figure a server that reports no token count
gives. `state.last`, `status` and the session statistics show the two apart, labelled with which
one they rest on.

### DeepSeek

`opencode-go/deepseek-v4.1-flash` carries `requiresReasoningContentOnAssistantMessages` in its own
`compat`, and the direct `deepseek` provider gets it from pi-ai's detection; either way the hot
path handles the compaction. The flag does one thing in pi-ai, and the encoder does the
same: an assistant message that has no `reasoning_content` of its own gets `reasoning_content: ""`,
written **last** — after `tool_calls` and `reasoning_details` — because the key order is part of
the bytes the server cached (`openai-completions.js:1049`). Two shapes come out of the samples:

```
{"role":"assistant","content":null,"tool_calls":[…],"reasoning_content":""}   a tool-call turn
{"role":"assistant","content":"…","reasoning_content":"…the thinking…"}       an answer with thinking
```

The second is the other half of the picture: `opencode-go` hands thinking back under the field name
`reasoning` and expects it as `reasoning_content` on the replay, so pi-ai renames a first thinking
block's `"reasoning"` signature to `reasoning_content` (`:1006`) and the encoder renames it too.
The rename keys on the provider, not on the flag: a `deepseek` provider keeps the `reasoning` field
its signature names and adds the empty `reasoning_content` after it.

pi-ai detects the flag itself for a `deepseek` provider or a `deepseek.com` URL when the model sets
no `compat` of its own; the extension reads it the same way, and the model's own `compat` value wins
over the detected one either way.

The proxy reports prefix reuse in whole 128-token blocks — 1,280 of a 1,343-token prompt on an exact
replay in the samples — and reports it as `usage.prompt_tokens_details.cached_tokens`, the first of
the readers. A replay is a cache hit through it, so the hot path is worth running there.

### Anthropic

`anthropic-messages` is a different wire shape and a different cache, and both are the reason the
path is written separately rather than as a variant of the OpenAI one (`extensions/anthropic.ts`).

Anthropic caches what the request *marks*. A `cache_control: {"type": "ephemeral"}` on a block ends
a breakpoint, and only the prefix up to a breakpoint is ever written or read back; a long shared
prefix that was never marked is worth nothing. Pi marks three places — the tools, the system prompt
and the last block of the newest message — and moves that last one forward every turn. So:

- **the cache lives five minutes** (one hour where pi sends `cacheRetention: "long"`). The summary
  has to go out while it is warm, which is what compaction right after a turn does; a summary sent
  from a later process reads nothing and pays the full write rate for the prefix.
- **nothing in the captured request is touched but `max_tokens`**, and no `cache_control` is added.
  `thinking`, `tools`, `tool_choice`, `system`, `output_config` come back exactly as pi sent them.
  A change in any of them re-renders the prompt from that segment on and the reuse is gone, which
  is why `reasoning: "off"` falls back here instead of rewriting `thinking`.
- **reuse is read from `usage.cache_read_input_tokens`**, and `cache_creation_input_tokens` is
  reported next to it in the status line, because on this API a miss costs more than the tokens: a
  5-minute write is 1.25× the input rate and a 1-hour write 2×, priced the way pi-ai's
  `calculateCost` prices them.
- **the instruction rides in the last appended user message** when there is one. Anthropic requires a
  `tool_result` to sit immediately after its `tool_use`, so a summary instruction that starts a
  second user turn right after a tool round is a request the server rejects; the text is appended as
  a block to the turn that is already there.
- **only `stop_reason: "end_turn"` is accepted.** `max_tokens` cut the summary short, `refusal` is
  the model declining, `tool_use` is the model reaching for a tool, and a stream that never sent one
  is what pi-ai itself rejects.

The built-in `*claude-*` profile sets `reasoning: "inherit"` for these reasons. `reasoning: "off"`
never changes `thinking` on this API: it falls back and says so.

## Commands

```
/hot-compact [status]        state, settings and this session's compaction statistics
/hot-compact threshold       when pi compacts with the current model, and the cap the summary gets there
/hot-compact threshold 75%   compact at 75% of the context window (saved in settings.json)
/hot-compact help            this list
```

`status` shows the settings, the cap the summary gets at the current context size, the captured
request, the encoder checks, and statistics read from the session file, so they cover earlier
`pi -p` runs of the same session too: how many compactions were hot, by pi or by another
extension; for hot ones the average size before and after, the share of prompt tokens the server
reused, the reasoning they took, and the time; for pi's own the prompt sizes; and why the hot
path fell back (each fallback is recorded as a `hot-compact-fallback` session entry, which is
not sent to the model).

The transcript shows both kinds of entry next to pi's own `[compaction]` line, which shows only
the size before. A `[hot-compact]` line follows a hot compaction once pi has saved it, with the
summary and reasoning tokens, the share of the prompt the server reused, and the time. A
`[hot-compact fell back]` line gives the reason for a fallback. Expanding tool output (Ctrl+O)
shows more detail: the uncached prefill, the cap, and the encoder checks. On resume, pi draws the
compaction above the messages it kept, so the `[hot-compact]` line appears after those messages,
not right beside `[compaction]`.

`threshold` resolves pi's `reserveTokens` the way pi does (a project `.pi/settings.json` over the
global one, a model override over the ordinary setting, then pi's default 16,384) and shows the
context size above which pi compacts. `threshold 75%` (also `75` or `0.75`) writes
`compaction.modelOverrides["<provider>/<model>"].reserveTokens` in the global settings.json,
keeping the rest of the file, and says if a project setting still wins. Pi reads its settings at
start, so `/reload` applies the change to the running session; new pi processes use it. It gives
the cap the summary will get at the trigger, and warns when the room there is under `min_tokens`,
where the hot path stands down and pi's compaction runs instead.

## When it falls back to pi's compaction

It returns nothing, and pi compacts as usual, when:

- the compaction is overflow recovery (the context no longer fits, so neither would the replay);
- no request was captured in this process since the session started, last compacted or moved in
  the session tree (`/tree`): a fresh `pi -p` that compacts before its first request, or a second
  compaction with no request in between. Pi also checks after each run, in the same process, so a session normally compacts at the end
  of the run that crossed the trigger, while the cache is warm;
- the captured request belongs to another session in this process (a subagent's);
- the model or its provider changed since the captured request, or its API is neither
  `openai-completions` nor `anthropic-messages`;
- `reasoning: "off"` is set on an `anthropic-messages` model: turning thinking off there means
  rewriting the captured `thinking` block, and the cache is keyed on the whole rendered prompt,
  so the reuse this path exists for would be gone;
- pi added a system message since the captured request (tools were added or removed, for example by
  an MCP server connecting): the captured request's tools and prompt start no longer apply;
- the model's `compat` sets a flag that changes the encoding and is not reproduced
  (`requiresThinkingAsText`, `requiresAssistantAfterToolResult`, `requiresToolResultName`, and
  `supportsOpenAIGrammarTools`, which makes pi send `type:"custom"` tool calls; on
  `anthropic-messages`, `supportsMidConvoEffort`, `supportsMidConvoSystemMessages` and
  `supportsMidConvoToolChanges`, each of which puts markers in the transcript that this extension
  cannot place back where pi puts them);
- the credential is a Claude Code OAuth token (`sk-ant-oat…`), which pi-ai pairs with a tool-name
  rewrite (`toClaudeCodeName`) that a raw replay would not carry;
- the window leaves the summary less than `min_tokens` of room over the context (at pi's default
  reserve, a turn that crosses the trigger by more than about 3K tokens), or leaves it nothing at
  all with the floor dropped;
- a message since the captured request cannot be encoded (an image in a tool result, structured
  reasoning details, a user image pi would not send because the model takes no images or
  `images.blockImages` is on);
- the summary request fails, sends nothing for pi's `httpIdleTimeoutMs` (300 s unless set; 0 or
  `"disabled"` turns it off; llama.cpp's keep-alive comments, every 30 s while it processes the
  prompt, count as data), calls a tool, hits its cap (the reason names it), ends without
  `finish_reason: "stop"` (or `"end"`, which pi-ai takes as a stop too; cut off, or stopped by a
  content filter) or comes back empty. On `anthropic-messages` the same rules read the API's own
  fields: only `end_turn` is a stop, and a stream with no `stop_reason` is a fallback;
- anything else goes wrong (an unexpected error).

Each fallback says why, in the UI or on stderr in `pi -p`.

## How it stays exact

- `before_provider_request` gives the exact JSON body of each agent request; the last one is kept.
  Pi's own summarization requests do not reach this hook in pi 1.4.0: they call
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
  the server cached. See [DeepSeek](#deepseek).
- The reuse is read wherever the provider puts it, in pi-ai's order: `usage.prompt_tokens_details.cached_tokens`
  (OpenAI, OpenRouter, and the opencode DeepSeek proxy), `usage.prompt_cache_hit_tokens` (DeepSeek's
  own field), `usage.cached_tokens` (Kimi), and last `timings.cache_n` (llama.cpp, which reports it
  outside `usage` entirely). A zero an earlier reader reported stays a zero. On `anthropic-messages`
  it is `usage.cache_read_input_tokens`, with `cache_creation_input_tokens` reported alongside so a
  write is visible rather than hidden inside the prompt count.
- The headers pi sent with the captured request (`before_provider_headers`) are reused, so routing
  headers such as session affinity send the summary to the same server slot. Headers of other
  requests (pi's own summaries, another extension's) are not, and the model's credentials are
  resolved afresh and win over captured ones. With several llama.cpp slots and no affinity, the
  request can land on a slot without the cache. On `anthropic-messages` the fresh key goes out as a
  bare `x-api-key` rather than a bearer token, and the captured `anthropic-version` is kept: the
  cached prefix was written under it. An `anthropic-beta` set in the provider's own headers is
  replayed too; one that pi-ai derives inside the SDK never reaches `before_provider_headers`, so
  the replay lacks it and a model that needs it falls back with "summary request failed".
- Pi carries file lists over only from its own summaries, so the extension merges the previous
  compaction's `readFiles`/`modifiedFiles` itself and appends them as pi does.

## Development

```sh
npm install --ignore-scripts   # pi 1.4.0 as a dev dependency, for convertToLlm and the reference encoder
npm test                       # node --test, Node 24 (TypeScript type stripping)
make help                      # the other targets: link to the installed pi, compact-check, pack, publish, clean
```

The mock server is the `tests/mock_llm` submodule: `git submodule update --init` if
`tests/mock.ts` says it is missing. Start it with `startMock(args)` and stop it in the test's
`after()`; `--engine` picks the personality (`llama`, `halogen`, `deepseek`, `anthropic`).

To check the Anthropic path by hand against the mock, warm a prefix and replay it with one message
appended, the way the summary request does:

```sh
cd tests/mock_llm && python3 -m mock_llm --port 8899 --engine anthropic --model claude-haiku-5-5 &
curl -s localhost:8899/v1/messages -H 'content-type: application/json' -d '{
  "model":"claude-haiku-5-5","max_tokens":8192,"stream":true,
  "system":[{"type":"text","text":"You are a coding agent.","cache_control":{"type":"ephemeral"}}],
  "messages":[{"role":"user","content":[{"type":"text","text":"Count the lines in a.txt.","cache_control":{"type":"ephemeral"}}]}]}' > /dev/null
curl -s localhost:8899/v1/messages -H 'content-type: application/json' -d '{
  "model":"claude-haiku-5-5","max_tokens":8192,"stream":true,
  "system":[{"type":"text","text":"You are a coding agent.","cache_control":{"type":"ephemeral"}}],
  "messages":[{"role":"user","content":[{"type":"text","text":"Count the lines in a.txt.","cache_control":{"type":"ephemeral"}}]},
             {"role":"assistant","content":[{"type":"text","text":"2 lines"}]},
             {"role":"user","content":"Summarize the above."}]}' > /dev/null
curl -s localhost:8899/__mock/requests | python3 -c 'import json,sys
for r in json.load(sys.stdin)[-2:]: print(r["cache"])'
kill %1
```

The second request reports `cachedTokens` equal to what the first wrote and `createdTokens` 0, the
same split as the recorded samples. Note the mock renders `max_tokens` as part of the prompt, so a
summary request with a *different* cap reads nothing back; real Anthropic keys the cache on the
prompt prefix and not on `max_tokens`. The tests keep the cap equal to the captured value so the
settings segment is unchanged.

Against the real service, `/hot-compact status` after a compaction shows the reuse; the check that
nothing diverged is the `encoder checks` line, which should read `N matched, 0 differed`.
