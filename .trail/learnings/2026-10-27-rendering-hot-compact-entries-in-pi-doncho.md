---
title: "Rendering hot-compact entries in pi's transcript (registerEntryRenderer)"
author: Doncho
date: 2026-10-27
branch: master
cost: { minutes: 3, tokens: 71271 }
touches:
  - extensions/commands.ts
  - extensions/index.ts
  - package.json
---

## Decided
- Pi's `[compaction]` line is a hardcoded core component (`createCompactionSummaryMessage`) that shows only `tokensBefore`; extensions add a separate `type: "custom"` entry and render it with `pi.registerEntryRenderer` (Box/Text from `@earendil-works/pi-tui`, which pi's extension loader maps). pi 1.4.0 does render compaction `usage` as a "Compaction: N tokens billed" notice when cache-miss notices are on.

## Tried and ruled out
- Appending the success entry inside `session_before_compact`: pi runs every handler and the last one returning a result wins, and an abort after the hook throws "Compaction cancelled". So the entry can claim a compaction that never landed.

## Decided
- Append the success entry from `session_compact` (emitted before `compaction_end`, which rebuilds the chat) when `compactionEntry.details.kvCompact` is set.

## Watch out
- Older `kv-compact-fallback` entries carry only `data.reason`; a renderer must fall back to it or old sessions show empty boxes.
- On resume, `rebuildChatFromMessages` renders the compaction first, then kept entries, so a custom entry appended just before the compaction appears after the kept messages, not beside `[compaction]`.
- Tests run TS via node strip-types (no type check) and the new code sits in try/catch; a bad identifier there fails silently, so assert the entry in a test.
- `node_modules/@earendil-works/*` is a symlink to the installed pi release (1.4.0) while package.json pins 1.3.0; `pi-tui` isn't a devDependency.
