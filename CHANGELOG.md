# Changelog

## 0.1.1 (2026-12-07)

- Built and tested against pi 1.8.0.
- The summary cost follows pi-ai 1.8.0's `calculateCost`: it carries
  `totalFromProvider: false` and prices image output tokens the way 1.8.0 does.

## 0.1.0 (2026-12-07)

- First public release, as `pi-kv-compact` (the project itself is pi-hot-compact). The exact
  `pi-hot-compact` name on npm belongs to another compaction extension.
- Hot compaction for `openai-completions` and `anthropic-messages`: replay the captured request,
  append what changed, and summarize on the server's warm prefix.
- Settings, built-in per-model profiles, `/hot-compact status|threshold|help`, and fallbacks to
  pi's own compaction with a recorded reason.
