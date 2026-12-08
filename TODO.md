# TODO

## 1.0.0

- [ ] CI once `tests/mock_llm` is reachable from the public GitHub mirror: it is an SSH
      submodule on g17 today, so a public checkout cannot init it.
- [ ] Live check: direct Anthropic API (the opencode proxy is checked).
- [ ] Live check: OpenAI.
- [ ] Live check: OpenRouter.
- [ ] Live check: Kimi.
- [ ] Document the stable API surface (settings, command, entry types, `details.kvCompact`)
      and the semver policy.
- [ ] Refresh the measurements; long-session time is still unmeasured.
