# opencode-plugin-memories

Curate important messages from the current session into a dedicated session instruction named
`Important memories`. Memories are **session-scoped only** — project-wide and global conventions belong in
`AGENTS.md` rule files, not here. All data stays local.

Open the panel with `Ctrl+Shift+M` (or `/memories`). Browse every user message in the session, including
messages from before compactions. A turn owns **all** agent replies until the next user message, even
fragments produced after background-work notifications.

## Injected format

- The user message is stored verbatim.
- The agent side is one reference: `AGENT: A<user-seq>`.
- Read the full agent reply with
  `read_agent_reply_for_important_memory_only({ ids: ["A12"] })`. The tool returns assistant text
  and tool-call summaries, not raw tool output.
- Read a truncated user message with
  `read_user_message_for_important_memory_only({ ids: ["U12"] })`.
- Recover images with `recover_image_for_important_memory_only({ ids: ["U12.0"] })`.

The same `U`/`A` ID design is shared with `opencode-plugin-recall`; each plugin has its own explicit tool names. Both can run alone.
The panel's `Tab` detail view still shows the full agent text; only the injected instruction uses references.
See [the shared design note](../../docs/agent-reply-references.md) for ID, revert, and fork behavior.

## Panel shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+X` | Toggle the focused user message |
| `Ctrl+B` / `Ctrl+U` | Select all visible / clear selection |
| `Ctrl+A` | Save selected turns |
| `Ctrl+E` / `Ctrl+T` | Apply note / tags to the focused memory |
| `Ctrl+D` | Delete memory (press twice to confirm) |
| `Ctrl+F` | Show only messages with images |
| `Ctrl+G` | Show the exact instruction preview (text, chars, tokens, last update) |
| `Ctrl+Y` | Set memory TTL in minutes (press twice: focus, then apply) |
| `Ctrl+R` | Refresh |
| `Enter` / `Tab` | Full detail / switch view |
| `F1` / `Esc` | Help / close or return from detail |

## Lifecycle

- The instruction is capped at `maxChars` (default 50,000); `maxUserChars` (default 16,000) caps one user
  message, and the oldest memories are dropped first.
- TTL expiry removes the memory and refreshes the instruction on the next request.
- A revert trims curated turn sequences to surviving user messages; an entry with no surviving turns is
  removed, and the instruction is rebuilt or removed. Cached extracted images for the session are cleared.
- A fork removes the child's curated state and instruction; parent memories are not inherited. Session
  deletion removes the state, instruction, and cached images.
- An instruction written by an older release is rebuilt once when the next primary request sees a stale format.
- This plugin works independently of `opencode-plugin-recall`; either can be enabled on its own.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-memories",
    "options": {
      "agentMode": "reference",   // "reference" | "digest" | "full"
      "maxChars": 50000,
      "maxUserChars": 16000,
      "keybind": "ctrl+shift+m"
    }
  }]
}
```
