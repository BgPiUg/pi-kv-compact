# Development

```sh
npm install --ignore-scripts   # pi 1.8.0 as a dev dependency, for convertToLlm and the reference encoder
npm run verify                 # tsc --noEmit + node --test (Node >= 22.19, TypeScript type stripping)
make help                      # the other targets: link to the installed pi, compact-check, pack, publish, clean
```

Node >= 22.19 is pi's own requirement. `make verify-matrix` runs the suite in Fedora 45
containers against the installed pi releases on Node 22 and 24 (podman required;
`PI_VERSIONS` and `NODE_PKGS` override the matrix). Last run 2026-12-08:

| pi | Node 22.23 | Node 24.22 |
|---|---|---|
| 1.7.0 | 268 pass | 268 pass |
| 1.8.0 | 268 pass | 268 pass |

The mock server is the `tests/mock_llm` submodule: `git submodule update --init` if
`tests/mock.ts` says it is missing. Start it with `startMock(args)` and stop it in the test's
`after()`; `--engine` picks the personality (`llama`, `halogen`, `deepseek`, `anthropic`).

To check the Anthropic path by hand against the mock, warm a prefix and replay it with one message
appended, the way the summary request does:

```sh
cd tests/mock_llm && python3 -m mock_llm --port 8899 --engine anthropic --model claude-haiku-5-5 &
curl -s localhost:8899/v1/messages -H 'content-type: application/json' -d '{
  "model":"claude-haiku-5-5","max_tokens":8192,"stream":true,
  "system":[{"type":"text","text":"You are a coding agent.","cache_control":{"type":"ephemeral"}}],
  "messages":[{"role":"user","content":[{"type":"text","text":"Count the lines in a.txt.","cache_control":{"type":"ephemeral"}}]}]}' > /dev/null
curl -s localhost:8899/v1/messages -H 'content-type: application/json' -d '{
  "model":"claude-haiku-5-5","max_tokens":8192,"stream":true,
  "system":[{"type":"text","text":"You are a coding agent.","cache_control":{"type":"ephemeral"}}],
  "messages":[{"role":"user","content":[{"type":"text","text":"Count the lines in a.txt.","cache_control":{"type":"ephemeral"}}]},
             {"role":"assistant","content":[{"type":"text","text":"2 lines"}]},
             {"role":"user","content":"Summarize the above."}]}' > /dev/null
curl -s localhost:8899/__mock/requests | python3 -c 'import json,sys
for r in json.load(sys.stdin)[-2:]: print(r["cache"])'
kill %1
```

The second request reports `cachedTokens` equal to what the first wrote and `createdTokens` 0, the
same split as the recorded samples. Note the mock renders `max_tokens` as part of the prompt, so a
summary request with a *different* cap reads nothing back; real Anthropic keys the cache on the
prompt prefix and not on `max_tokens`. The tests keep the cap equal to the captured value so the
settings segment is unchanged.

Against the real service, `/kv-compact status` after a compaction shows the reuse; the check that
nothing diverged is the `encoder checks` line, which should read `N matched, 0 differed`.
