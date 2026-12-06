# @max10240/opencode-plugin-collapse-transcript

**English** | [简体中文](README.zh-CN.md)

**Fold a long transcript back to its summary.**

Thought, exploration, instruction, and activity groups stay open while you expand them. After a deep dive, a
conversation can be several screens of expanded detail. This plugin adds one hint below the transcript: it counts the
groups you opened and folds all of them when you click it.

## What you get

- A `Collapse all (N)` hint at the bottom right of the session transcript.
- The count follows groups opened by you and groups OpenCode opens for `session.verbosity: "high"`.
- One click collapses every tracked group, including a header that has scrolled out of view but is still mounted.
- The hint disappears when nothing is expanded.
- Tracking is per session and per TUI process. Switching sessions, a fork, or a restart starts from the new
  transcript's mounted state, never from another session's count.

## Install

This is a TUI plugin. Add it to the client configuration:

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-collapse-transcript"]
}
```

The package also exposes a no-op server half, so listing it in `opencode.jsonc` is harmless. The feature runs only in
the TUI.

With Unicorn, the feature is enabled by default. Disable it independently with `features.collapseTranscript: false`.

## Using it

1. Expand a thought or tool group by clicking its header. The hint shows `Collapse all (1)`.
2. Expand another group. The hint shows `Collapse all (2)`.
3. Click the hint. Both groups collapse and the hint disappears.
4. Clicking anywhere else leaves the transcript alone.

The hint sits below `Jump to latest ↓`, so the two never overlap.

## Good to know

- **TUI only.** A remote client needs the plugin in its own `cli.json`; installing it only on the server does not add the
  hint.
- **Render-tree based.** OpenCode does not expose disclosure state to plugins yet. Header recognition uses the rendered
  group row and its mouse-up handler, so a future TUI refactor may require an update.
- **Mounted rows only.** A header that leaves the TUI's mounted window is dropped from the count; re-entering the
  session seeds the mounted expanded groups again.
- **Group status is read from the row.** Exploration and instruction groups do not change their icon when they open, so
  their body height decides whether they count. A collapsed group with an expanded inline image at the same level may
  be counted as open, so the hint can toggle that group.
- **Tested with OpenCode `v2.4.5`.** Other versions have not been validated.
