# opencode-plugin-recall

Restores the conversation that compaction summarized away. Reads OpenCode's SQLite transcript, maintains the
session instruction `recall.messages`, and keeps agent replies behind stable IDs instead of copying their tool
logs into the prompt. Everything stays local; no message content is uploaded.

## Injection policy

- Only turns **before the newest completed compaction's kept tail** (`metadata.keepID`) are injected. Everything
  from the kept tail on is still in the agent context verbatim, so it is excluded.
- **User messages are verbatim.** Agent replies are one reference: `AGENT: A<user-seq>`. This keeps the prompt
  focused on what the user actually asked for.
- Read an agent reply with `read_agent_reply_for_recall_message_only({ ids: ["A12"] })`.
  Read a truncated/omitted user message with `read_user_message_for_recall_message_only({ ids: ["U12"] })`.
  Recover images with `recover_image_for_recall_message_only({ ids: ["U12.0"] })`.
- The block is **size-driven**, not capped at 50 turns: `maxChars` defaults to 50,000, `maxInjectTurns` is a
  500-turn safety cap, and `maxUserChars` limits one user message to 16,000 characters. More than 100 user
  turns are included when they fit.
- `recall.messages` is written on the first **primary** request after a newer completed compaction: the
  continuation step of an automatic compaction, or the next prompt after `/compact`. Later steps of the same
  turn re-inject the persisted block if the instruction snapshot is stale.
- Background pre-compaction summaries, title/generate requests and ordinary prompts do not rewrite it. A
  revert that deletes the compaction clears the stale block. Retries happen on the next primary request if
  the write or status persistence fails; an unchanged durable entry is never rewritten.
- `strategy: "important"` injects only turns curated into Important memories; the default `"recent"` injects
  the newest summarized turns.
- This plugin and `opencode-plugin-memories` are independent. They share the same `U`/`A` ID design but own
  per-instruction tool names; either can be enabled alone.

## Agent references and lifecycle

`U<seq>` and `A<seq>` use `session_message.seq`, not a hash or an order counter:

- multiple compactions keep the same IDs for surviving rows;
- a revert deletes rows, so deleted IDs return `null`;
- a fork copies rows with the same seq, so copied turns keep the same IDs in the child; the child does not
  inherit the parent's recall instruction and rebuilds its own on the first primary request;
- a deleted session removes the instruction, status, and temporary images; revert and fork also clear cached
  image files for that session.

The detail tools query only one turn with bounded queries (`session_message(session_id, seq)` and
`session_part(message_id, ordinal)`). They do not load the whole transcript. See
[`docs/agent-reply-references.md`](../../docs/agent-reply-references.md) for the design and SQL shape.

## Tools and command

- `read_agent_reply_for_recall_message_only({ ids: string[] })` — reads the agent reply for
  `A<seq>` IDs shown in this session's recall message or a paged recall result; returns assistant text and
  tool call summaries, not raw tool output.
- `read_user_message_for_recall_message_only({ ids: string[] })` — reads the full user text and
  image IDs for `U<seq>` IDs shown in the recall message or a paged recall result.
- `recover_image_for_recall_message_only({ ids: string[] })` — restores `Image-U<seq>.<index>`
  images into temporary files.
- `recall_last_messages({ offset, limit })` — pages older summarized turns; exposed by default, disable with `exposeRecallTool: false`.
- `/recall status` — shows the last injection time, turn count, character/estimated token count, and image
  references.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-recall",
    "options": {
      "agentMode": "reference",   // "reference" | "digest" | "full"
      "maxInjectTurns": 500,      // safety cap; size is the real budget
      "maxChars": 50000,
      "maxUserChars": 16000,
      "strategy": "recent",
      "exposeRecallTool": true
    }
  }]
}
```

`injectLimit` is kept for old configs but no longer limits injection; use `maxInjectTurns` and `maxChars`.

Instructions written by an older release (full agent text / old image tool name) are migrated once on the first
primary request after upgrade; the status stores the new format version.
