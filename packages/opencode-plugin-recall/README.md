# opencode-plugin-recall

Restores the conversation that compaction summarized away. Reads OpenCode's SQLite transcript, maintains the
session instruction `recall.messages`, keeps user text, and references agent replies by stable ID. Everything stays
local; no message content is uploaded.

## Injection policy

- Only turns **before the newest completed compaction's kept tail** (`metadata.keepID`) are injected. Everything
  from the kept tail on is still in the agent context verbatim, so it is excluded.
- **User messages are kept.** Each turn is rendered as the user's text plus `AGENT: A<seq>`. Agent text, tool calls,
  tool names, arguments, and outputs are not injected.
- Read full details with `read_agent_reply_for_recall_message_only({ ids: ["A12"] })` (JSON: assistant text events
  and raw tool call input/output/status). Read a user message by ID with
  `read_user_message_for_recall_message_only({ ids: ["U12"] })` (JSON: full text and file metadata). Recover images
  with `recover_image_for_recall_message_only({ ids: ["U12.0"] })`.
- The block is **size-driven**: `maxChars` defaults to 64K characters (65,536). Whole turns are taken from newest to
  oldest; the newest summarized turn is always kept even when it alone exceeds the budget, and older turns are
  omitted whole. User messages are not truncated.
- `recall.messages` is written on the first **primary** request after a newer completed compaction. Later steps of
  the same turn re-inject the persisted block if the instruction snapshot is stale.
- Background pre-compaction summaries, title/generate requests and ordinary prompts do not rewrite it. A revert that
  deletes the compaction clears the stale block. Retries happen on the next primary request if the write or status
  persistence fails; an unchanged durable entry is never rewritten.
- This plugin and `opencode-plugin-memories` are independent. They share the same `U`/`A` ID design but own
  per-instruction tool names; either can be enabled alone.

## Agent references and lifecycle

`U<seq>` and `A<seq>` use `session_message.seq`, not a hash or an order counter:

- multiple compactions keep the same IDs for surviving rows;
- a revert deletes rows, so deleted IDs return `null`;
- a fork copies rows with the same seq, so copied turns keep the same IDs in the child; the child does not inherit
  the parent's recall instruction and rebuilds its own on the first primary request;
- a deleted session removes the instruction, status, and temporary images; revert and fork also clear cached image
  files for that session.

The detail tools query only one turn with bounded queries (`session_message(session_id, seq)` and
`session_part(message_id, ordinal)`). They do not load the whole transcript. OpenCode may save an oversized tool
result to a file according to its own output limits; the plugin itself does not truncate the detail JSON.
See [`docs/agent-reply-references.md`](../../docs/agent-reply-references.md) for the design and SQL shape.

## Tools

- `read_agent_reply_for_recall_message_only({ ids: string[] })` — reads an agent reply by `A<seq>` ID in this
  session; returns full JSON: assistant text events and raw tool call input/output/status.
- `read_user_message_for_recall_message_only({ ids: string[] })` — reads a user message by `U<seq>` ID in this
  session; returns full JSON text and file metadata.
- `recover_image_for_recall_message_only({ ids: string[] })` — restores `Image-U<seq>.<index>` images into
  temporary files.

## Panel and footer

When this plugin has injected turns, its TUI contributes a separate footer segment:
`recall 11 turns · 1104 chars`. Clicking it opens the panel. An empty footer segment is omitted.

- `/recall` also opens the panel.
- The list is read-only and shows the turns **currently present in the injected instruction**:
  `U<seq>`, the user's text, and the date. Agent text and tools are not shown.
- `Ctrl+G` toggles the list and the exact stored `recall.messages` instruction, including its heading
  and tool notes. The instruction view also shows the plugin's turn and character counts; it never
  includes the `<context>` wrapper.
- This plugin never renders the Memories footer or panel; enabling only one plugin shows only that
  plugin's footer.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-recall",
    "options": {
      "maxChars": 65536
    }
  }]
}
```

Instructions written by an older release (old image tool name / old format) are migrated once on the first primary
request after upgrade; the status stores the new format version.
