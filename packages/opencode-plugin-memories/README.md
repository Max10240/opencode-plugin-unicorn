# opencode-plugin-memories

Curate important user turns from the current session into a dedicated session instruction named
`Important memories`. Memories are **session-scoped only** — project-wide and global conventions belong in
`AGENTS.md` rule files, not here. All data stays local.

Open the panel with `Ctrl+Shift+M` (or `/memories`). Browse every user message in the session, including
messages from before compactions. **One memory is exactly one user turn**, and it owns all agent replies until
the next user message, even fragments produced after background-work notifications.

## Injected format

- The user message is stored verbatim; the agent text is kept and adjacent tool calls are collapsed to
  `[N tool calls]`. The injected instruction never contains tool arguments or outputs.
- The `memories.important` instruction targets **64K characters (65,536 characters)**. If the full agent text
  does not fit, **every** agent reply is replaced by its stable `AGENT: A<seq>` reference; user text is never
  truncated or dropped. In that reference mode the instruction says how to read the full reply.
  In normal mode it does not mention the detail tool.
- A memory is never dropped because it is too large. If user text alone exceeds 64K characters, the instruction
  stays above the target and the panel/footer show the actual character count.
- Read full details by `A<seq>` ID with
  `read_agent_reply_for_important_memory_only({ ids: ["A12"] })`. The tool returns full JSON: assistant text
  events and raw tool input/output/status. OpenCode may save an oversized tool result to a file according to
  its own output limits; the plugin itself does not truncate.
- Read a user message by `U<seq>` ID with
  `read_user_message_for_important_memory_only({ ids: ["U12"] })`. The tool returns full JSON text and file metadata.
- Recover images by `U<seq>.<index>` ID with `recover_image_for_important_memory_only({ ids: ["U12.0"] })`.

The same `U`/`A` ID design is shared with `opencode-plugin-recall`; each plugin has its own explicit tool names. Both can run alone.
See [the shared design note](../../docs/agent-reply-references.md) for ID, revert, and fork behavior.

## Panel and footer

- One memory is one user turn, so the memory count is also the number of selected turns.
- The panel shows only the memory count and instruction character count.
- The TUI footer segment is shown only when this plugin has memories:
  `memories 3 · 12000 chars`. Clicking it opens the panel at Saved.
  Empty footer segments are omitted. The Recall plugin contributes its own separate footer
  segment only when it has injected turns.
- `Ctrl+Shift+M` or `/memories` opens Messages; clicking the footer opens Saved.
- The search box filters the current view: user text in Messages, `U<seq>` in Saved.
- Counts are exact integers; no decimal or token estimate is shown.
- `Ctrl+G` toggles the list and the exact injected `memories.important` instruction. Returning from
  the instruction always goes to Saved.

## Panel shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+X` | Toggle the focused user message |
| `Ctrl+B` / `Ctrl+U` | Select all visible / clear selection |
| `Ctrl+A` | Save selected turns |
| `Ctrl+D` | Delete memory (press twice to confirm) |
| `Ctrl+G` | Toggle the list and the exact injected instruction |
| `Ctrl+R` | Refresh |
| `Tab` | Switch between messages and saved memories |
| `F1` / `Esc` | Help / close |

## Lifecycle

- The full instruction targets 64K characters; when needed, only agent text is replaced by `A<seq>` references.
  Memories and user text are never dropped.
- A revert removes a memory whose user turn no longer exists and rebuilds the instruction. Cached extracted
  images for the session are cleared.
- A fork removes the child's curated state and instruction; parent memories are not inherited. Session
  deletion removes the state, instruction, and cached images.
- An instruction written by an older release is rebuilt once when the next request sees a stale format.
- This plugin works independently of `opencode-plugin-recall`; either can be enabled on its own.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-memories",
    "options": {
      "maxChars": 65536,
      "keybind": "ctrl+shift+m"
    }
  }]
}
```
