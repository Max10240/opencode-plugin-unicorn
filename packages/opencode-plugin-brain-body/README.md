# @max10240/opencode-plugin-brain-body

**English** | [简体中文](README.zh-CN.md)

Adds a decision-only `brain` agent that directs its own Body session and reviews its reports.

The Brain keeps a small context: it decides, sends tasks through one tool, and reads only files the Body places in
their shared review directory. The Body is an ordinary default-agent session in the same project and working
directory, created lazily on the first task, which does all perception, research, and execution.

## What you get

- **Brain agent.** A primary `brain` agent whose system prompt is replaced with a short decision-only template.
- **Two tools only.** Brain sees `ask_body_to_do` and `read_shared_files_for_brain`; every other tool, skill, MCP,
  and Code Mode tool is hidden from its requests.
- **Fixed pairing.** The first `ask_body_to_do` creates one Body session (configured default agent, default model) in the
  Brain's project location and persists the binding. Compaction, restarts, and later turns keep the same pair.
- **Self-contained reply path.** The bound Body gets `reply_to_brain` and may use `send_message_across_sessions`
  with its Brain as the visible sender; listing and official cross-session tools stay hidden. Other sessions keep
  the normal tool set.
- **Shared review directory.** Files for Brain review go under `.opencode-plugin-brain/<opaque-key>/` in the
  project directory. Brain can read relative or absolute paths only inside that directory; path traversal and
  symlink escapes are rejected. The directory is ignored through the repository's `.git/info/exclude`, never by
  editing `.gitignore`.
- **No session IDs in Brain/Body prompts or reports.** Brain and Body never receive each other's session ID, and
  their internal tool calls carry only the message (or the path for Brain's reader). When the Body uses
  `send_message_across_sessions`, the standard sender marker shows its Brain's session ID so replies route to Brain.

## Install

Standalone (server part in `opencode.jsonc`, TUI footer picker also needs `cli.json`):

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@max10240/opencode-plugin-brain-body"]
}
```

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-brain-body"]
}
```

Through Unicorn it is enabled by default; disable it independently with `features.brainBody: false`:

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-unicorn",
    "options": { "features": { "brainBody": false } }
  }]
}
```

## Using it

Select the `brain` agent for a session and talk to it normally. It sends work to its Body with `ask_body_to_do`;
the Body's report arrives as a later message and wakes Brain to decide the next step or answer you. If the Body
replies too early or the Brain needs a different model, choose the model on the Brain or Body session as usual —
the plugin never hardcodes a model or provider.

## Body agent

A newly created Body uses the `defaultAgent` plugin option, which defaults to `build`. Set it in the standalone plugin
options, or under `brainBody` when using Unicorn (for example `brainBody: { defaultAgent: "plan" }`). The plugin
does not add a footer picker or remember agent switches.

## Body model

- **Deterministic default.** A newly created Body always gets an explicit model: your saved
  choice for that Brain first, otherwise the most recent Body model and reasoning variant
  chosen in any Brain, otherwise the configured global default model. It never inherits the
  Brain session's model.
- **Blocked without a default.** If neither exists, Body creation is blocked at the first
  task that needs it — simply opening or switching to the Brain agent never triggers this.
  Brain receives a failure message; pick a model in the footer (below) and retry.
- **Footer picker and status.** The footer shows only the peer. Brain sessions show compact
  content such as `⠋ Body · <model> (<variant>)`; the model area is an independent left-click
  target for the existing model picker. Choosing before the Body exists applies at creation;
  choosing afterwards switches the existing Body immediately, so the next task uses the new
  model. The choice is stored per Brain session across restarts and compactions, kept when
  the Body is deleted and recreated, and cleared with the Brain.
- **Footer navigation and narrow screens.** In Brain, clicking the `Body` status area focuses
  the bound Body; a Body session shows only `<status> Brain` and focuses Brain when clicked.
  Existing session tabs are reused, falling back to session routing when tabs are disabled.
  Glyphs cover error, permission, question, retry, running spinner, queued, idle `○`,
  unknown `?` and uncreated `–`; uncreated is display-only and ordinary sessions stay hidden.
  Narrow terminals keep role and reasoning variant while truncating only the model name by
  terminal column width.
- **Title sync.** Body session titles follow the Brain title as `Body For <Brain title>`.
  Automatic and manual Brain renames update the bound Body (including overriding a custom Body
  title); empty or placeholder titles fall back to `Body For <Brain session ID>`. At startup
  only legacy auto-ID titles (`Body for <Brain session ID>` / `Body For <Brain session ID>`)
  migrate; custom Body titles are not overwritten with an old Brain title.

## Brain model memory

- Submitting a Brain session creation, agent switch, or model change stores that Brain model and variant in plugin storage. Later Brain sessions use the remembered selection as the default `brain` agent model.
- An explicit `agents.brain.model` configuration still wins, and existing sessions keep their saved model. The plugin never changes requests or other agents.
- A missing, disabled, non-chat, or unknown stored model/variant is skipped safely with normal OpenCode fallback.
- Locations sharing one OpenCode server share plugin storage; a light 1s poll refreshes each location's `brain` default and connected TUIs. No new configuration option is required.

## Tools

| Tool | Visible to | Purpose |
| --- | --- | --- |
| `ask_body_to_do` | Brain only | Deliver a task or question to the bound Body; the reply arrives as a new message |
| `read_shared_files_for_brain` | Brain only | Read a file inside this Brain's shared review directory |
| `reply_to_brain` | Bound Body only | Report results, findings, questions, or review file paths to its Brain |

## Behavior notes

- The Body uses the configured default agent (`build` by default) and default model with no custom system prompt; each task message explains the
  Brain/Body relationship and the review-directory tip.
- Deleting the Brain removes its binding and shared review directory. Deleting the Body removes the binding and
  directory; the next task lazily creates a fresh Body.
- A forked Brain gets a new session ID, so it does not inherit the parent's Body; its first task creates its own.
- The Body keeps normal work tools and may call `send_message_across_sessions`, which identifies the sender as its Brain session so recipients reply to Brain; cross-session listing and official create/prompt tools stay hidden. Its sessions are marked `cmuxNotify: "muted"` so cmux completion/failure notifications stay with the Brain session, and the `question` tool is disabled — the Body asks Brain instead of the user.
- The end-of-turn watchdog shares the cmux-notify controller: it reminds the Body to report only after the Body's execution truly ends with no pending input or watched background work, so queued follow-up turns do not trigger a premature reminder.
- Sharing one OpenCode server is required for the Brain and Body to exchange messages.

## Development

```bash
bun test
bun run typecheck
bun run build
```
