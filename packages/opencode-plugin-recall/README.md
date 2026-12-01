# opencode-plugin-recall

Restores the conversation that compaction summarized away. Reads OpenCode's SQLite transcript, renders a compact low-verbosity block, and maintains the session instruction `recall.messages`. Everything stays local; no message content is uploaded.

## Injection policy

- Only turns **before the newest completed compaction's kept tail** (`metadata.keepID`) are injected. Everything from the kept tail on is still in the agent context verbatim, so it is excluded and never repeated in recall.
- Images that sit in the kept tail are listed by ID only, so they stay recoverable through `recover_image_from_message_by_id` without repeating their message text.
- When a compaction leaves nothing outside its kept tail, the instruction is removed instead of injecting an empty or duplicated block.
- The newest **50 summarized user turns** are injected, capped at **50,000 characters** (`maxChars`).
- `recall.messages` is written on the first **primary** request after a newer completed compaction: the continuation step of an automatic compaction, or the next prompt after `/compact`. Later steps of the same turn re-inject the persisted block if the instruction snapshot is stale.
- Background pre-compaction summaries, title/generate requests and ordinary prompts do not rewrite it. A revert that deletes the compaction clears the stale block on the next primary request. Retries happen on the next primary request if the write or status persistence fails.
- No history is dropped to avoid duplication with Important memories. The injected text explicitly notes that repeated turns are the same past events, not new work.
- `strategy: "important"` is an opt-in mode that injects only turns curated into Important memories; the default `"recent"` injects the newest turns regardless of curation.
- This plugin and `opencode-plugin-memories` are fully independent: each can be enabled or disabled on its own via `enabled: false` or `features.recall` / `features.memories`.

## Tools and command

- `recover_image_from_message_by_id({ ids: string[] })` — restores images shown as `Image-U<seq>.<index>` into temporary files; returns a JSON object mapping each ID to an absolute path.
- `recall_last_messages({ offset, limit })` — not exposed to the model by default; enable with `exposeRecallTool: true`.
- `/recall status` — shows the last injection time, turn count, character/estimated token count and image references.

## When to enable `recall_last_messages`

Leave it disabled for normal sessions: the injection after compaction already restores recent context. Enable it for very long tasks where the model must deliberately page farther back than the injected window, or when the user explicitly asks the agent to re-read earlier turns.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-recall",
    "options": {
      "injectLimit": 50,
      "strategy": "recent",
      "exposeRecallTool": false,
      "maxChars": 50000
    }
  }]
}
```
