# @max10240/opencode-plugin-ttft

**English** | [简体中文](README.zh-CN.md)

**See how long the latest turn waited for its first token.**

OpenCode already records, for every assistant step, when the step was dispatched (`time.created`) and when the
provider streamed its first output token (`time.firstToken`). The native footer spends that window only to keep it
out of the tok/s rate. This plugin shows the same official TTFT window for the latest turn in the prompt footer
status area, live as soon as the first token lands.

## What you get

- A muted `ttft 500ms` label next to the prompt, for the latest turn of the session in view.
- The value is `firstToken - created` of the turn's first token-producing step, clamped at `0`; later tool steps
  of the same turn do not replace it.
- It appears while the turn is still streaming, and stays until the next turn produces a token.
- Nothing is shown for steps recorded before `time.firstToken` existed, or before the first token arrives.
- The value is recomputed from the session's own messages only: forks, reverts, compaction, other sessions and
  restarts all resolve from that session's rows.

## Install

This is a TUI plugin. Add it to the client configuration:

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-ttft"]
}
```

The package also exposes a no-op server half, so listing it in `opencode.jsonc` is harmless. The feature runs only
in the TUI.

With Unicorn, the feature is enabled by default. Disable it independently with `features.ttft: false`.

## Good to know

- **Official window, not press-to-token.** The clock starts at step dispatch, so queueing, compaction before the
  step, and retries of earlier attempts are not included. It also stops at the first output event, which may be
  reasoning or a tool call rather than the first visible text.
- **Latest turn only.** Plugins have no slot inside the per-message footer next to tok/s, so older turns keep the
  native display only.
- **TUI only.** A remote client needs the plugin in its own `cli.json`; installing it only on the server shows
  nothing.
