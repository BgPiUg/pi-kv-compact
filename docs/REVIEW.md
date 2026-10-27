# Review — `pi-hot-compact`

Reviewed against pi 1.4.0 (`@earendil-works/pi-coding-agent` 1.4.0 and the bundled
`@earendil-works/pi-ai` 1.4.0). `npm test` → **238 pass, 0 fail**.

No High or Medium issues. Two Low code findings; the two README gaps are fixed.

---

## Findings

### `readSse` leaves the response reader open when `onData` throws

`extensions/request.ts:113-135` calls `reader.cancel()` only after the read loop finishes.
`onData` can throw at `request.ts:153-154` (`JSON.parse` or `chunk.error`) and at
`anthropic.ts:209` (an Anthropic `error` event); `reader.read()` can also reject. Those paths skip
the cancel and do not abort the fetch signal (unlike the idle timeout).

Reproduced with a `ReadableStream` that sends an `{"error":...}` event and stays open:

```
threw: stream error: {"message":"Overloaded"}
reader cancelled: false
```

The body stays locked and unread, so the connection can linger until GC instead of returning to
the pool. One per failed summary, so low volume, but avoidable.

Fix: wrap the loop in `try { ... } finally { await reader.cancel().catch(() => undefined); }`,
and add a test whose stream records `cancel()`. The existing tests (`anthropic.test.ts:462,515`)
use an in-memory `Response` and only assert the rejection.

### `probeLlamaCpp` caches transient HTTP failures as a permanent “not llama.cpp”

`extensions/index.ts:490-515` caches `answer(false, ...)` for any `!response.ok` — including 401,
429, 500, 502 — and for a non-JSON body. `:487-488` returns the cached object; only the 5 s
timeout and network errors are handled as deliberate tradeoffs (`:498-502`).

Reproduced: the first `/models` returns 500, the second would return a valid llama.cpp list; the
second probe returns the cached false and never calls fetch:

```
first:  { value: false, reason: 'the model list answered HTTP 500' }
second: { value: false, reason: 'the model list answered HTTP 500' }
fetch calls: 1
```

The impact is limited to the `reasoning: "off"` path (`index.ts:773`) and the llama.cpp
`chat_template_kwargs.enable_thinking: false` workaround. A transient 500/401 at the first
compaction disables it for the rest of the session (`resetState` clears the map at
`session_start`). The summary still succeeds, but templates that need `enable_thinking: false`
(the Spark profile) may keep reasoning; a summary can then run past `max_tokens` and fall back.

The 5 s timeout is cached deliberately. An HTTP error is not evidence that the server is not
llama.cpp, so it should not be cached the same way.

Fix: don't cache 5xx/408/429 (cache 2xx, and optionally 404), or add a short TTL.

---

## Documentation

- `README.md`'s “How it stays exact” bullet and the `PI_SUMMARIZER_SYSTEM` comment state that
  pi 1.4.0's summarization requests do not reach `before_provider_request`; the check is a
  defensive guard for a pi that routes them through the hook.
- The built-in profiles table includes `*claude-*` (`inherit`, default cap), with the reason:
  the prompt cache is keyed on the whole rendered prompt, so `reasoning: "off"` falls back.

## Checked and not reported

- **`checkEncoding` across an API switch** — the leading system message changes the message
  count, so `samePrefix` rejects the shifted comparison (OpenAI→Anthropic fails the length guard;
  Anthropic→OpenAI compares mismatched indices). No normal-path false warning.
- **`sessionStats` mixed denominators** — pi 1.4.0's `appendCompaction` always stores a usage
  object (`session-manager.js:880-895`), so `own` and `priced` coincide for current entries; only
  legacy entries without `usage` would dilute the “pi:” average.
- **`resultEntry` “summarized the whole conversation, the kept messages too”** — accurate: when
  no cut verifies, the request is the captured payload plus every message since, i.e. the whole
  conversation including what pi keeps.
- **`supportsFinishReason: false` with no finish reason** — pi-ai accepts it; the extension
  falls back. Conservative over-rejection, no bundled model sets the flag false, and the fallback
  is safe.
- **Timeouts above `2^31 - 1` ms** — `idleTimeoutMs` maps them to 0 (no limit). pi's dispatcher
  waits as if unlimited: undici runs delays over 1 s on its own timer, not on a native
  `setTimeout`. The mapping matches pi.
- **Cache-warmer re-sends** — the warmer reuses the agent's `onPayload`; `isResend`
  (`index.ts:340-343`) ignores the replay and keeps the captured request.

## Bottom line

No High or Medium issues. Two Low code findings remain open: SSE reader cancellation and
HTTP-error caching in `probeLlamaCpp`. No new security issues were found.
