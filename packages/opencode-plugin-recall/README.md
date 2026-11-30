# opencode-plugin-recall

Restores recent conversation context after compaction. Reads the complete, uncompacted transcript from OpenCode's SQLite database, renders a compact low-verbosity summary, and writes it to the session instruction `recall.messages` whenever `session.compaction.ended` fires. Everything stays local; no message content is uploaded.

## Injection policy

- `recall.messages` is rewritten only after a completed compaction, on the first request that follows it. Ordinary prompts, background pre-compaction summaries and reverts do not rewrite it.

- By default the newest **50 user turns** are injected after compaction. The rendered block is capped at **50,000 characters** (`maxChars`).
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
