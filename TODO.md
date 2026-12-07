# TODO

Open review leftovers (all minor, none reachable today):

- **Anthropic F2:** thinking produced by a different model is replayed as thinking instead of
  being dropped. Unreachable: a model change falls back.
- **DeepSeek F1:** `compatFlag` treats an explicit `null` compat value as false, where pi-ai
  treats it as unset (and falls through to detection). It needs a hand-written `models.json` to
  hit, and costs cache reuse, not correctness.
- **DeepSeek F3:** the encoder does not mirror pi-ai's cross-model thinking drop. Also
  unreachable.

Not yet seen live: a DeepSeek summary that reasons, a compaction after a long thinking history,
and a `pi-workflow-research` run on these models.

## How to verify

A pi session on each model past its trigger, then `/hot-compact status`: the compaction is hot,
the reuse is near the context size, and a follow-up question that only the summary can answer
gets the right answer (the three-`read` check in [Measurements](docs/measurements.md)). Then a
pi-workflow-research judge or take on that model; none has compacted yet, so a forced `/compact`
in a long session is the practical test.
