# Commands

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
