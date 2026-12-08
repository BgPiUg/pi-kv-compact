# Security

This is the trust model of pi-kv-compact: what it sends, what it stores, and what it does
not protect against.

## What leaves the machine

- **The summary request.** It is the last request pi sent for the current model, replayed to
  the same endpoint (`auth.baseUrl ?? model.baseUrl`), plus the messages since then (or cut
  at pi's cut point when that can be verified) and a summary instruction. The conversation
  therefore goes only to the provider pi already sent it to.
- **The model-list probe.** Only when `reasoning: "off"` is set on an `openai-completions`
  model, a `GET {base}/models` goes to the same endpoint to see whether the server is
  llama.cpp. It is asked once per base URL and model, and again after a transient failure.
- Nothing else. There is no telemetry, no analytics and no other network destination.

The summary request and the probe do not follow redirects: a 3xx is a failed request. This
matters because fetch keeps `x-api-key` across a cross-origin redirect and re-sends a
307/308 body.

## Credentials

- The key and provider headers are resolved fresh from pi's model registry for every summary
  request; they win over anything captured from the earlier request.
- Captured credential headers are never replayed: `authorization`, `proxy-authorization`,
  `cookie`, `cookie2`, `x-api-key`, `api-key`, `x-goog-api-key`, and names that look like a
  credential (`cf-aig-authorization`, `x-amz-security-token`, `private-token`, ...).
- A Claude Code OAuth token (`sk-ant-oat...`) is refused: pi-ai pairs it with a tool-name
  rewrite the replay would not carry.
- `content-length`, `host`, `connection`, `keep-alive` and `transfer-encoding` are dropped.

The name-based filter is a heuristic, not a guarantee: a credential under a name with none
of those words would be replayed. The request is pinned to the same provider and model, and
redirects are refused, so the captured value cannot reach a different origin.

## What is stored

- The compaction summary, with pi's file lists, in the session file.
- Companion session entries: `kv-compact-result` (cache reuse, summary/reasoning split,
  timings) and `kv-compact-fallback` (the reason, with a short server-error excerpt).
- `/kv-compact threshold N%` writes `compaction.modelOverrides[...].reserveTokens` to the
  global `settings.json`. The write is locked, atomic, keeps the file's mode and does not
  follow a planted temp file or symlink.

## Trust boundaries

- **The configured provider endpoint** is trusted with the conversation and the key. It
  already receives both for normal turns.
- **Model output is untrusted.** The summary is model output; terminal sequences are
  stripped before it is stored or shown, but its text can still repeat instructions injected
  through the conversation. That is inherent to compaction.
- **Session files are untrusted input.** Entry renderers strip terminal sequences at render
  time, so an old or crafted entry cannot inject them either.
- **Local settings and the working directory** are trusted as pi trusts them.

## Reporting

Report a vulnerability privately to dgunchev@gmail.com or through
[GitHub security advisories](https://github.com/BgPiUg/pi-kv-compact/security/advisories/new).
Supported versions: the latest 0.9.x release. The 1.0.0 line will state its own support
window.
