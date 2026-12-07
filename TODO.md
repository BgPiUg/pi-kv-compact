# TODO

Not yet seen live:

- a `pi-workflow-research` run on these models;
- a hot Anthropic compaction: `opencode-go/claude-haiku-5-5` falls back on
  `supportsMidConvoEffort`, and the direct Claude models tried are disabled for this account.

## How to verify

A pi session on each model past its trigger, then `/hot-compact status`: the compaction is hot,
the reuse is near the context size, and a follow-up question that only the summary can answer
gets the right answer (the three-`read` check in [Measurements](docs/measurements.md)). Then a
pi-workflow-research judge or take on that model; none has compacted yet, so a forced `/compact`
in a long session is the practical test.
