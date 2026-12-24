# Project Rules

## Development Guide

Read this section before changing code. It defines the baseline every plugin and behavior change must satisfy.

### Concurrent environments

- Users may run several OpenCode instances in different folders, including separate repositories and worktrees, and each folder may have several sessions active.
- A single TUI can open multiple tabs (one root session each), including sessions from other directories; switching tabs only remounts the session route — background sessions keep running and emitting events, the current location follows the active tab, and plugins are not reloaded — so attribute work by each event's sessionID (root-normalized, location from that session), never the active tab/route/location, stash route-local state by sessionID or resync on return, and clean up on deletion/revert.
- Scope persisted state, watchers, queues, caches, RPC handling, and message delivery to the owning instance, folder, and session. Never rely on process-wide globals or an ambient "current session".
- Assume other instances and sessions read and write concurrently, and that servers and plugins restart. Do not duplicate, drop, or cross-deliver work.
- Tests must prove isolation: state written in one session or folder must be absent in sibling sessions and folders.

### Lifecycle coverage

At minimum, every plugin must handle and test these scenarios; every behavior change must preserve them:

- long multi-turn conversations, including more turns than one injection or one UI page;
- repeated compaction, including several compactions in one session and the first request immediately after each compaction;
- compaction requested during an active turn, after which OpenCode continues seamlessly; a plugin that must supplement or update context right after compaction, or do anything else at that moment, needs a dedicated E2E case because this boundary is easy to break;
- fork, including parent/child isolation and identifiers or copied records that remain readable in the child;
- session deletion, including removal of persisted state, caches, watchers, and queued messages;
- revert of a specific message, including references to removed rows;
- revert across a compaction boundary, including restoring pre-compaction history without stale injected instructions;
- differences in transport across models, providers, and authentication methods, including HTTP (JSON or SSE), WebSocket, and fallback from WebSocket to HTTP for the same model after a connection failure; design, implement, and test plugins without relying on a single transport;
- plugin or server restart, including persisted state and unfinished background work.

Identifiers and persisted references must stay stable across compaction and fork, must not resolve after revert or deletion, and must reject cross-session use. Add E2E for the affected scenarios; one happy-path chat is not enough.

### Plugin independence and Unicorn integration

- Every plugin must remain independently usable and must not require another plugin to run. When plugins cooperate, include fallbacks for the other plugin being absent.
- Every plugin must also integrate with `plugin-unicorn` (`packages/opencode-plugin-unicorn`) and expose its own option so it can be enabled or disabled independently.
- Switches follow the existing `features` pattern. Disabling one plugin must not affect another. Plugins with server and TUI entries must honor the corresponding switch on both sides.

### TUI input panels

- A panel with any text input must not bind printable single-character shortcuts, regardless of focus.
- Use Ctrl/Alt combinations for actions; keep arrows, Tab, Enter, F1, and Escape for navigation.
- The selected row stays highlighted while an input is focused, and input focus uses a distinct focused background.
- When the list scrolls, the scrollbar follows the selected row; arrow navigation keeps the selected row inside the visible area.
- Destructive actions require a second press to confirm. tmux E2E must prove that typing action letters does not trigger them while the Ctrl combination does.

### Tool descriptions

- Tool descriptions must be concise and direct, describing only the purpose and necessary usage limits.
- Parameter meanings and constraints belong in the parameter descriptions, not repeated in the tool description.
- Do not include unrelated implementation details, internal APIs, transport flows, development history, design decisions, or rejected alternatives.

### OpenCode source reference

Before consulting OpenCode source, update the checkout at `/Users/max/daily/opencode` to the latest version and use that tree to confirm APIs and runtime behavior.

## Testing and Gates

- `bun run check:quick`: fast local feedback (build, typecheck, unit/render). Never use it as a release gate.
- `bun run check`: everyday gate. Runs unit, render, and packaged tests; reuses only build, typecheck, and packed-tarball artifacts. The slow real-server/TUI suites are excluded here and run in `bun run test:e2e`.
- `bun run test:e2e`: the real-server/TUI suites (multi-session, hooks, restart, TUI keys). Run this before handoff or when changing plugin activation, hooks, RPC, persistence, or TUI behavior.
- `bun run test:e2e:changed`: same suites, but only those owned by packages with changed files. Run it after every code change; it is the smallest gate that still exercises real OpenCode for the change you made.
- `bun run check:release`: complete uncached release gate. Runs every stage, including E2E, without cache reuse and serializes phases. Releases call this command.
- `bun run test*`: scoped test commands, not complete checks.
- Test results are never cached or skipped. No check or release stage runs `npm install`.
- Every behavior change needs E2E against a real OpenCode server; a mocked context alone is not E2E. Pure refactors are the only exception and must be stated in the handoff.
- Assert behavior, not incidental text: exact counts, absence, persisted state (RPC/export/DB), tool-call arguments. A toast check or `includes` alone cannot catch duplicate sends, cross-session leaks, or stale queues.
- Use `test/fixtures/conversation.ts` (`seedConversation`, one full default fixture with all turn shapes, compactions, images and aggregation turns mixed in) for history-dependent behavior. Seed a fresh session per case; never share mutable state.
- Test interaction sequences, not just one-shot renders, and assert isolation for shared state with absence checks on sibling sessions and sibling folders.
- Tests must never use sleeps or retries to handle async behavior; wait on deterministic observable state instead, and resolve ambiguous flows at their root cause rather than papering over them. Never add artificial latency or sleep-based synchronization to tests.
- Run `bun run test:e2e:changed` before handoff; if it selects no suite for your change, add one.

## Local Shadow Snapshot

- Do not run `bun run shadow:update` or `bun run shadow:clean` unless the user explicitly asks. Both change or remove the snapshot loaded by the live global OpenCode instance.
- `bun run shadow:status` and `bun run shadow:verify` are read-only checks.

## Release

- All plugin packages in this repository share one version and are released together. New plugins must adopt the current shared version rather than starting at `1.0.0`.
- The only entry point is `npm run release -- --release-type=<type> [--version=<spec>]`.
  - `--release-type` must be one of `local-publish`, `local-stage`, `ci-publish`, or `ci-stage`.
  - `--version` defaults to `patch` and also accepts `minor`, `major`, or an exact version.
- The script validates arguments, requires a clean worktree, runs the full check, and bumps all packages together before publishing or triggering CI.
- `local-publish` commits the package version changes after npm reports success; `ci-*` commits and pushes them. `--skip-check` omits `check:release` for local releases only, for retrying a failed auth flow that already passed the gate; CI releases always run the full check.
- The target version must be strictly greater than every package's registry `latest`.
- CI release reruns are idempotent: `release-execute` may run for a version that is already `latest`, and packages that already exist with matching integrity are skipped. Use `workflow_dispatch` on `main` to rerun a release after a transient registry timeout.
- Do not call `npm publish` directly. Never commit `~/.npmrc` or any npm token.
- npm trusted publishing (OIDC) can only publish packages that already exist on the registry. A release containing a new package must bootstrap its first version with local npm auth (or an `NPM_TOKEN`) before CI can publish later versions.
- `release-execute` preflights trusted publishing and fails with the new package names and bootstrap instructions; do not treat npm's generic `ENEEDAUTH` as a missing token without checking for new packages.
- Local releases prepare everything before the first auth prompt, then stop at every npm auth URL and whenever an authentication is approved, printing a `--resume <session-id>` command to run immediately.
- Approve a publish authorization link immediately: npm expires `/auth/cli/<id>` in about a minute, while the login link lasts longer.
- Packages publish in workspace dependency levels, one `npm publish --workspace` batch per level; the next level starts after the previous `npm publish` succeeds, without waiting for registry propagation. Unicorn is published after the dependency packages. `local-publish` also skips the final registry verification.
- During a release, session inputs and output are kept under `/tmp/opencode-plugin-unicorn-release-<uid>/<session-id>/`. A successful session is removed immediately after the final result; a failed session is kept for debugging.
