# pi-kv-compact

Compaction summaries for [pi](https://pi.dev/) that reuse the conversation's KV cache.

Pi's own compaction serializes the conversation to text and sends it under a different system
prompt, so the server processes all of it and the summarizer sees a reduced copy of the session.
This extension replays the last request pi sent instead, appends the messages since then and a
summary instruction, and sends that. The prefix is byte-identical to what the server just
processed, so it resumes from its cache: only the appended tokens are new, and the model
summarizes the full context it was working in, tool calls and reasoning included. Everything
else stays pi's: when to compact, the cut point, the kept tail (`keepRecentTokens`), split turns,
the compaction entry. Only the summary request changes.

The summary normally covers only the messages before pi's cut point; `summarize_kept: true`
covers the whole conversation. [How it works](docs/how-it-works.md) has the cut rules, retried
failures and what keeps the replay exact.

## Supported APIs

| `model.api` | | |
|---|---|---|
| `openai-completions` | yes | Halogen, llama.cpp, the opencode Go proxy (DeepSeek) |
| `anthropic-messages` | yes | Anthropic-compatible proxies (opencode `claude-*`); see [Anthropic](docs/configuration.md#anthropic) |
| anything else | no | falls back to pi's compaction, naming the API |

Other Chat Completions providers (OpenAI, OpenRouter, Kimi) are expected to work by shape
but have no live check yet; direct Anthropic is in the same position. The
[TODO](https://github.com/BgPiUg/pi-kv-compact/blob/master/TODO.md) lists them.

## Install

```sh
pi install npm:pi-kv-compact    # into your pi profile
pi -e npm:pi-kv-compact         # or just this run
```

From a checkout, `pi install ./`. The npm package, the project, the `/kv-compact` command and
the `pi-kv-compact` settings block all share the name.

Needs Node >= 22.19 (pi's own requirement) and pi 1.7.0–1.x. The suite is run on pi
1.7.0/1.8.0 with Node 22.23/24.22; see [Development](docs/development.md).

0.9.0 renamed the public names: the settings block is `pi-kv-compact` (was `pi-hot-compact`),
the command is `/kv-compact` (was `/hot-compact`), and the session entry types are
`kv-compact-*` with `details.kvCompact`. Move your settings block; entries written under
the old names are no longer counted by `/kv-compact status`.

Then set the trigger with pi's own per-model override (or `/kv-compact threshold 75%`).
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

Under `"pi-kv-compact"` in the global `~/.pi/agent/settings.json` (a project `.pi/settings.json`
is not read for this block):

| Setting | Default | |
|---|---|---|
| `enabled` | `true` | `false` leaves every compaction to pi |
| `reasoning` | `"inherit"` | `"off"` disables reasoning for the summary request. Faster, but it can cost the cache: on Halogen it changes the prompt from token 32 on (nothing reused); on llama.cpp it changes only the generation prefix (all reused). See [Configuration](docs/configuration.md#reasoning) for how it is switched off |
| `max_tokens` | `16384` | Cap for reasoning plus summary, and no more than the model's own `maxTokens` or the room the window leaves (see below). A summary that hits it is discarded and pi's compaction runs |
| `min_tokens` | `12288` | The least room the window must leave the summary for the hot path to run at all; below it pi's compaction runs. A whole number, or `0` for no floor |
| `drop_retried_failures` | `true` | Ask the summary to leave out call mistakes that were retried successfully, and keep real failures |
| `summarize_kept` | `false` | `true` summarizes the whole conversation, the messages pi keeps included, instead of stopping at pi's cut point. anthropic-messages always does |
| `models` | | Per-model values of the settings above, keyed by `<provider>/<model id>` or a glob on it (`*`, `?`, case-insensitive) |

Each setting resolves per model, separately, with later entries winning: the defaults, the first
matching built-in profile, the top-level block values, then the model's `models` entry (exact key,
else the first matching glob). [Configuration](docs/configuration.md) covers the resolution in
detail, the built-in profiles, the room the summary gets, and the DeepSeek and Anthropic paths.

```json
{
  "pi-kv-compact": {
    "models": {
      "llamacpp-n5/*": { "reasoning": "off", "max_tokens": 8192 },
      "halogen-flash-server/halogen-qwen3.8-flash-next": { "max_tokens": 24576 }
    }
  }
}
```

## Commands

```
/kv-compact [status]        state, settings and this session's compaction statistics
/kv-compact threshold       when pi compacts with the current model, and the cap the summary gets there
/kv-compact threshold 75%   compact at 75% of the context window (saved in settings.json)
/kv-compact help            this list
```

`status` shows the resolved settings, the cap the summary gets now, the captured request, the
encoder checks and this session's statistics (earlier `pi -p` runs included). `threshold` resolves
pi's `reserveTokens` the way pi does and shows where pi will compact; with a percentage it writes
that to the global settings.json. See [Commands](docs/commands.md) for the full output and the
transcript lines.

## When it falls back

If the exact replay cannot be built, or the summary request fails, it returns nothing and pi
compacts as usual, saying why. That covers unsupported APIs, a changed model, an encoding gap,
too little room for the summary, and failed or truncated summary requests. The complete list is in
[Fallbacks](docs/fallbacks.md).

## Documentation

- [How it works](docs/how-it-works.md): the replay, the cut point, retried failures, and what keeps the encoding exact.
- [Configuration](docs/configuration.md): settings resolution, built-in profiles, reasoning, room for the summary, DeepSeek and Anthropic.
- [Commands](docs/commands.md): what `/kv-compact status`, `threshold` and the transcript lines show.
- [Fallbacks](docs/fallbacks.md): every reason the hot path stands down.
- [Measurements](docs/measurements.md): reused prompt tokens, summary sizes and timings.
- [Development](docs/development.md): tests, the compatibility matrix, the mock server, and checking the Anthropic path by hand.
- [Security](docs/security.md): what leaves the machine, what is stored, and the trust boundaries.
