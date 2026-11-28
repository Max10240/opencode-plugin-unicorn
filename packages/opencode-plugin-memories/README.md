# opencode-plugin-memories

Curate important messages from the current session into a dedicated session instruction named `Important memories`. Memories are **session-scoped only** — project-wide and global conventions belong in `AGENTS.md` rule files, not here. All data stays local.

Open the panel with `Ctrl+Shift+M` (or `/memories`). Browse every user message in the session, including messages from before compactions. A turn owns **all** agent replies until the next user message, even fragments produced after background-work notifications.

## Panel shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+X` | Toggle the focused user message |
| `Ctrl+B` / `Ctrl+U` | Select all visible / clear selection |
| `Ctrl+A` | Save selected turns with the current note and tags |
| `Ctrl+E` / `Ctrl+T` | Apply note / tags to the focused memory |
| `Ctrl+D` | Delete memory (press twice to confirm) |
| `Ctrl+F` | Show only messages with images |
| `Ctrl+G` | Show the exact instruction preview (text, chars, tokens, last update) |
| `Ctrl+Y` | Set memory TTL in minutes (press twice: focus, then apply) |
| `Ctrl+R` | Refresh |
| `Enter` / `Tab` | Full detail / switch view |
| `F1` / `Esc` | Help / close or return from detail |

Each memory accepts comma-separated tags and an optional TTL. The rendered instruction is capped at `maxChars` (default 50,000); the oldest memories are dropped first and the preview reports the omission. This plugin works independently of `opencode-plugin-recall` — either can be enabled or disabled on its own.
