# Review — `pi-hot-compact`

Reviewed against pi 1.4.0 (`@earendil-works/pi-coding-agent` 1.4.0 and the bundled
`@earendil-works/pi-ai` 1.4.0). `npm test` → **250 pass, 0 fail**.

No High or Medium issues and no open code findings; the two README gaps are fixed.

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

No High or Medium issues. No open code findings. No new security issues were found.
