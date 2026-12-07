# Measurements

## Reuse on a real compaction

Three `read` turns (PRD.md, two pi docs), then a compaction, then a question only the summary can
answer (2026-10-16):

| Server | Context | Prompt tokens reused | Summary | Time |
|---|---|---|---|---|
| Halogen 0.18.3, Qwen 3.8 Flash Next | 28,051 | 28,029 of 28,288 (99%) | 1,161 tokens | 30 s |
| llama.cpp, Spark X2.5 4B Q8_0 (n5-pro) | 30,620 | 30,619 of 30,873 (99%) | 1,294 tokens | 92 s |

Both answered the follow-up correctly from the compacted context.

Pi's default compaction on the same Spark session took about 70 s: its summary request had only
1,379 input tokens, because every tool result is cut to 2,000 characters, so the summarizer saw the
first 2,000 characters of PRD.md. At this size generation dominates both, and the hot path is not
faster; what it buys is a summary of the full context. It should also win on time in long sessions,
where pi's re-serialized text (hundreds of tool calls and results) has to be processed from
scratch, but that is not measured yet.

## Cut point vs. the whole conversation

The summary stopping at pi's cut point, against the whole conversation (`summarize_kept: true`), on
Halogen with Qwen 3.8 Flash Next, thinking low (2026-10-27). Each session is three turns that read
one ~13K-token file each, followed by a compaction (about 62K tokens before it) and a question about
the codeword in each file:

| Summary covers | Prompt tokens reused | Summary + reasoning | Time | Codewords recalled |
|---|---|---|---|---|
| Up to pi's cut point (8 of 14 messages) | 41,443 of 41,877 (99.0%) | 260 + 149 tokens | 12.0 s | 3/3 |
| The whole conversation | 61,779 of 62,191 (99.3%) | 392 + 186 tokens | 16.4 s | 3/3 |

The cut request is a prefix of the one Halogen cached, so only the instruction was new in both
runs, about 430 tokens. Pi cut in the middle of the second turn, so the first two files' codewords
were only in the summary. pi kept about 12K tokens either way. To repeat it:
`tools/paid-compact-check.py halogen-flash-server/halogen-qwen3.8-flash-next --local --turns
--files 3 --thinking low`, and again with `--settings '{"summarize_kept": true}'`.
