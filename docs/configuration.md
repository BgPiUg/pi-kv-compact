# Configuration

The settings and their defaults are in the [README](../README.md#settings). They live under
`"pi-hot-compact"` in the global `~/.pi/agent/settings.json`; a project `.pi/settings.json` is
not read for this block.

## How settings resolve

The right values depend on the model and the server, so they resolve per model, each one
separately, in this order (later wins):

1. the defaults;
2. the first built-in profile (`extensions/profiles.ts`) whose glob matches the model;
3. the settings at the top of the block;
4. the block's `models` entry for the model: its exact key, else the first glob that matches.

`/hot-compact status` shows the values for the current model and where each one comes from.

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

## Built-in profiles

From measurements:

| Model | `reasoning` | `max_tokens` | Why |
|---|---|---|---|
| `*qwen3.8-flash-next*` | `inherit` | 16384 | Halogen 0.18.3 re-renders the prompt for any change to `thinking` or `reasoning_effort` (also from `medium` to `low` or `high`), and nothing is reused. Summaries of 236K–293K-token sessions took 2.0K–2.8K tokens |
| `*Spark_X2.5_4B*` | `off` | 8192 | llama.cpp keeps the whole cache with reasoning off: a 235K-token session took a 2.3K-token summary in 5 min. With reasoning on (`medium`) one of four summaries ran past 16,384 tokens; the others took 2.8K–5.5K tokens and 6–12 min |
| `*claude-*` | `inherit` | 16384 (default) | Anthropic's prompt cache is keyed on the whole rendered prompt, so `thinking`, `tools` and `tool_choice` must come back exactly as pi sent them and only `max_tokens` is replaced. The cache lives 5 minutes (an hour where pi sends `cacheRetention: "long"`); `reasoning: "off"` would rewrite that prefix, so it falls back |
| `*deepseek*` | `inherit` | 16384 (default) | DeepSeek's own `thinkingLevelMap` has no `off`, and the replay has to carry `reasoning_content` on every assistant turn, so the profile pins only `reasoning` and leaves the cap at the default. The opencode Go proxy reports reuse in whole 128-token blocks (samples 2026-10-22) |

## Reasoning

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
it. Laguna S 2.1's template drops every earlier ` thinking` block from the prompt when thinking is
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

## Room for the summary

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

## DeepSeek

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

## Anthropic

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
