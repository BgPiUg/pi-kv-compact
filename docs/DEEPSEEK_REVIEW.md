# Independent review — `pi-hot-compact` @ `1877a2e`

Reviewed against the actual sources:
- pi 1.3.0 — `~/.local/lib/node_modules/@earendil-works/pi-coding-agent/dist`
- pi-ai 1.3.0 — `.../node_modules/@earendil-works/pi-ai/dist` (the encoder the extension mirrors)

`npm test` → **84 pass, 0 fail**. The core correctness claim (the replayed request is
byte-identical to what pi-ai would send for the same tail) holds. I found no High or Medium
issues. What follows are the residual Low items plus a list of things I checked and found correct,
and a note on where I agree or disagree with `HALOGEN_REVIEW.md`.

---

## Findings

### F1 (Low) — `isStructuredSignature` is still broader than pi-ai's `isOpenAIReasoningDetail`

`extensions/encode.ts:21-33` (used at `:69-70`):

```ts
function isStructuredSignature(signature: unknown): boolean {
	if (typeof signature !== "string" || REASONING_FIELDS.includes(signature)) return false;
	try {
		const parsed = JSON.parse(signature);
		return Array.isArray(parsed) && parsed.length > 0 && parsed.every((d) => typeof d === "object" && d !== null);
	} catch {
		return false;
	}
}
```

pi-ai's gate is stricter: `parseOpenAIReasoningDetails` requires every element to pass
`isOpenAIReasoningDetail` (a recognised `type` field with valid shape — `api/openai-completions.js:74-100`).
So for a signature that parses as a non-empty array of *plain objects* but is not valid reasoning
details, pi-ai **ignores** it, while this encoder **throws** and the hot path falls back.

Failing scenario: an assistant message whose only thinking block has
`thinkingSignature: '[{"foo":"bar"}]'` (or `'[{}]'`). pi-ai emits
`{"role":"assistant","content":"ok"}` (no reasoning); this extension throws
`Unencodable("structured reasoning signature")` → falls back to pi's compaction. Correct summary,
but an avoidable fallback.

Verified with a differential script against `convertMessages`:

```
[{"type":"reasoning.text","text":"x"}]  ext=THROW   pi=[...,"reasoning_details":[...]]   (correct throw)
[{"foo":"bar"}]                          ext=THROW   pi=[{"role":"assistant","content":"ok"}]  (over-broad)
[{}]                                     ext=THROW   pi=[{"role":"assistant","content":"ok"}]  (over-broad)
[]                                       ext=[ok]    pi=[ok]                                 (match)
"reasoning_content" / "plain-sig"        match
```

This is the residual sliver of HALOGEN's N5: the commit narrowed the predicate from "any
non-field signature" to "a non-empty array of objects", but did not add the per-element
`type` check, so it still over-rejects. Same shape of over-broad guard at `encode.ts:67`
(`thoughtSignature` on a tool call): pi-ai only promotes a *valid* legacy
`reasoning.encrypted` signature to `reasoning_details` (`parseLegacyEncryptedReasoningDetail`,
`openai-completions.js:102-114`); any other `thoughtSignature` is ignored, but the extension
throws for all of them.

### F2 (Low) — `buildSummaryBody` always adds `stream_options`, even when pi would not

`extensions/request.ts:24`:

```ts
body.stream_options = { include_usage: true };
```

pi-ai gates this field on the compat flag (`openai-completions.js:584`):

```js
if (compat.supportsUsageInStreaming !== false) { params.stream_options = { include_usage: true }; }
```

A custom model whose `compat.supportsUsageInStreaming` is `false` (the flag is in the compat
schema — `pi-ai/dist/providers/compat-schema.js:118`) gets a `stream_options` field pi would not
send. It is a top-level field, so it does not touch the replayed message prefix (no cache loss),
but a strict server can reject it → 400 → fallback. Not a silent divergence, but undocumented and
outside the `UNSUPPORTED_COMPAT` guard (which, correctly, only lists the four flags that change
message *encoding*).

### F3 (Low) — the summary cap is not clamped to `model.maxTokens`

`extensions/request.ts:26-27` overwrites whichever cap key the captured payload had with
`settings.maxTokens` (default 16384). pi resolves the cap it actually sent as
`options?.maxTokens ?? model.maxTokens` (`pi-ai/dist/simple-options.js:23`, defaulted to 16384 in
`provider-composer.js:110`). So for a small model (`model.maxTokens` < 16384, e.g. 4096), the
summary request asks for more completion tokens than the model allows.

Failing scenario: an unmeasured small model, no profile, `max_tokens` left at default 16384. The
server either rejects the oversized cap (400 → fallback) or clamps and the summary hits
`finish_reason: "length"` → fallback. Both are safe (pi's compaction then runs), but the hot path
is lost where it could have run with a clamped cap. pi clamps; this extension does not.

### F4 (Low) — the `pi-hot-compact` settings block is read only from the global settings file

`extensions/index.ts:120-122`:

```ts
block = JSON.parse(readFileSync(join(agentDir(), "settings.json"), "utf8"))["pi-hot-compact"] ?? {};
```

`readSettings` reads only `~/.pi/agent/settings.json`. In the same file, `piSetting`
(`index.ts:417`, `commands.ts:47`) merges project `.pi/settings.json` over the global file, and
pi's own settings merge the same way. So a user who puts `pi-hot-compact` under the project's
`.pi/settings.json` (the natural place, mirroring pi's other settings) gets it silently ignored
and the defaults applied.

Failing scenario: `{"pi-hot-compact":{"models":{"provider/model":{"max_tokens":4096}}}}` in the
project `.pi/settings.json`, nothing global → the model compacts with `max_tokens` 16384, not 4096.
Low, because the README only documents the global file, but the inconsistency with `piSetting` in
the same codebase is worth fixing or documenting.

### F5 (Low) — the idle-timeout comment is still inaccurate, despite the commit message

`extensions/index.ts:421-422`:

```
// Longer than a timer can wait (2^31 - 1 ms, about 24.8 days): no limit. pi hands such a
// value to undici unchanged, and a request through its dispatcher then waits as if unlimited.
```

The commit message says *"The idle-timeout comment says what pi actually does with values over
2^31 - 1"*, but the comment still says pi's dispatcher "waits as if unlimited" — which is the
opposite of what happens. `parseHttpIdleTimeoutMs` (`pi/dist/core/http-dispatcher.js:15-30`)
returns `Math.floor(3e9)` unchanged, and `configureHttpDispatcher` passes it straight to undici's
`headersTimeout`/`bodyTimeout` (`:69-81`). Verified empirically:

```
$ node -e 'const t=setTimeout(()=>console.log("fired"), 3_000_000_000); ...'
TimeoutOverflowWarning: 3000000000 does not fit into a 32-bit signed integer.
Timeout duration was set to 1.        // → fires after ~1 ms
```

So pi's dispatcher times a request out after ~1 ms, not "as if unlimited". The extension's own
mapping (`value > 2_147_483_647 ? 0 : ...`) is correct and defensible — a value too large to
represent should mean "no limit" — only the *justification in the comment* is wrong. This is the
HALOGEN comment nit, and I disagree with the commit's implication that it was fixed.

### F6 (Low) — a mid-conversation system message makes the hot path fall back for the turn

`extensions/encode.ts:134`: `encodeMessages` throws `Unencodable` for any role other than
`user`/`assistant`/`toolResult`, and `convertToLlm` (`pi/dist/core/messages.js`) passes `system`
messages through unchanged. When pi adds or removes a tool mid-session (MCP connect, an extension
registering a tool), it appends a `system` message (`toolsAdded`) that fires `message_end`
(`agent-session.js:920-933`) and lands in `state.since`. The encoder then throws → fallback.

Failing scenario: connect an MCP server (or anything that adds a tool), then cross the compaction
threshold before the next request → the hot path falls back with `cannot encode message role
system`, and pi's own serialized compaction runs instead. Safe — never a truncated summary — but
the README's fallback list does not name system messages, so the trigger will look unexpected in
`/hot-compact status`.

---

## Checked and found correct

**Encoder parity — the central claim.** I wrote a differential fuzz harness comparing
`encodeMessages(convertToLlm(tail))` against the tail of pi-ai's `convertMessages(full)` for the
default compat, with `tail` forced to start at an assistant message (the faithful model of
`state.since`, which always begins with the model's reply to the captured request). **50,000
random sequences, 0 divergences**, plus a battery of targeted edge cases (orphaned tool calls,
aborted/errored turns, empty/whitespace thinking, plain vs field signatures, multi-block tool
results, unpaired surrogates) all matching. The earlier review's claim that the encoder matches
`convertMessages` is real, and my run confirms it at this commit.

**`finish_reason: "end"` (HALOGEN N3) is fixed.** `index.ts:467` now accepts `"stop"` and
`"end"`, matching `mapStopReason` (`openai-completions.js:1195-1216`), and
`tests/extension.test.ts` ("takes finish_reason end as a stop") covers it.

**Compat guard reads the effective compat (HALOGEN N4) is fixed.** `compatFlag`
(`index.ts:405-410`) reproduces pi-ai's `model.compat.X ?? detectCompat(X)` for the one detected
flag (`requiresReasoningContentOnAssistantMessages` → DeepSeek via provider or `deepseek.com` in
the URL), matching `detectCompat`/`isDeepSeek` (`openai-completions.js:1223-1274`). Test: "for a
DeepSeek URL", including that a model's own `false` overrides detection.

**llama.cpp diagnostics (HALOGEN N2) are addressed.** `probeLlamaCpp` now returns
`{value, reason}` (`index.ts:326-385`), `llamaCppByModel` is keyed per base URL and model
(`:311`), and the compaction details carry `llamaCppReason` (`:496`). Tests assert both the
per-model caching and the reason strings.

**Header capture is race-free.** `before_provider_headers` fires inside `applyAuth`
(`pi-ai/dist/models.js:436-437`, via the agent's `transformHeaders`) and
`before_provider_request` fires later inside the stream's `onPayload`
(`openai-completions.js` stream body); they are in one microtask chain with no macrotask between
them. The cache warmer — which fires the *headers* event but not the *payload* event
(`models.js:436` only) — is driven by `setTimeout` and cannot interleave its headers event between
a request's own headers and payload events. So `pendingHeaders` always holds the right request's
headers when `before_provider_request` consumes it. Combined with `summaryHeaders` putting the
fresh `auth.apiKey` first, dropping a captured `authorization`, and letting fresh `auth.headers`
win (`index.ts:343-356`), this matches pi's OpenAI-client header precedence (`createClient`,
`openai-completions.js:534`).

**`collectFiles` matches pi's `!fromHook` carry-over.** pi carries the previous compaction's file
lists only when `!prevCompaction.fromHook` (`compaction.js:21-22`), i.e. pi-generated summaries.
The extension therefore merges the previous lists only when `previous.fromHook` is true
(`index.ts:195-204`) — exactly the complement, because a pi-generated previous summary is already
reflected in `preparation.fileOps`. `fileLists`/`formatFileOperations` mirror
`computeFileLists`/`formatFileOperations` (`utils.js:57-79`) exactly.

**`httpIdleTimeoutMs` parsing matches pi.** `idleTimeoutMs` (`index.ts:412-423`) reproduces
`parseHttpIdleTimeoutMs` (`http-dispatcher.js:15-30`) for number and string forms (`"disabled"`,
numeric strings, empty → 300 s default), with one deliberate, defensible addition: values above
`2^31-1` map to 0 (no limit) rather than overflowing Node's timer. Test covers 11 forms.

**Image handling is conservative and matches the agent path.** `imagesSent`
(`index.ts:413-415`) checks both `model.input.includes("image")` and `images.blockImages`. The
latter is genuinely enforced in the agent: `createAgentSession` wires
`convertToLlm: convertToLlmWithBlockImages` (bundle `chunk-66G7ITPS.js`), which replaces user and
tool-result images with `"Image reading is disabled."` when the setting is on. The extension
cannot reproduce that placeholder, so it falls back instead — correct. Tool-result images always
fall back (`encode.ts:94`), and non-vision models fall back via `downgradeUnsupportedImages`'s
counterpart in the `images` flag.

**Abort and error handling is sound.** The outer `hotCompact` catch returns `undefined` on
`event.signal.aborted` and otherwise falls back with a recorded reason (`index.ts:428-436`);
`streamSummary` distinguishes its own idle abort from an outer abort (`request.ts:92-95`); every
fallback writes a `hot-compact-fallback` session entry and a UI/stderr notice.

**`toUsage` matches pi-ai's totals.** With `cacheWrite` 0 (always true for a summary),
`totalTokens = promptTokens + completionTokens` equals pi-ai's
`input + output + cacheRead` (`openai-completions.js:1101-1116`).

**Settings writer is hardened.** Random exclusive temp file, mode read and re-applied, symlink at
the old deterministic name ignored, lock released, broken file left untouched — all covered by
tests and consistent with the earlier review's verification.

---

## On the settled points

- **#6 (inventing `max_completion_tokens` when pi sent no cap)** — agree it is effectively
  unreachable: pi always sends a cap (`simple-options.js:23`, defaulted 16384). Note this is
  *different* from my F3, which is the reachable case: the extension overwrites a real cap with
  an unclamped `max_tokens`.
- **#11 (`withLock` internals)** — agree with the acceptance; the no-dependency token-file fix
  remains a reasonable future hardening.
- **#13 (untrusted content persisted)** — agree; 200/300 chars of message/error text add no new
  disclosure beyond the session file itself and are what make `/hot-compact status` diagnostic.
- **"a later extension replacing the request body is not seen"** — agree this is the only option
  available from `before_provider_request`, and the README documents it correctly.
- **N2/N3/N4** — now fixed (see above).
- **N5** — fixed only partially: the predicate is narrower but still over-broad versus
  `isOpenAIReasoningDetail` (my F1). This is a fallback in the safe direction, so Low.
- **The idle-timeout comment** — I disagree that this commit's message accurately reflects the
  change: the comment still asserts pi "waits as if unlimited" for values over `2^31-1`, which is
  false (my F5).
