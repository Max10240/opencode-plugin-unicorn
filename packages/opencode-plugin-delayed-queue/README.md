# opencode-plugin-delayed-queue

Queue a message now, run it later: only when the session is truly idle and its
background work has finished.

The official queue delivers at the next turn boundary and does not inspect background work. Delayed Queue keeps its
messages in the plugin until `experimental.idle` reports that the session is about to go idle with no relevant
background shell, subagent, image, video, or code-mode job. Work owned by a descendant session is rechecked until that
descendant is quiet.

## Usage

- `/delayed-queue <message>` or `/delay <message>` adds a message to the current session's delayed queue.
- The pending bar appears above the composer, in the same place and style as the official queued-prompt bar.
- Click the bar, or run `/delayed-queue` with no message, to open the management panel.
- In the panel, press `enter` or `ctrl+s` to steer now, `shift+↑`/`shift+↓` to move the selected message one position (the cursor stays on it), `ctrl+d` twice to delete the selected message, `ctrl+shift+d` to clear the whole queue (confirmed), and `ctrl+p` to pause or resume. Typing letters stays in the search field. Reordering is disabled while a search hides rows.
- A queued slash command such as `/answer-directly <text>` is expanded through the same official command path used by the composer, so the queue holds the expanded text (and any `@file`/`@agent`/`@skill` attachments) just like the official Queue. If the official expansion cannot be borrowed (for example the session is idle or the client lacks the inbox API), the raw text is queued and expanded by the server at delivery instead.

## Pausing

`ctrl+p` pauses or resumes the whole queue of the current session, not only the selected row. Pausing keeps every
message queued and only blocks automatic delivery; `enter` or `ctrl+s` still steers the selected message immediately.

While paused, the panel shows a `Whole queue paused` line with the reason, the header shows `paused`, and the pending
bar shows `⏸ N delayed · paused` (or the short reason) with a warning-colored left border. The footer shows
`ctrl+p resume queue`. A toast confirms each pause or resume. The reason is `manually`, one of `after an interrupt`,
`after a failure`, `after a restart`, and `after delivery failures` when the queue paused itself, or
`no reason recorded` for an older paused state without a reason. When delivery failed, the last error is shown in both
the panel and the pending bar. The panel also lists the background jobs the queue is waiting for. Clearing the queue
or deleting its last message releases an automatic pause; an explicit manual pause is preserved. An automatic pause
only protects a non-empty queue: on an empty queue it is cleared on restart, plugin reload, the next idle boundary, or
when a new message is enqueued. Only the `ctrl+p` manual pause survives an empty queue.

A delayed message is delivered as a normal user prompt, so it appears in the transcript like an official queued
message. Messages are delivered one per turn in queue order; the order can be changed in the panel and is persisted
with the queue. The queue is stored per session and survives hot reloads and server restarts. After a restart, only sessions
that had messages waiting are restored paused; a session with an empty queue stays running, so a message queued after
the restart is delivered normally.

## Trigger rules

Delivers when all of these are true:

- the session completed a turn normally, or the session is already idle and a new message was queued;
- no relevant background job owned by the session is running;
- no relevant background job owned by a descendant is still running (optional, on by default);
- the queue is not paused;
- the previous message has already been promoted into its own turn.

Does not deliver:

- while the session is running;
- between admitting one message and the server promoting it into a turn, so two queued messages can never share a turn;
- while a watched background job is running;
- after a user interrupt or an execution failure, until the next normal user prompt or an explicit resume;
- for control-only idle boundaries such as a manual compaction;
- when the message was already delivered; interrupting that turn does not restore it to the queue.

## Options

```jsonc
{
  "delayedQueue": {
    "enabled": true,
    "keybind": "<leader>d",
    "queueKeybind": "f9",
    "recheckMs": 5000,
    "waitKinds": ["shell", "subagent", "image", "video", "codemode"],
    "waitDescendants": true,
    "pauseOnInterrupt": true,
    "pauseOnFailure": true
  },
  "features": { "delayedQueue": false }
}
```

- `keybind`: opens the management panel. `queueKeybind`: queues the composer text. Set either to `false` to disable it. The slash command and dock still work.
- `recheckMs`: how often descendant-owned background work is re-evaluated.
- `waitKinds`: background kinds that block delivery.
- `waitDescendants`: also wait for work owned by child sessions.
- `pauseOnInterrupt` / `pauseOnFailure`: pause the queue after a user interrupt or execution failure.

## Notes

- Uses the experimental `experimental.idle` session hook. On versions without it, the plugin disables itself.
- The plugin awaits the admission inside the idle hook so the runner picks the message up in the same execution. It never waits for background work there; rechecks and the next idle boundary do that.
- A daemon that never exits keeps its queue waiting. Delete the message or steer it now from the panel.
