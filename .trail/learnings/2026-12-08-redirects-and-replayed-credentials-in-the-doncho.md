---
title: Redirects and replayed credentials in the summary request
author: Doncho
date: 2026-12-08
branch: master
id: l-787fd6a3
scope: repo
status: active
src: agent
touches:
  - extensions/request.ts
  - extensions/index.ts
---

Node's fetch follows redirects by default. On a cross-origin 307 it drops authorization, cookie and proxy-authorization but keeps x-api-key, and it re-sends the body; a 302 keeps the headers too. So readSse and probeLlamaCpp pass redirect: 'error', and summaryHeaders never replays captured credential headers (authorization, proxy-authorization, cookie, cookie2, x-api-key, api-key, x-goog-api-key): getApiKeyAndHeaders already merges model.headers into the fresh auth headers, so only the captured non-credential routing headers are worth keeping.
