# Review — `pi-hot-compact`

## Fourth pass at `0023c35` — `79c448c`, `1a7cca3`, `6225c95`, `0023c35`

`npm test` → **80 pass, 0 fail** (was 72). All eight claimed fixes verified by execution, against
pi-ai's actual behaviour rather than the commit messages. Three new issues, all Low, all in the
safe direction (unnecessary fallback rather than bad output). One item from my previous pass is
still open and slightly worse than I stated.

### Verified fixed

| Claim | Verification |
|---|---|
| Stream without `finish_reason`, or with a non-`stop` one, falls back | Confirmed pi-ai agrees: `throw new Error("Stream ended without finish_reason")` (`openai-completions.js:488`), `content_filter` → `stopReason: "error"` (`:1208`). Probed both paths. See **N3** for one over-rejection |
| Capture dropped on `session_compact` / `session_tree` | `forgetRequest()` (`index.ts:226-233`), wired at `:540-542`; test covers both events |
| Capture records its session id; a foreign session neither appends nor compacts | Necessary and correct: `ExtensionRunner` is per `AgentSession` (`agent-session.js:2954`) but the module-level `state` is shared, so a subagent's capture would otherwise be the parent's. Guards at `index.ts:410` (compact) and `:575-578` (`message_end`) |
| Unsupported compat falls back | All four flag names exist (`compat-schema.js:129-136`); check at `index.ts:412-413`. See **N4** for the source it reads |
| Structured reasoning signature on an empty-text block is unencodable | Confirmed the divergence it fixes: pi-ai emits `reasoning_details` for an empty-text signed block; the pre-fix encoder silently dropped it. See **N5** for the collateral |
| `isLlamaCpp` caches per base URL **and model** | Key is `` `${base} ${modelId}` `` (`index.ts:313`); test asserts two models on one base make two calls |
| N1 — `httpIdleTimeoutMs` string forms | Diffed against pi's own `parseHttpIdleTimeoutMs` over 15 forms: exact match on all |
| #7 residual — provider `Authorization` wins over the key | Verified all four provider shapes; captured `authorization` is never replayed at all, which is stronger than the minimum and the right call |

### N3 — `finish_reason: "end"` is rejected although pi-ai accepts it as stop (Low)

`index.ts:449-450` rejects anything but `"stop"`. pi-ai's `mapStopReason` (`openai-completions.js:1195-1216`)
maps **both** `"stop"` and `"end"` to stop:

```
finish_reason="stop" -> HOT (accepted)
finish_reason="end"  -> FELL BACK  | the summary stopped with finish_reason end
finish_reason=null   -> FELL BACK  | the summary stream ended without a finish_reason
```

So a server sending `finish_reason: "end"` produces a complete, valid summary that the extension now
throws away. The commit message's justification — *pi-ai rejects such streams too* — does not cover
`"end"`. Fix: accept pi-ai's stop-equivalents (`stop`, `end`), or invert the test and reject only the
reasons pi-ai treats as errors (`content_filter`, `network_error`, unknown).

The `null` case is consistent and needs no change: pi-ai's `hasFinishReason` also ignores a null
`finish_reason` and throws when `supportsFinishReason`, which is the default.

One related gap: for a compat with `supportsFinishReason: false`, pi-ai accepts a stream with no
finish reason as a clean stop (`:481-483`); the extension falls back. Conservative, not wrong.

### N4 — the compat guard reads `model.compat`, not the effective compat (Low)

pi-ai computes the effective compat as `model.compat.X ?? detectCompat(model).X` (`getCompat`,
`openai-completions.js:1312-1330`), and `detectCompat` derives `requiresReasoningContentOnAssistantMessages`
from the provider name and base URL (`isDeepSeek`, `:1244`, used at `:1273`). The extension reads only
`model.compat?.[flag]` (`index.ts:413`), which sees explicitly configured values and nothing else.

For pi's **bundled** models this is moot — the shipped definitions set the flag explicitly (e.g.
`@cf/deepseek-ai/deepseek-v4-flash-0731` carries `"requiresReasoningContentOnAssistantMessages": true`),
so the guard fires as intended. The gap is a **custom provider** pointed at a DeepSeek URL with no
explicit `compat`: pi-ai detects the flag, `model.compat` is undefined, no fallback happens, and the
appended assistant messages lack the `reasoning_content: ""` that pi-ai would have added. Failure mode
is a 400 → fallback, or a cache miss — safe, but the guard silently misses the case it was written for.

`getCompat` is not exported to extensions, so the cheap fix is to add the detection for that one flag:
`model.provider === "deepseek" || String(model.baseUrl ?? "").toLowerCase().includes("deepseek.com")`.

### N5 — the structured-signature check over-broadens to non-JSON signatures (Low, regression)

The new predicate is *any thinking block whose signature is not in `REASONING_FIELDS`*
(`encode.ts:54-57`). pi-ai only cares whether the signature **parses as structured reasoning details**
(`parseOpenAIReasoningDetails`, `:90-100`); a non-JSON signature is ignored and the first valid field
name is used. Verified against the pre-fix encoder:

```
[thinking(sig="reasoning_content"), thinking(sig="plain-sig"), text "ok"]
  pi-ai: [{"role":"assistant","content":"ok","reasoning_content":"a\nb"}]
  OLD   : [{"role":"assistant","content":"ok","reasoning_content":"a\nb"}]   <- matched
  NEW   : THROW Unencodable                                                   <- unnecessary fallback
```

The two cases the fix needed are correctly caught — an empty-text block with a structured signature
(pi-ai still sends `reasoning_details`), and a structured signature appearing after a valid one (pi-ai's
`.find()` promotes it). This third case is collateral. Precise predicate: throw when `JSON.parse(sig)`
yields a non-empty array of detail objects, not merely when `sig` is not a known field name.

### On the items left unchanged

**The 300 s idle timeout — your reasoning is right, and better than my original framing.** Three things
I under-weighted at `9a61afb`:

1. It is an *idle* timeout, not a total one. A 12-minute summary streams tokens continuously and never
   trips it.
2. llama.cpp flushes an SSE comment every 30 s during prompt processing, and `touch()` fires per chunk
   read, so comments reset the timer. `0023c35` tests exactly this.
3. pi installs a global undici dispatcher with `headersTimeout`/`bodyTimeout = httpIdleTimeoutMs` and
   calls `undici.install()` (`http-dispatcher.js:68-95`), so the extension's `fetch` was already
   covered. My original #12 was only partly true — the explicit timer's real value is mirroring the
   setting and covering a replaced global `fetch`. I should have checked the dispatcher before asserting it.

**#6 — I agree with the conclusion, not the stated reason.** "It is a standard OpenAI field" is not the
defense: pi-ai's own comment at `:592` reads *"Deprecated by OpenAI, but some OpenAI-compatible
providers only accept `max_tokens`"*, and `useMaxTokens` covers Moonshot, Together, NVIDIA, Cloudflare
AI Gateway, AntLing, Zai and chutes (`:1255-1262`). What actually makes it fine is that pi always sends
a cap — `simple-options.js:23` resolves `options?.maxTokens ?? model.maxTokens`, defaulted to 16384 at
`provider-composer.js:110` with `<= 0` rejected at `:94` — so `buildSummaryBody` inherits pi's field
choice and the invented-field branch is effectively unreachable. Right instinct, wrong reason; if you
want it airtight, `ctx.model.compat?.maxTokensField` is on the Model type and needs no dependency.

**#11 — agree, and the dependency point is decisive.** `proper-lockfile` is transitive through the
devDependency and would have to be declared for an installed package. The race needs a writer holding
the lock past 10 s inside a critical section that is a read, a JSON edit and a rename. Accepted. If it
ever bites: a token file inside the lock directory, checked before the `finally { rmdirSync }`, removes
the non-owner-removal case in about three lines with no dependency.

**#13 — agree.** The session file already holds the whole conversation and every tool result, so 200
characters of a message and 300 of a server error add no new disclosure, and they are what makes
`/hot-compact status` diagnosable.

**The `before_provider_request` chain note is correct and worth documenting.** The final body is not
observable from an extension; keeping the body as of this handler's position is the only option, and
saying so in the README is the right resolution.

### Two small inaccuracies worth correcting in comments

- `idleTimeoutMs` says values above 2^31-1 mean "no limit, **as pi treats it**". pi does not
  special-case it: `parseHttpIdleTimeoutMs` returns `Math.floor(value)` and passes 3e9 straight to
  undici, where Node's timer overflows — confirmed: `TimeoutOverflowWarning: 3000000000 does not fit
  into a 32-bit signed integer. Timeout duration was set to 1.` The extension's mapping is *better*
  than pi's, but the justification as written is not accurate.
- `llamaCppByUrl` (`index.ts:298`) is now keyed by base URL **and model**; the name no longer says what
  it holds.

### N2 still open, and slightly worse than I stated

The timeout-caching side effect was acknowledged and left. My point holds, with one sharpening: because
`llamaCppByUrl` stores a bare boolean, `llamaCpp: false` conflates **five** causes — non-2xx, non-array
body, JSON parse failure, `> 5 s` timeout, and a genuine `owned_by` mismatch. The per-model keying added
in `6225c95` does not change that. So the observability the decision relies on cannot distinguish the
transient case from the confirmed one. Storing `{ value, reason }` and surfacing `reason` in
`details.hotCompact` would make `llamaCpp: false, reason: "models-list-timed-out"` actionable.

### Standing

Nothing open is above Low. In rough order of worth: **N3** (a real over-rejection of a reason pi-ai
accepts, one-line fix), **N4** (guard misses its own target for custom providers), **N5** (collateral
over-broadening), **N2** (observability), then the two comment nits.

---

## Third pass at `1a7cca3` — checking the response to the re-review

Fix commit: `79c448c` *"Read httpIdleTimeoutMs as pi does; let a provider's Authorization header win"*.
Tests: 72 pass, 0 fail (was 70). Both items I asked for are fixed and verified.

### Fixed

**N1 — `httpIdleTimeoutMs` string forms.** `idleTimeoutMs` (`extensions/index.ts:361-371`) now mirrors
pi's `parseHttpIdleTimeoutMs` (`pi-coding-agent/dist/core/http-dispatcher.js:15-30`). Checked against
pi's own parser over 15 input forms — `600000`, `0`, `"disabled"`, `" Disabled "`, `"600000"`, `"0"`,
`1500.7`, `""`, `"soon"`, `-1`, `null`, `true`, `"1e3"`, `Infinity`, `"0x10"` — **exact match on
every one**, including the fall-through-to-300 s cases. Test added at `tests/extension.test.ts:365`.

**#7 residual — Authorization precedence.** `summaryHeaders` (`extensions/index.ts:341-355`) now puts
`auth.apiKey` in first as the SDK-style default, skips a captured `authorization` outright, and lets the
freshly resolved `auth.headers` win. Verified:

| Input | Sent | Matches pi? |
|---|---|---|
| `apiKey` + `auth.headers.Authorization` | `Bearer oauth` | ✓ |
| captured `authorization`, fresh `apiKey` | `Bearer KEY` (captured never replayed) | ✓ |
| header-only provider, no `apiKey` | `Bearer oauth` | ✓ |
| captured `Content-Length` / `Host` / `Transfer-Encoding` | stripped | ✓ |

Skipping captured `authorization` entirely is stronger than the minimum fix and is the right call — it
closes the cross-provider replay path rather than merely ranking it below fresh auth.

### On the three items left unchanged

**#6 — the stated reason is wrong, but the risk is smaller than my review implied.**
The rationale was that `max_completion_tokens` is a standard OpenAI field. pi-ai's own comment at
`openai-completions.js:592` says otherwise: *"Deprecated by OpenAI, but some OpenAI-compatible providers
only accept `max_tokens`"* — and `maxTokensField: "max_tokens"` is selected for Moonshot, Together,
NVIDIA, Cloudflare AI Gateway, AntLing and Zai (`:1255-1270`). So the field is not universally safe.

What makes this low-risk in practice is something the rationale didn't mention: pi essentially always sends
a cap. `simple-options.js:23` resolves `options?.maxTokens ?? model.maxTokens`, and
`provider-composer.js:110` defaults `maxTokens` to 16384 while `:94` rejects `<= 0`. Whenever pi sent a
cap, `buildSummaryBody` inherits whichever field pi used — so the real cases already get it right. The
exposure is only a payload with **no** cap at all (an extension replacing the payload via
`before_provider_request`, or a future pi that stops sending one) against a `max_tokens`-only provider
→ 400 → fallback.

The correct fix needs no dependency: `ctx.model.compat?.maxTokensField` is on the Model type
(`pi-ai/types.d.ts:659`), so the default can follow the model's compat instead of a hardcoded guess.
Worth doing eventually; not urgent.

**#11 — rationale holds.** `proper-lockfile` is transitive only today, and adding it as a direct
dependency is a real cost for one command. Their race analysis is correct: the steal needs a write
holding the lock past 10 s, which a small JSON read-modify-write will not do absent a hung disk, and the
5 s block needs two concurrent `/hot-compact threshold` invocations. If they ever want it without the
dependency: write a token into the lock directory and check it before the `finally { rmdirSync }`, so the
lock can never be removed by a non-owner. About three lines.

**#13 — rationale holds for the message content, weaker for the error body.** The session file does
already contain the whole conversation, so `firstMismatch` reveals nothing new. The 300-char provider
error body is the one thing that is not already there — it can carry upstream request IDs and
provider-side detail — but it is genuinely useful for diagnosing fallbacks and is the user's own
traffic. Fine to leave.

### The timeout-caching side effect they flagged — the stated mitigation does not work

They noted that a `> 5 s` `/models` response marks the server as not-llama.cpp for the rest of the
process, and that "it shows up as `llamaCpp: false` in the compaction details." The first half is
accurate. The second half is not sufficient: `llamaCppByUrl` stores a bare boolean
(`extensions/index.ts:291`), so `false` conflates five distinct causes —

1. `/models` returned non-2xx
2. the response body was not an array
3. the JSON parse failed
4. the request exceeded 5 s
5. `owned_by` genuinely differs

— and nothing downstream distinguishes them. The value they are relying on for visibility cannot actually
surface the condition they decided to accept.

The degradation is also worth weighing against the README's own numbers. A llama.cpp server that takes
over 5 s on `/models` — during a model load, or while busy generating — gets `enable_thinking: false`
withheld for the rest of the pi process. Reasoning then stays on, summaries can run past `max_tokens`,
and the hot path falls back: a permanent consequence from a transient condition, with no way to tell
after the fact that it happened.

Cheapest fix, keeping the no-new-dependency stance: store the reason with the answer —
`Map<string, { value: boolean; reason: string }>` — and put `reason` in `details.hotCompact`. Then
`llamaCpp: false, reason: "models-list-timed-out"` is actionable, and a later compaction can re-ask
just the timeout case instead of every case.

### Still open

| # | Item | Severity | Note |
|---|---|---|---|
| N2 | `llamaCpp: false` is not diagnostic (5 causes conflated) | Low | Blocks the observability the decision relies on |
| 6 | Cap field hardcoded when pi sent none | Low | Reachable only via payload-replacing extensions; fix via `model.compat.maxTokensField` |
| 11 | `withLock` steal / `finally rmdirSync` | Low | Accepted; token-in-lock-dir removes it without a dependency |
| 13 | Provider error body persisted | Informational | Accepted |

Nothing outstanding is high or medium. The two things I would still change are N2 and, if it ever costs
anything, #6.

---

## Re-review at `9a61afb` (fixes for the review at `511d5b4`)

`npm test` → 70 pass, 0 fail (was 57). Four commits address the findings below. Every item was
re-verified by executing the code, and the encoder was re-run as a differential against pi-ai's
`convertMessages` on the cases that previously diverged.

**Verdict: the three high-severity bugs and the credential-leak issue are properly fixed.**
One new defect was introduced by the idle-timeout work (**N1**, Medium), and three low-severity
items from the first pass were not addressed (#6, #11 lock internals, #13).

| # | Finding | Status |
|---|---|---|
| 1 | Orphaned tool calls sent without results | **Fixed** — verified differentially |
| 2 | Aborted/errored turns replayed | **Fixed** — verified differentially |
| 3 | `content: null` escapes `hotCompact` | **Fixed** — normalized + outer catch |
| 4 | Provider not in the model-change check | **Fixed** — `state.provider`, test added |
| 5 | `isLlamaCpp` never caches negatives | **Fixed** — timeout cached, refused connection not |
| 6 | `buildSummaryBody` invents `max_completion_tokens` | **Not addressed** |
| 7 | Captured headers override fresh auth | **Fixed** — verified |
| 8 | Predictable temp file / symlink overwrite | **Fixed** — random name + `wx`, verified |
| 9 | Rename widens the file mode | **Fixed** — mode read and re-applied, verified |
| 10 | Case-sensitive `content-length` delete | **Fixed** — names lower-cased, verified |
| 11 | `withLock` races / event-loop block | **Partially** — temp file hardened, lock unchanged |
| 12 | No idle timeout on the summary fetch | **Fixed** — verified, but see **N1** |
| 13 | Untrusted content persisted to the session | **Not addressed** |

---

## New finding

### N1. `httpIdleTimeoutMs` string forms are not understood — 300 s applied where the user set otherwise (Medium)

`extensions/index.ts:359-362`:

```ts
function idleTimeoutMs(cwd: string): number {
	const value = piSetting(cwd, ["httpIdleTimeoutMs"]);
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 300_000;
}
```

pi parses this setting through `parseHttpIdleTimeoutMs` (`pi-coding-agent/dist/core/http-dispatcher.js:15-30`),
which accepts **strings**: `"disabled"` → `0`, and numeric strings (`"600000"`) → the number. The extension
only accepts a raw number, so every string form silently falls through to 300 s.

Measured against the actual `piSetting`:

| `settings.json` value | pi uses | extension uses |
|---|---|---|
| `600000` | 600000 | 600000 ✓ |
| `0` | 0 (no limit) | 0 ✓ |
| `"disabled"` | 0 (no limit) | **300000** |
| `"600000"` | 600000 | **300000** |
| `"0"` | 0 | **300000** |

Why this matters here specifically: the README's own measurements put legitimate summaries at
5–12 minutes on llama.cpp, and the natural way for a user to stop the extension killing them is
`"httpIdleTimeoutMs": "disabled"`. That is exactly the case the extension gets wrong — the summary
is aborted at 300 s and the hot path falls back, silently, for the users most likely to need it.
The README's new claim ("300 s unless set; 0 turns it off") is also slightly overstated for the
string forms.

Fix: reuse pi's parser rather than re-implementing it —

```ts
import { parseHttpIdleTimeoutMs } from "@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js";
```

or inline its two string cases (`"disabled"` → 0, `Number(trimmed)` otherwise) and add tests for
`"disabled"`, `"600000"` and `"0"`. The existing test (`tests/extension.test.ts:438`) only uses a
number, which is why this slipped through.

---

## Carried over from the first pass

### 6. `buildSummaryBody` invents `max_completion_tokens` (Low — unchanged)

`extensions/request.ts:26-27` still adds `max_completion_tokens` when the captured payload has
neither cap key. A strict server that rejects unknown fields fails the request. Falling back is
safer than inventing the field.

### 11. `withLock` internals (Low — unchanged)

The temp-file half is hardened; the lock itself is as before (`extensions/commands.ts:124-147`):

- The stale-steal path (`statSync(lock).mtimeMs > 10_000` → `rmdirSync`) followed by the
  unconditional `finally { rmdirSync(lock) }` can delete a lock another process re-acquired.
- `Atomics.wait` blocks the event loop for up to 5 s — a visible TUI freeze under contention.

pi ships `proper-lockfile` and uses the same `<file>.lock` convention
(`settings-manager.js:132`, `lockfile.lockSync(path, { realpath: false })`). Using it removes both
and keeps the two writers mutually correct.

### 13. Untrusted content persisted to the session (Informational — unchanged)

`extensions/index.ts:270` still writes 200 chars of live message content into `firstMismatch`, and
`extensions/request.ts:107,119` still embed 300 chars of server response body in the thrown error —
both land in the session file via `appendEntry` and in `/hot-compact status`.

### Residual on #7: `apiKey` now outranks a provider-supplied `authorization` header (Low)

The inversion is fixed, but the new precedence in `summaryHeaders` (`extensions/index.ts:348`) puts
`auth.apiKey` **last**, so it overrides an `authorization` header the provider returned in
`auth.headers`. pi does the opposite: the OpenAI SDK's `Bearer apiKey` is a default that
`defaultHeaders` (which carry `auth.headers`) override — see `getClientApiKey`
(`pi-ai/dist/api/openai-completions.js:34`, which exists precisely for header-auth providers) and
`createClient` (`:534`), which does `Object.assign(headers, optionsHeaders)` last before handing
them to `new OpenAI({ apiKey, defaultHeaders: headers })`.

Verified behaviour of the current code:

| Provider shape | Extension sends | pi sends |
|---|---|---|
| `apiKey` only | `Bearer KEY` | `Bearer KEY` ✓ |
| `headers.authorization` only, no `apiKey` | `Bearer OAuth-TOKEN` | same ✓ |
| **both, different values** | `Bearer KEY` | **`auth.headers` value** |

Narrow exposure, but the fix is one line: set `headers.authorization` from `apiKey` *before* the
`[captured, auth.headers]` loop instead of after it.

---

## Verified good

- **Encoder parity is now real.** Ten differential cases against `convertMessages` all match, including
  the ones that previously broke: orphaned call at end, orphaned call before a user message, partial
  results (one of two answered), aborted turn with calls, an aborted call whose result arrives late,
  two back-to-back assistants, duplicate results for one id, and null/undefined content throughout.
  `closePending()` is placed exactly where pi-ai places `closePendingToolCalls()` — on `user`, on
  `assistant` *before* the error/aborted skip, and at the end.
- **Header scoping works end-to-end.** `pendingHeaders` holds a request's headers until its payload
  event says whether it was an agent turn, so pi's own summaries and another extension's requests
  contribute nothing; fresh `auth` outranks captured values; `content-length`, `host`, `connection`,
  `keep-alive`, `transfer-encoding` are stripped after merging, case-insensitively.
- **Idle timeout behaves.** Against a stream that stalls after one chunk it aborts with
  `no data from the server for 0.4 s`; an outer pi abort still wins and is not masked by the idle
  reason; a clean finish leaves no pending timer (the process exits immediately).
- **Settings writer is sound.** `0600` survives a `setThreshold` round-trip; a symlink planted at the
  old deterministic temp path is no longer followed; no temp files are left behind on success or failure.
- **`isLlamaCpp` caching is a sensible split** — a >5 s list is cached as `false` so it cannot cost
  5 s per compaction, while a refused connection is re-asked cheaply. Note the silent degradation this
  implies: a briefly slow llama.cpp server gets `llamaCpp: false` for the rest of the session, so
  `enable_thinking: false` is never sent. It is at least visible in `details.hotCompact.llamaCpp`.
- **The outer `hotCompact` try/catch** closes the class of bug that #3 was, and still respects abort.
- **`piSetting`'s project-over-global lookup** is equivalent to pi's `deepMergeSettings` for the two
  scalar paths it reads.
- `LICENSE` added (`5ff0e3c`), matching the `package.json` declaration.

## Suggested next steps

1. **N1** — parse `httpIdleTimeoutMs` the way pi does; add the three string-form tests.
2. **#7 residual** — move the `apiKey` assignment before the header merge loop.
3. **#11** — swap `withLock` for `proper-lockfile`.
4. **#6, #13** — small hardening items.

---

## Original review (at `511d5b4`)

Retained below for the record. Severity ordering; each finding was reproduced by execution.

### Bugs

1. **Orphaned tool calls sent without results (High).** `encodeMessages` had no equivalent of pi-ai's
   second pass in `transformMessages` (`transform-messages.js:138`) that inserts a synthetic
   `toolResult` per unanswered `toolCall`. The replay ended with an assistant `tool_calls` message and
   no matching `role:"tool"` message → HTTP 400.
2. **Aborted/errored assistant messages replayed (High).** pi-ai skips `stopReason === "error" |
   "aborted"` (`transform-messages.js:172`): *"Replaying them can cause API errors."* `encodeAssistant`
   ignored `stopReason`. Also produced spurious encoder-drift warnings.
3. **`content: null` threw out of `hotCompact` (Medium-High).** `msg.content.filter` with no null guard;
   not an `Unencodable`, so the `catch` rethrew and pi's runner logged a generic extension error — no
   clean fallback, no `hot-compact-fallback` entry.
4. **Provider not in the model-change check (Low).** `payload.model !== model.id` only; two providers
   sharing a model id passed.
5. **`isLlamaCpp` never cached negative lookups (Low).** Every compaction paid the 5 s timeout against
   an unreachable `/models`.
6. **`buildSummaryBody` invents `max_completion_tokens` (Low).**

### Security

7. **Captured headers overrode freshly-resolved auth (Medium).** `state.headers` was replaced by every
   `before_provider_headers` event while `state.payload` was filtered by `isAgentPayload` — pi's own
   compaction, branch summarization, `summarizeForBugReport` and the cache warmer all fire the headers
   event (`pi-ai/dist/models.js:437`) but not the payload event. Reproduced: the summary went out with
   a stale `Authorization`, overriding the resolved key. Two consequences: OAuth token expiry → 401,
   and another provider's credentials replayed to the current model's base URL.
8. **Insecure temp file in `setThreshold` (Low).** Predictable `settings.json.hot-compact.tmp`, no `wx`;
   a planted symlink caused an arbitrary file overwrite (reproduced).
9. **Rename widened the file mode (Low).** `0600` → `0644` after one `/hot-compact threshold 75%`.
10. **Case-sensitive `content-length` delete (Low).** A captured `Content-Length` survived and `fetch`
    failed outright (reproduced against a live server).
11. **`withLock` races (Low).** Stale-steal plus unconditional `finally rmdirSync` can delete another
    process's lock; `Atomics.wait` blocks the event loop up to 5 s; temp file leaked on rename failure.
12. **No idle timeout on the summary fetch (Medium).** Only `event.signal`; pi gives its own requests
    `httpIdleTimeoutMs` (default 300 s). A stalled server hung compaction indefinitely.
13. **Untrusted content persisted (Informational).** 200 chars of message content in `firstMismatch`,
    300 chars of response body in errors, both written to the session file.

### Notes

- Test gaps mapped exactly onto #1–#3: no `stopReason: "aborted" | "error"`, no unanswered tool call,
  no `content: null`.
- `any` throughout defeats the type system against the shapes this extension is most exposed to; the
  runtime encoder check covers message encoding only, not `preparation`, `usage`, or auth.
- Solid and kept: the captured payload is never mutated; `collectFiles` mirrors pi's `!fromHook`
  carry-over rule (`compaction.js:21`); `toUsage`'s `totalTokens` matches pi's convention; the
  fallback surface is broad and each fallback is recorded; `parseThreshold`/`describeThreshold`
  rounding always leaves room; `globMatch` escapes metacharacters properly.
- On prompt injection: the summary is a raw `fetch`, so a hijacked model's tool calls never execute,
  and `outcome.toolCalls` triggers a fallback. The residual risk is a poisoned *summary* persisting —
  inherent to compaction, somewhat larger here because full tool results reach the model.
