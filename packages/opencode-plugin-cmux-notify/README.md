# opencode-plugin-cmux-notify

Post a cmux notification when an OpenCode turn actually finishes, fails, is interrupted, or asks the user a question.

The notification is addressed to the cmux workspace and surface of the TUI that displays the Session, so several
workspaces and panes can run OpenCode against one shared server without their notifications crossing over.

## Why not the cmux OpenCode hook?

cmux's own OpenCode integration reports a turn as soon as OpenCode's idle state appears. That state can appear while a
background shell, image job, or subagent is still working. This plugin waits for the watched background work to drain
before it reports success. It uses:

- the experimental `experimental.idle` session hook to record the background work OpenCode reports;
- `session.execution.succeeded` to post success only after the whole execution settles; official queue and Delayed
  Queue follow-ups keep that execution alive, so no intermediate completion is reported;
- `session.inbox.enqueued` / `session.inbox.delivered` / `session.inbox.cancelled` to track pending prompt input and
  suppress success while input is waiting;
- `session.execution.failed` / `session.execution.interrupted` for failure and interruption, because OpenCode does not
  run the idle hook after either; and
- `form.created` for Agent questions (`metadata.kind === "question"`), so the notification is posted immediately while
  the turn waits for the answer.

## Usage

```jsonc
// opencode.jsonc — server side: background/idle tracking and the cmux notify call
{
  "plugins": [{ "package": "@max10240/opencode-plugin-cmux-notify" }]
}
```

```jsonc
// cli.json — TUI side: registers the TUI pane's cmux target for the Sessions it displays
{
  "plugins": [{ "package": "@max10240/opencode-plugin-cmux-notify" }]
}
```

Both sides are needed for exact TUI pane targeting. The TUI process is the only place with the correct
`CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID`; the server process belongs to the service. With Unicorn, enable
`features.cmuxNotify` on both sides. Outside cmux, no TUI target is registered and the server falls back to
`cmux current` / its own environment.

## What it posts

| Turn outcome | Event | Body |
| --- | --- | --- |
| Success | `session.execution.succeeded` after watched background work drains and pending input is cleared | `Task completed` |
| Failure | `session.execution.failed` | `Execution failed: <message>` |
| Interruption | `session.execution.interrupted` | `Interrupted (<reason>)` |
| Question pending | `form.created` with `metadata.kind === "question"` | `Waiting for your answer` |

The title defaults to `OpenCode`. The subtitle is the session title, or the workspace folder when the session has no
title. The notification targets the TUI surface by default, so it appears on the corresponding cmux tab/pane; set
`target: "workspace"` for a workspace-level notification.

When a notification is posted successfully, the server checks whether the target workspace is currently selected
and displayed in any cmux window (`cmux list-windows --json`). If it is displayed—even while macOS focus is in
another app or another pane—the notification is still shown but no jump is scheduled. Only for a background
workspace does the server send the TUI `notified` RPC event; that TUI remembers the latest Session and focuses its
tab the next time it gains focus (falling back to Session route navigation when tabs are disabled). A failed or
unknown display check never schedules a jump. Set `jumpOnNotify: false` to disable this.

Messages automatically continued by OpenCode's official queue or Delayed Queue do not trigger intermediate
completion notifications: one `Task completed` is posted after the last queued turn ends. A paused Delayed Queue does
not continue automatically, so completion is still reported. Each question form notifies once. Answering or
dismissing it does not withdraw that notification, and the turn's completion is still reported separately when it
finishes. Child sessions created by subagents never notify, including for their own questions; only the parent's
completion does, after they drain.

## Muted sessions

A session whose metadata sets `cmuxNotify` to `"muted"` never posts a notification, on success, failure, or interruption. This is the convention for background sessions that do not need the user's attention (for example, the Body session created by the brain-body plugin). Set it at session creation via session metadata.


## Options

```jsonc
{
  "cmuxNotify": {
    "enabled": true,
    "notifyOnSuccess": true,
    "notifyOnFailure": true,
    "notifyOnInterrupt": true,
    "notifyOnQuestion": true,
    "jumpOnNotify": true,
    "interruptReasons": ["user", "superseded", "inactivity"],
    "waitForBackground": true,
    "waitKinds": ["shell", "subagent", "image", "video", "codemode"],
    "waitDescendants": true,
    "recheckMs": 5000,
    "title": "OpenCode",
    "target": "surface",
    "desktop": true,
    "includeError": true,
    "includeSessionTitle": true,
    "binary": "cmux",
    "timeoutMs": 5000
  },
  "features": { "cmuxNotify": false }
}
```

- `target`: `surface` (default) attaches the notification to the TUI surface/pane. `workspace` posts one workspace-level notification instead.
- `notifyOnQuestion`: set to `false` to skip notifications when the Agent asks a question; other notifications are unaffected.
- `jumpOnNotify`: `true` (default) makes the TUI switch to the latest notified Session when it next gains focus, but only for notifications whose target workspace is a background workspace (not currently selected/displayed in any cmux window at send time). Workspaces already displayed—including when the cmux app is in the background or another pane is focused—never schedule a jump. Multiple notifications while away keep the latest. Covers task completion, failure, interruption, and Agent questions. Set to `false` to disable this jump. Both the server and TUI entry honor the option.
- `interruptReasons`: defaults exclude `shutdown` because a restart resumes the turn. Add `shutdown` to notify for it.
- `waitForBackground`: set to `false` to stop waiting for watched background work; success still waits for the execution to succeed with no pending queued input.
- `waitKinds`: background kinds that delay the success notification.
- `waitDescendants`: also wait for work owned by child sessions.
- `includeError`: include the execution error text in failure notifications.
- `binary` / `timeoutMs`: the cmux CLI and how long a single `cmux notify` may take.

`features.cmuxNotify: false` disables the plugin, including when it is bundled with Unicorn.

## Workspace resolution

Each notification resolves its destination in this order:

1. the TUI-registered target for the Session (the TUI's own `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID`);
2. another cmux tab in the same project: a TUI that displays a Session now wins over one that only showed it before,
   then the same worktree, then the most recent registration;
3. the Session's placement from `cmux current --json` (`agents[].session_id` -> `projections[].workspace_id` /
   `panel_id`);
4. the OpenCode server's `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID` environment.

The TUI entry runs inside each TUI process and registers every Session that process has displayed: the one it opens
with, each Session it switches to, and again after a server reconnect or a server plugin reload. Switching Sessions
keeps the previous target, so a turn finishing in a background tab still notifies this pane instead of falling back to
the service. Session tabs are shared across TUIs in a project, which is why registration follows each TUI's own route
rather than the tab list. A deleted or moved-away Session and a closed TUI clear their targets. The entry only
registers targets and never sends notifications itself, so the server sends exactly once. A target stays until the TUI
clears it, the Session is deleted or moved away, or the TUI pid exits. Registration failures retry with backoff; there
is no periodic refresh. Clearing a target falls through to `cmux current` and then the server environment; a headless
run uses those fallbacks directly.

Without a cmux environment and without explicit options the server plugin installs no hooks or event subscription; it
registers only the RPC and activates the first time a TUI registers its placement.

The default `binary: "cmux"` also falls back to `CMUX_BUNDLED_CLI_PATH` when the server PATH does not contain the
desktop app's `bin`.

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
