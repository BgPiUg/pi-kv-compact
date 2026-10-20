## Rules (all pi-hot-compact tasks)

- Spec: the matching section of `TODO.md`. Where it gives pi-ai line numbers, pi-ai's code in
  `node_modules/@earendil-works/pi-ai/` (pi 1.3.0, kept at that version) wins over the TODO.
- Tests run with `npm test`. Each behaviour gets a test that fails without the fix (revert the
  code, see it fail).
- Encoders are tested against pi-ai's own `convertMessages`, as `tests/encode.test.ts` does, not
  against hand-written expectations.
- Requests are tested against **mock_llm** (`tests/mock_llm`, a git submodule; start it with
  `startMock()` from `tests/mock.ts`, see `tests/mock.test.ts`). It is the reference for what a
  server reports: prefix-cache reuse, usage fields, SSE framing, errors. Use `--engine` and the
  other flags its `mock_llm/README.md` and `SPEC.md` list. A recorded fake `fetch` is fine for
  what the mock cannot produce (a stream cut mid-way, a malformed event); say why in the test.
  Do not change the submodule: a mock gap is reported as a finding for the mock, not patched.
- Tests never call a live server and never read provider keys (`~/.pi/agent`,
  `~/.local/share/opencode`). The sandbox has network access; that does not make it allowed.
- Anything the hot path cannot reproduce byte for byte falls back to pi's compaction with a
  reason; it never sends a different encoding.
- `AGENTS.md`'s "Settled review points" stay settled.
- README, `/hot-compact help` and `status` stay in step with the behaviour.
- Real-server checks (cache hits through opencode's proxy, a live compaction) are done by hand
  after the runs; list what is left for them under "Not done by the loop" in the report.
