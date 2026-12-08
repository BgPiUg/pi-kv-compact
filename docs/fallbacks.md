# When it falls back to pi's compaction

It returns nothing, and pi compacts as usual, when:

- the compaction is overflow recovery (the context no longer fits, so neither would the replay);
- no request was captured in this process since the session started, last compacted or moved in
  the session tree (`/tree`): a fresh `pi -p` that compacts before its first request, or a second
  compaction with no request in between. Pi also checks after each run, in the same process, so a session normally compacts at the end
  of the run that crossed the trigger, while the cache is warm;
- the captured request belongs to another session in this process (a subagent's), or the current
  session cannot be named to check it;
- the model, its provider or its API changed since the captured request, or its API is neither
  `openai-completions` nor `anthropic-messages`;
- `reasoning: "off"` is set on an `anthropic-messages` model: turning thinking off there means
  rewriting the captured `thinking` block, and the cache is keyed on the whole rendered prompt,
  so the reuse this path exists for would be gone;
- pi added a system message since the captured request (tools were added or removed, for example by
  an MCP server connecting): the captured request's tools and prompt start no longer apply;
- the model's `compat` sets a flag that changes the encoding and is not reproduced
  (`requiresThinkingAsText`, `requiresAssistantAfterToolResult`, `requiresToolResultName`, and
  `supportsOpenAIGrammarTools`, which makes pi send `type:"custom"` tool calls; on
  `anthropic-messages`, `supportsMidConvoEffort`, `supportsMidConvoSystemMessages` and
  `supportsMidConvoToolChanges`, each of which puts markers in the transcript that this extension
  cannot place back where pi puts them);
- the credential is a Claude Code OAuth token (`sk-ant-oat…`), which pi-ai pairs with a tool-name
  rewrite (`toClaudeCodeName`) that a raw replay would not carry;
- the window leaves the summary less than `min_tokens` of room over the context (at pi's default
  reserve, a turn that crosses the trigger by more than about 3K tokens), or leaves it nothing at
  all with the floor dropped;
- a message since the captured request cannot be encoded (an image in a tool result, structured
  reasoning details, a user image pi would not send because the model takes no images or
  `images.blockImages` is on);
- the summary request fails, sends nothing for pi's `httpIdleTimeoutMs` (300 s unless set; 0 or
  `"disabled"` turns it off; llama.cpp's keep-alive comments, every 30 s while it processes the
  prompt, count as data), calls a tool, hits its cap (the reason names it), ends without
  `finish_reason: "stop"` (or `"end"`, which pi-ai takes as a stop too; cut off, or stopped by a
  content filter) or comes back empty. On `anthropic-messages` the same rules read the API's own
  fields: only `end_turn` is a stop, and a stream with no `stop_reason` is a fallback;
- anything else goes wrong (an unexpected error).

Each fallback says why, in the UI or on stderr in `pi -p`.
