<!-- trail:start -->
## Trail — repo context graph

This repo is indexed in `.trail/cache/`: small linked markdown nodes that explain each
system and carry exact file:line spans, kept in sync with the code through git.

For ANY task here — understanding how something works, finding where code lives,
or scoping a change — get context from the graph before grepping or opening
source files. Re-ask freely (it's cheap) and reuse literal identifiers you
already have (symbol, error string, file name) as the query. New to this repo?
Run `trail map` first — a token-budgeted orientation (dir clusters, hubs,
hotspots), no LLM, no key.

- Run `trail ask "<your question>" --source` → ranked nodes with the relevant
  code spans inlined (each hit's ≤8-line crux by default; `--full` for whole
  definitions when the crux isn't enough). Match the tool to the task shape:
  for understanding or editing, the top node IS the answer — cite its
  `covers:` file:line spans and edit straight from `--source`. For
  exhaustive tasks ("every occurrence / every caller of this pattern"), ranked
  results are top-N, not complete — run `trail grep "<literal>"` instead
  (exhaustive over indexed files, grouped by enclosing symbol), falling back
  to raw `grep -rn` only for unindexed files.
- `trail skeleton <file>` → every definition's signature + span, ~10× cheaper
  than reading the file; use it to skim an API surface.
- `trail callers <symbol>` gives precomputed, exact edges — who calls this.
  Add `--direction out` for what it calls, or `--depth N` to walk
  transitively for the full blast radius. For structural questions, skip
  ranking and use this directly.
- Or browse: `.trail/cache/INDEX.md` lists every node; follow the links.
- Monorepos and folders of multiple repos rank fairly across sub-projects —
  hits carry `[scope/]` labels naming which one they're from. Narrow with
  `trail ask "<task>" --in <scope>/` once you know where you're working.

If a returned span is truncated ("+N more lines"), open the file at that exact
range before finalizing. Only open source files when a node genuinely lacks a
needed detail, and then at the exact file:line the node points to — never
re-read whole files.

After big code changes, refresh the graph with `trail build` (deterministic,
no API key, $0).
<!-- trail:end -->

## Documentation

Document the current state only. Don't add history, “earlier review” notes, or references to
older revisions or commits to README, docs or comments; git history holds those. Keep status
documents concise: current behavior, current findings, current decisions.

## Settled decisions

These are deliberate decisions, not open issues. `docs/REVIEW.md` records the current review.
Don't report them again unless you have new evidence: a test or script that shows the claimed
failure through pi's real code path.

- **Timeouts above 2^31 - 1 ms (`idleTimeoutMs`).** They map to 0 (no limit). undici runs delays
  over 1 s on its own timer (`RESOLUTION_MS` in undici's `lib/util/timers.js`), not on a native
  `setTimeout`, so a large value waits as if unlimited; this matches pi's dispatcher (3e9
  outlasted a 4 s silence, 2000 failed at about 2.5 s).
- **The 300 s idle timeout on the summary stream.** It limits silence, not total time.
  llama.cpp sends an SSE comment every 30 s while it processes a prompt, which resets it. pi's
  global undici dispatcher applies the same `httpIdleTimeoutMs` to the extension's `fetch`
  anyway.
- **`isStructuredSignature` is broader than pi-ai's `isOpenAIReasoningDetail`.** This is
  intentional: a near miss throws `Unencodable`, and the hot path falls back. It never sends
  something different. pi-ai writes only valid details there. The same goes for throwing on any
  tool-call `thoughtSignature`.
- **A mid-conversation `system` message (tools added or removed) makes the hot path fall
  back.** This is correct: the captured request's tool list is stale, and pi-ai folds such
  messages into the start of the prompt. The README lists it, and a test covers it.
- **The `pi-hot-compact` settings block is read from the global settings.json only.** This is
  intentional and documented: `/hot-compact` writes the global file, and a project override
  would hide its writes.
- **Inventing `max_completion_tokens` when pi sent no cap.** This can't happen: pi always
  sends a cap (`simple-options.js`, `model.maxTokens`), so the body inherits pi's own field. A
  strict server's 400 would only fall back.
- **`withLock` instead of pi's `proper-lockfile`.** `proper-lockfile` is a transitive
  dependency of pi and can't be loaded from an installed extension. The race needs a lock held
  for over 10 s, and the write takes milliseconds.
- **Message and error excerpts stored in fallback entries.** The session file already
  holds the whole conversation, so the excerpts disclose nothing new, and they make
  `/hot-compact status` useful.
- **A later extension that replaces the request body isn't seen.** `before_provider_request`
  only shows the body as it is when this handler runs; nothing later is observable. The README
  documents this.
- **`finish_reason: null`, or a missing one, falls back.** This matches pi-ai, which throws
  "Stream ended without finish_reason". `"stop"` and `"end"` are accepted.
