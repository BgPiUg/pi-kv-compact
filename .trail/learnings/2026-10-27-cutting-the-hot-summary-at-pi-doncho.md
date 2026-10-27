---
title: "Cutting the hot summary at pi's cut point"
author: Doncho
date: 2026-10-27
branch: master
cost: { minutes: 14, tokens: 95285 }
touches:
  - README.md
  - extensions/commands.ts
  - extensions/index.ts
  - extensions/profiles.ts
  - tests/anthropic.test.ts
  - tests/extension.test.ts
  - tests/mock.test.ts
---

## Decided
- openai-completions: the replayed request is cut before the first kept message (`cutPoint` in extensions/index.ts). Layout of the captured request: [system/developer][previous summary, one user message, when prep.previousSummary][messagesToSummarize + turnPrefixMessages][kept]. The span is encoded with encodeMessages(convertToLlm(span)) and must JSON-equal the captured slice; otherwise the whole conversation is summarized (details.hotCompact.whole says why). Not a fallback to pi.
- anthropic-messages always summarizes the whole conversation: its cache is read at breakpoints, and pi's breakpoint is on the last message, which a cut drops. `summarize_kept: true` forces the whole conversation anywhere.

## Tried and ruled out
- Synthetic "No result provided" answers at the cut: not needed. pi's findValidCutPoints never cuts in front of a toolResult, so the span can't end on an unanswered call; if it ever did, encodeMessages would add one and the match check would reject the cut.

## Watch out
- prepareCompaction builds the span with getMessagesFromProjectedEntryForCompaction, which drops role "system" messages and compaction entries; pi-ai folds mid-conversation system messages into messages[0], which the match skips.
- When cut, the messages since the capture are all kept, so they are not encoded or appended; an unencodable one no longer forces a fallback.
- mock_llm (tests/mock.test.ts) reports LCP cache reuse; the cut request reused the first turn's prompt plus its answer.
