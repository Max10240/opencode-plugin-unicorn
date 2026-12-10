# opencode-plugin-cmux-notify

Post a cmux notification when an OpenCode turn actually finishes, fails, or is interrupted.

The notification is addressed to the cmux workspace that launched the OpenCode server, so several workspaces can run
OpenCode at the same time without their notifications crossing over.

## Why not the cmux OpenCode hook?

cmux's own OpenCode integration reports a turn as soon as OpenCode's idle state appears. That state can appear while a
background shell, image job, or subagent is still working. This plugin waits for the watched background work to drain
before it reports success. It uses:

- the experimental `experimental.idle` session hook for success, with the background list OpenCode provides; and
- `session.execution.failed` / `session.execution.interrupted` for failure and interruption, because OpenCode does not
  run the idle hook after either.

## Usage

```jsonc
// opencode.jsonc — server feature
{
  "plugins": [
    {
      "package": "@max10240/opencode-plugin-cmux-notify",
      "options": {
        "workspace": "4A09C9B6-72C9-40FF-9A67-13DF849437A3"
      }
    }
  ]
}
```

Inside a cmux terminal, omit `workspace` and `surface`: the plugin reads `CMUX_WORKSPACE_ID` and, for
`target: "surface"`, `CMUX_SURFACE_ID` from the OpenCode server process. Outside cmux the plugin does nothing.

## What it posts

| Turn outcome | Event | Body |
| --- | --- | --- |
| Success | idle hook after watched background work drains | `Task completed` |
| Failure | `session.execution.failed` | `Execution failed: <message>` |
| Interruption | `session.execution.interrupted` | `Interrupted (<reason>)` |

The title defaults to `OpenCode`. The subtitle is the session title, or the workspace folder when the session has no
title. The notification targets the workspace by default, so it appears on the workspace row in the cmux sidebar rather
than on one tab.

Child sessions created by subagents do not notify by default.

## Options

```jsonc
{
  "cmuxNotify": {
    "enabled": true,
    "notifyOnSuccess": true,
    "notifyOnFailure": true,
    "notifyOnInterrupt": true,
    "interruptReasons": ["user", "superseded", "inactivity"],
    "waitForBackground": true,
    "waitKinds": ["shell", "subagent", "image", "video", "codemode"],
    "waitDescendants": true,
    "recheckMs": 5000,
    "title": "OpenCode",
    "target": "workspace",
    "desktop": true,
    "notifySubagents": false,
    "includeError": true,
    "includeSessionTitle": true,
    "workspace": "4A09C9B6-72C9-40FF-9A67-13DF849437A3",
    "surface": "DCDA6E5E-18DA-4984-A8A5-B8EEDC4FD247",
    "binary": "cmux",
    "timeoutMs": 5000
  },
  "features": { "cmuxNotify": false }
}
```

- `workspace` / `surface`: explicit cmux targets and the highest-priority override. When omitted, the plugin resolves
  each Session through `cmux current --json` and then falls back to the OpenCode server's `CMUX_*` environment.
- `target`: `workspace` (default) posts a workspace-level notification. `surface` attaches it to the panel as well.
- `interruptReasons`: defaults exclude `shutdown` because a restart resumes the turn. Add `shutdown` to notify for it.
- `waitForBackground`: set to `false` to post success at the idle boundary even while background work runs.
- `waitKinds`: background kinds that delay the success notification.
- `waitDescendants`: also wait for work owned by child sessions.
- `notifySubagents`: also notify for child sessions themselves. Off by default to avoid one notification per subagent.
- `includeError`: include the execution error text in failure notifications.
- `binary` / `timeoutMs`: the cmux CLI and how long a single `cmux notify` may take.

`features.cmuxNotify: false` disables the plugin, including when it is bundled with Unicorn.

## Workspace resolution

Each notification resolves its destination in this order:

1. explicit `workspace` / `surface` options;
2. the Session's real placement from `cmux current --json` (`agents[].session_id` -> `projections[].workspace_id` /
   `panel_id`);
3. the OpenCode server's `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID` environment.

The middle step is what keeps a shared OpenCode server correct. If one server process serves several cmux workspaces,
or several panes in one workspace, every Session still maps to its own pane/workspace instead of the environment of the
process that happened to start the server.

A Session missing from `cmux current` (for example a headless run) falls back to the server environment. Set
`workspace` explicitly when that fallback is not meaningful. The default `binary: "cmux"` also falls back to
`CMUX_BUNDLED_CLI_PATH` when the server PATH does not contain the desktop app's `bin`.

## Avoiding double notifications

cmux's own OpenCode hook may still post its turn-complete notification. To make this plugin the only notifier, configure
cmux to stop its agent turn-complete notifications, for example in `~/.config/cmux/cmux.json`:

```jsonc
{
  "notifications": {
    "agentTurnComplete": "never"
  }
}
```

That setting is global to cmux. To mute only OpenCode completions, use a cmux notification hook that checks
`CMUX_NOTIFICATION_AGENT_KIND=opencode` and `CMUX_NOTIFICATION_AGENT_CATEGORY=turn-complete`. The plugin does not edit
cmux configuration for you.

## Notes

- Uses the experimental `experimental.idle` session hook. On versions without it, the plugin disables itself.
- The plugin never holds the idle hook open while waiting; it returns and rechecks on `experimental.job.updated`.
- A background job that never ends keeps the success notification waiting. Change `waitKinds` or set
  `waitForBackground: false` if that is not desired.
- Notifications are best effort. A failed `cmux notify` is logged once per minute and does not fail the session.
- A server restart drops in-memory pending notifications; an already delivered notification is not replayed.
