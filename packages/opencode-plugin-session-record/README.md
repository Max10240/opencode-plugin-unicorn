# @max10240/opencode-plugin-session-record

**English** | [简体中文](README.zh-CN.md)

**Record every model request a session sends, then read the exact transcript changes.**

OpenCode builds a new provider request for every model step. This plugin records those requests in order, stores the
first one and each compaction reset in full, and stores every other request as a byte-exact delta plus a human-readable
canonical JSON diff.

## What you get

- One recording folder per recording, named by its start time under
  `$TMPDIR/opencode-session-record/<sessionID>/`.
- Folders grouped by real user prompts, not by OpenCode's idle-delimited turns.
- The first primary request and the first primary request after a context reset are full snapshots.
- Every other primary request is a prefix/suffix byte delta against the previous primary request.
- Each delta also has a canonical JSON unified diff for reading.
- Compaction requests and `title`/`generate` requests are recorded separately, so background summaries cannot corrupt the
  primary diff chain.
- No responses and no subagent sessions are recorded.
- WebSocket-transport models (the native OpenAI/xAI defaults) are recorded from their outbound frames; the index marks
  them with `transport: "websocket"`. HTTP records use `transport: "http"`.
- Headers are stored with credentials replaced by `[REDACTED]`.

## Install

Server half:

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@max10240/opencode-plugin-session-record"]
}
```

TUI half:

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-session-record"]
}
```

With Unicorn, the feature is enabled by default. Disable it independently with `features.sessionRecord: false`.

## Using it

- Open **Record Session Transcript** from the command palette, run `/record-session-transcript`, or press `Ctrl+Shift+G`.
- `Ctrl+S` opens the optional output directory field. `Enter` starts the recording; an empty path uses the default temp
  root.
- `Ctrl+A` switches between the current session and all sessions that are recording in the current project (location).
- `Tab` switches between the recording views and the recording files view. `Tab` again returns.
- `Ctrl+D` is the only action key. In the recording views it stops the selected recording; in the files view it deletes
  the selected stopped recording. Every use needs a second `Ctrl+D` within three seconds.
- The footer shows `● REC` while the current session is recording. Open the panel with the command or its keybind.
- The same actions are available over RPC/HTTP.

## Recording layout

```text
$TMPDIR/opencode-session-record/
  ses_abc123/
    2026-12-09t14-25-30-123z/
      manifest.json
      requests.jsonl
      exchanges/
        0001-fix-login/
          exchange.json
          000001-body-full.json
          000002-body-machine-delta.json
          000002-body-human.diff
        0002-add-tests/
          exchange.json
          000003-body-machine-delta.json
          000003-body-human.diff
      auxiliary/
        000004-body-full.json
```

`requests.jsonl` uses one JSON object per request:

```json
{"seq":2,"kind":"primary","chain":"primary","mode":"delta","base":1,
 "exchange":1,"exchangeID":"0001-fix-login",
 "machine":"exchanges/0001-fix-login/000002-body-machine-delta.json",
 "human":"exchanges/0001-fix-login/000002-body-human.diff",
 "sha256":"…","bytes":20358,"headers":{"authorization":"[REDACTED]"}}
```

## Diff formats

The machine format is a prefix/suffix byte delta over the raw HTTP body. All offsets are bytes, and the insert is
base64 so binary bodies stay exact.

```json
{
  "format": "opencode-session-record/byte-delta",
  "version": 1,
  "seq": 2,
  "base": 1,
  "baseBytes": 20480,
  "baseSha256": "…",
  "prefixBytes": 18342,
  "suffixBytes": 1204,
  "removeBytes": 934,
  "insertBase64": "CiAg…",
  "insertBytes": 812,
  "resultBytes": 20358,
  "resultSha256": "…"
}
```

Replay:

```text
result = base[0 .. prefixBytes]
       + base64decode(insertBase64)
       + base[baseBytes - suffixBytes ..]
```

Verify `result.length === resultBytes` and `sha256(result) === resultSha256`.

The human format is a unified diff of both bodies after recursively sorting JSON keys and pretty-printing them. It is
for reading only; the machine format is the exact source of truth.

## Thinking

The recorder stores the wire request, so reasoning appears only when OpenCode actually sends it back. OpenCode replays
signed or encrypted reasoning for the same model and protocol; a model switch drops the native state and keeps at most
readable reasoning text. A compaction checkpoint keeps the summary and visible text, not the old thinking blocks.

## Compaction detection

A compaction can be written in the foreground, precomputed in the background and swapped in later, or done natively by
the provider. The plugin does not rely on the compaction request or an asynchronous event to decide when the chain
resets. Instead it compares the canonical messages of each primary request with the previous primary request:

- a prefix-extension is a normal step and becomes a delta;
- anything else is a context rewrite and becomes a full snapshot.

This catches summary compaction, native compaction, history trimming and reverts, ignores discarded background
summaries, and keeps the current user exchange across a mid-turn compaction.

## HTTP RPC

The plugin registers `max10240.session-record`. The OpenCode server exposes it at
`POST /api/rpc/max10240.session-record/<method>` with a JSON body `{ "input": … }`.

| Method | Input | Result |
| --- | --- | --- |
| `start` | `{ sessionID, directory? }` | `{ recording }` |
| `stop` | `{ recordingID?, sessionID? }` | `{ recording }` |
| `list` | `{ sessionID?, active? }` | `{ recordings }` |
| `get` | `{ recordingID }` | `{ recording }` |
| `remove` | `{ recordingID }` | `{ removed }` |
| `status` | `{ sessionID }` | `{ active, interrupted }` |

```sh
curl -sS -X POST 'http://127.0.0.1:4096/api/rpc/max10240.session-record/start' \
  -H 'content-type: application/json' \
  -d '{"input":{"sessionID":"ses_abc123"}}'
```

Add `?location[directory]=/path/to/project` when the session lives in another loaded project.

## Notes

- One active recording per session; past recordings are unlimited.
- If the panel says the server plugin is not loaded, the running OpenCode server predates this plugin (or the location
  was activated before it was added). Restart OpenCode after updating Unicorn so the server loads it.
- A recording left unfinished by a restart is listed as `interrupted`; it is not resumed automatically.
- Deleting an active recording is rejected. Stop it first.
- Recordings are local files under the temp root by default; use the `directory` option or the start panel to choose another root. A custom root is remembered per project so its recordings remain listed after a restart.
- Recordings contain the full model input, including user and tool content. Treat the output root as private; the plugin creates directories with `0700` and files with `0600` permissions.
- Tested with OpenCode `v2.4.5`.
