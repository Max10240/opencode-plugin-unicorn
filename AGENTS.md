# Project Rules

## OpenCode Source Reference

Before consulting OpenCode source, update the checkout at `/Users/max/daily/opencode` to the latest version and use that tree to confirm APIs and runtime behavior.

## Check Commands

- `bun run check:quick`: fast local feedback (build, typecheck, unit/render). Never use it as a release gate.
- `bun run check`: everyday gate. Runs unit, render, and packaged tests; reuses only build, typecheck, and
  packed-tarball artifacts. The slow real-server/TUI suites are excluded here and run in `bun run test:e2e`.
- `bun run test:e2e`: the real-server/TUI suites (multi-session, hooks, restart, TUI keys). Run this before
  handoff or when changing plugin activation, hooks, RPC, persistence, or TUI behavior.
- `bun run test:e2e:changed`: same suites, but only those owned by packages with changed files. Run it after
  every code change; it is the smallest gate that still exercises real OpenCode for the change you made.
- `bun run check:release`: complete uncached release gate. Runs every stage, including E2E, without cache reuse and
  serializes phases. Releases call this command.
- `bun run test*`: scoped test commands, not complete checks.
- Test results are never cached or skipped. No check or release stage runs `npm install`.

## E2E Is Mandatory For Every Change

- Every code change must add or update E2E that exercises the changed behavior against a real OpenCode server, not only
  a mocked context. A change without an E2E assertion for it is incomplete. Pure refactors with no behavior change are
  the only exception, and must say so explicitly in the handoff.
- Assert **behavior**, not incidental text: exact counts (`toHaveLength(1)`), absence (`not.toContain`), final persisted
  state (RPC/export/DB), and tool-call arguments. A test that only checks a toast or `includes` is too weak to catch a
  duplicate send, a cross-session leak, or a stale queue entry.
- Use `test/fixtures/conversation.ts` (`seedConversation` + `presets`) for any behavior that depends on conversation
  length, compaction, tool aggregation, images, or scrolling. Do not hand-write two prompts and call that a history:
  use `presets.small` (12 turns), `presets.large` (60 turns across 3 compactions, exercises the 50-turn cap), or
  `presets.tools` (30 turns x 3 repeated tool calls). Seed a fresh session per case; never share mutable state between
  E2E cases.
- Cover interaction sequences, not one-shot renders: repeated Tab cycling then typing, 25 ArrowDown presses then verify
  the selected row is still visible, Ctrl+X select/deselect, two-press destructive confirm. These are the cases the
  simple prompt-and-assert tests miss.
- Verify isolation when state is shared: a queued message, memory, or instruction must never appear in a sibling
  session or another folder. Add an absence assertion for the neighbor.
- Keep the fixture honest: long histories must include realistic `idle`/`synthetic` messages, split assistant replies
  after background notifications, tool inputs with secrets that must not leak, and inline images with stable IDs.
- Run `bun run test:e2e:changed` before handoff. If it selects no suite for your change, add one — selection comes from
  the package that owns the changed files; use `--all` only when verifying a shared-infrastructure change.

## Local Shadow Snapshot

- Do not run `bun run shadow:update` or `bun run shadow:clean` unless the user explicitly asks. Both change or remove the
  snapshot loaded by the live global OpenCode instance.
- `bun run shadow:status` and `bun run shadow:verify` are read-only checks.

## Plugin Independence and Unicorn Integration

- Every plugin must remain independently usable and must not require another plugin to run. When plugins cooperate,
  include fallbacks for the other plugin being absent.
- Every plugin must also integrate with `plugin-unicorn` (`packages/opencode-plugin-unicorn`) and expose its own
  option so it can be enabled or disabled independently.
- Switches follow the existing `features` pattern. Disabling one plugin must not affect another. Plugins with server
  and TUI entries must honor the corresponding switch on both sides.

## Multiple Concurrent Working Sessions

Plugins must assume users may have several OpenCode instances working in different folders at the same time, so scope
persisted state, event watchers, and message delivery to the owning instance and session instead of relying on
process-wide globals.

## TUI Input Panels

- A panel with any text input must not bind printable single-character shortcuts, regardless of focus.
- Use Ctrl/Alt combinations for actions; keep arrows, Tab, Enter, F1, and Escape for navigation.
- The selected row stays highlighted while an input is focused, and input focus uses a distinct focused background.
- 列表滚动时，滚动条必须跟随当前选中行自动滚动；用户用方向键上下移动时，选中行始终保持在可视区域内。
- Destructive actions use a second press to confirm, and tmux E2E tests must prove that typing action letters does not
  trigger them while the Ctrl combination does.

## Tool Descriptions

- Tool descriptions must be concise and direct, describing only the purpose and necessary usage limits.
- Parameter meanings and constraints belong in the parameter descriptions, not repeated in the tool description.
- Do not include unrelated implementation details, internal APIs, transport flows, development history, design
  decisions, or rejected alternatives.

## Plugin Version Consistency

- All plugin packages in this repository share one version and are released together.
- New plugins must adopt the current shared version rather than starting at `1.0.0`.

## New Packages and Trusted Publishing

- npm trusted publishing (OIDC) can only publish packages that already exist on the registry.
- A release containing a new package must bootstrap its first version with local npm auth (or an `NPM_TOKEN`) before
  CI can publish later versions.
- `release-execute` preflights trusted publishing and fails with the new package names and bootstrap instructions; do
  not treat npm's generic `ENEEDAUTH` as a missing token without checking for new packages.

## Publishing

- The only entry point is `npm run release -- --release-type=<type> [--version=<spec>]`.
- `--release-type` must be one of `local-publish`, `local-stage`, `ci-publish`, or `ci-stage`.
- `--version` defaults to `patch` and also accepts `minor`, `major`, or an exact version.
- The script validates arguments, requires a clean worktree, runs the full check, bumps all packages together, and
  then publishes or triggers CI. `local-publish` commits the package version changes after npm reports success;
  `ci-*` commits and pushes them.
- The target version must be strictly greater than every package's registry `latest`.
- CI release reruns are idempotent: `release-execute` may run for a version that is already `latest`, and packages that
  already exist with matching integrity are skipped. Use `workflow_dispatch` on `main` to rerun a release after a
  transient registry timeout.
- Do not call `npm publish` directly. Never commit `~/.npmrc` or any npm token.
- Local release types (`local-publish`, `local-stage`) run the real release in a detached process. When npm needs
  browser authorization, the foreground command prints the URL and a `--resume <session-id>` command, then exits.
- The agent must run the printed resume command immediately after the first command finishes, without waiting for a
  user reply. The resume command is blocking: it prints any further auth URLs and continues waiting until
  authorization and the release finish. Do not rerun `--resume` for each URL.
- The resumable flow uses `expect` to give npm a pseudo-terminal so it emits web-auth URLs.
- Packages publish in workspace dependency levels, one `npm publish --workspace` batch per level. The next level starts
  after the previous `npm publish` command succeeds; it does not wait for registry propagation. Unicorn is therefore
  published after the dependency packages, without the long visibility wait. `local-publish` also skips the final
  registry verification. This keeps auth challenges to one per level instead of one per package.
- During a release, session inputs and output are kept under
  `/tmp/opencode-plugin-unicorn-release-<uid>/<session-id>/` (`session.json`, `output.log`, `auth-events.jsonl`,
  `done.json`). A successful session is removed immediately after the final result; a failed session is kept for
  debugging.
