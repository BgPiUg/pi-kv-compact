# Changelog

## 0.9.0 (2026-12-08)

- Renamed the public names to match the package: the settings block is
  `pi-kv-compact` (was `pi-hot-compact`), the command is `/kv-compact` (was
  `/hot-compact`), the entry types are `kv-compact-result`/`kv-compact-fallback`,
  and the compaction details field is `details.kvCompact`. Existing settings
  blocks and old session entries are not migrated.
- Declared the tested range: pi `>=1.7.0 <2.0.0` and Node `>=22.19` (pi's own
  floor). The suite passes on pi 1.7.0 and 1.8.0 with Node 22.23 and 24.22 in
  Fedora 45 containers.
- Added `tsc --noEmit` for the extension sources and `tools/verify-matrix.sh`.
- Added [Security](docs/security.md) and the 1.0.0 TODO list, and narrowed the
  provider claims to the ones with a live check.

## 0.1.4 (2026-12-08)

- Credential-looking captured headers beyond the named set (`cf-aig-authorization`,
  `x-amz-security-token`, ...) are not replayed either.
- The summary text is stripped of terminal sequences before it is stored; one
  that is only control characters falls back as empty.
- A changed API, not only model or provider, falls back to pi's compaction.
- A session identity that cannot be read is reported as unknown, not as another
  session.

## 0.1.3 (2026-12-08)

- The summary request does not follow redirects, so the conversation and its headers
  cannot be re-sent to another origin.
- Captured credential headers (`authorization`, `proxy-authorization`, `cookie`,
  `x-api-key`, `api-key`, `x-goog-api-key`) are never replayed; only the freshly
  resolved credentials are sent.
- Terminal output from server errors and session entries is stripped of ANSI, OSC and
  control sequences before it is shown or recorded.
- The summary stream is capped at 8 MiB, and an error body is read up to 4 KiB.
- A code point split across the last stream chunk is flushed instead of dropped.
- The captured request is serialized once per turn for the re-send check.

## 0.1.2 (2026-12-08)

- On `anthropic-messages`, pi-ai's `betas` are sent as the `anthropic-beta` header
  instead of a body field the API rejects, so Claude models that need one compact hot.
- A compat flag set to `null` is treated as unset, as pi-ai's `??` does.
- Thinking blocks from another model are dropped before encoding, as pi-ai's
  `transformMessages` does, on both APIs.
- The README is split into topic docs under `docs/`, and the TODO is empty.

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
