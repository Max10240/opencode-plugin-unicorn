import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const RPC = "max10240.cmux-notify"
const WORKSPACE = "workspace-tui-e2e"
const SURFACE = "surface-tui-e2e"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Target = { sessionID: string; workspace: string; surface?: string; pid?: number; at: number }

let e2e: E2E
let directory: string
let log: string
let selectedWorkspace: string

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "cmux-notify-tui-e2e-"))
  log = path.join(directory, "notifications.bin")
  selectedWorkspace = path.join(directory, "selected-workspace.txt")
  const quotedLog = log.replaceAll("'", "'\\''")
  const quotedSelected = selectedWorkspace.replaceAll("'", "'\\''")
  const binary = path.join(directory, "cmux")
  await writeFile(
    binary,
    `#!/bin/sh
if [ "$1" = "list-windows" ]; then
  if [ -s '${quotedSelected}' ]; then
    printf '[{"selected_workspace_id":"%s"}]' "$(cat '${quotedSelected}')"
  else
    printf '[]'
  fi
  exit 0
fi
if [ "$1" = "current" ]; then
  exit 0
fi
printf '%s\\0' "$@" '' >> '${quotedLog}'
`,
    "utf8",
  )
  await chmod(binary, 0o755)
  e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { binary, recheckMs: 500, interruptReasons: ["user", "shutdown", "superseded", "inactivity"] },
    // The server belongs to the service: a notification that falls back to this environment is wrong.
    env: { CMUX_WORKSPACE_ID: "workspace-server", CMUX_SURFACE_ID: "surface-server" },
    beforeStart: async ({ root }) => {
      const workspace = path.join(root, "workspace")
      const run = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: workspace, stdout: "pipe", stderr: "pipe" })
        if (result.exitCode !== 0) throw new Error(result.stderr.toString())
      }
      run("init", "-q", ".")
      run("config", "user.email", "e2e@example.com")
      run("config", "user.name", "e2e")
      await writeFile(path.join(workspace, "README.md"), "e2e\n")
      run("add", "README.md")
      run("commit", "-qm", "init")
      run("worktree", "add", "-q", path.join(root, "worktree"), "-b", "feature")
    },
  })
  await writeFile(
    path.join(e2e.configDirectory, "cli.json"),
    `${JSON.stringify({ plugins: [{ package: PACKAGE_ROOT }] }, null, 2)}\n`,
  )
  await waitForRpc()
})

afterAll(async () => {
  await e2e?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
})

function locationQuery() {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function rpc<T>(method: string, input: Record<string, unknown>): Promise<T> {
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${locationQuery()}`, { input })
  return response.output as T
}

async function targets(): Promise<Target[]> {
  return (await rpc<{ targets: Target[] }>("status", {})).targets
}

async function targetsAt(directory: string): Promise<Target[]> {
  const location = `?location[directory]=${encodeURIComponent(directory)}`
  const response = await api<{ output?: { targets: Target[] } }>(e2e, `/api/rpc/${RPC}/status${location}`, {
    input: {},
  })
  return response.output?.targets ?? []
}

async function waitForRpc() {
  await waitFor(async () => {
    try {
      await targets()
      return true
    } catch {
      return false
    }
  }, "cmux-notify RPC did not activate", 30_000)
}

async function createSessionAt(directory: string, title: string) {
  const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
    title,
    agent: "compaction-e2e",
    model: { providerID: "openai", id: "gpt-5.6-luna" },
    location: { directory },
  })
  return created.data.id
}

async function notifications(subtitle: string): Promise<Record<string, string>[]> {
  const text = await readFile(log, "utf8").catch(() => "")
  return text
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const args = record.split("\0").filter(Boolean)
      const map: Record<string, string> = {}
      for (let index = 1; index < args.length; index += 2) map[args[index]!] = args[index + 1] ?? ""
      return map
    })
    .filter((entry) => entry["--subtitle"] === subtitle)
}

function surfaceOf(owned: readonly Target[], sessionID: string) {
  return owned.find((target) => target.sessionID === sessionID)
}

test("keeps a background tab's completion on the TUI surface", async () => {
  const environment = { CMUX_WORKSPACE_ID: WORKSPACE, CMUX_SURFACE_ID: SURFACE }
  const first = await createSession(e2e, "Cmux-TuiTabs-A")
  const second = await createSession(e2e, "Cmux-TuiTabs-B")

  // Session tabs are shared per project: visiting B once puts it in the tab list the next TUI
  // starts with, so the switch below can use the real tab keybind instead of a dialog.
  const prime = await createTui(e2e, second, "cmux-notify-prime", { environment })
  try {
    await waitFor(
      async () => surfaceOf(await targets(), second) !== undefined,
      "the priming TUI did not register its session",
      30_000,
    )
  } finally {
    prime.send(["C-c"])
    await prime.close()
  }
  await waitFor(async () => surfaceOf(await targets(), second) === undefined, "the priming target survived", 30_000)

  const tui = await createTui(e2e, first, "cmux-notify-tabs", { environment })
  try {
    await waitFor(
      async () => surfaceOf(await targets(), first) !== undefined,
      "the TUI did not register the session it opened with",
      30_000,
    )

    // Switch to the other tab with the tab keybind (alt+down), not a dialog.
    tui.send(["M-Down"])
    await waitFor(
      async () => surfaceOf(await targets(), second) !== undefined,
      "switching tabs did not register the other session",
      30_000,
    )

    const owned = await targets()
    expect(surfaceOf(owned, first)).toMatchObject({ workspace: WORKSPACE, surface: SURFACE })
    expect(surfaceOf(owned, second)).toMatchObject({ workspace: WORKSPACE, surface: SURFACE })

    // The TUI is showing the other tab and is away in another workspace.
    tui.type("\u001b[O")

    // The first session is no longer displayed; a turn finishing there must still notify this TUI.
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_TUI_BACKGROUND", sequenceIndex: 0 },
      response: { content: "BACKGROUND_OK" },
    })
    await prompt(e2e, first, "E2E_CMUX_TUI_BACKGROUND")
    await waitFor(
      async () => (await notifications("Cmux-TuiTabs-A")).length > 0,
      "the background notification was not posted",
      60_000,
    )
    const [notification] = await notifications("Cmux-TuiTabs-A")
    expect(notification).toMatchObject({ "--workspace": WORKSPACE, "--surface": SURFACE })

    // Its next focus event jumps to the session that notified while the TUI was away.
    tui.type("\u001b[I")
    await tui.waitFor("BACKGROUND_OK", "focusing the TUI did not jump to the notified session", 30_000)

    // Now the same workspace stays selected while cmux loses focus. A notification from the
    // other tab must still be posted, but returning focus must not jump away from the current tab.
    await writeFile(selectedWorkspace, WORKSPACE)
    tui.type("\u001b[O")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_TUI_DISPLAYED", sequenceIndex: 0 },
      response: { content: "DISPLAYED_NO_JUMP_OK" },
    })
    await prompt(e2e, second, "E2E_CMUX_TUI_DISPLAYED")
    await waitFor(
      async () => (await notifications("Cmux-TuiTabs-B")).length > 0,
      "the notification for a displayed workspace was not posted",
      60_000,
    )
    tui.type("\u001b[I")
    tui.type("NO_AUTO_JUMP_CHECK")
    await tui.waitFor("NO_AUTO_JUMP_CHECK", "the editor did not accept the typed marker", 30_000)
    expect(tui.pane()).not.toContain("DISPLAYED_NO_JUMP_OK")
    expect(tui.pane()).not.toContain("E2E_CMUX_TUI_DISPLAYED")

    // Exiting the TUI releases every target it owned.
    tui.send(["C-u"])
    tui.send(["C-c"])
    await waitFor(
      async () => {
        const owned = await targets()
        return surfaceOf(owned, first) === undefined && surfaceOf(owned, second) === undefined
      },
      "targets survived the TUI exit",
      30_000,
    )
  } finally {
    await rm(selectedWorkspace, { force: true })
    await tui.close()
  }
})


test("falls back to the same project's other worktree", async () => {
  const environment = { CMUX_WORKSPACE_ID: WORKSPACE, CMUX_SURFACE_ID: SURFACE }
  const worktree = path.join(e2e.root, "worktree")
  const main = await createSession(e2e, "Cmux-Worktree-Main")
  const other = await createSessionAt(worktree, "Cmux-Worktree-Other")

  const tui = await createTui(e2e, other, "cmux-notify-worktree", { directory: worktree, environment })
  try {
    await waitFor(
      async () => surfaceOf(await targetsAt(worktree), other) !== undefined,
      "the worktree TUI did not register its session",
      30_000,
    )

    // The main worktree has no TUI at all; its completion must still use the sibling tab.
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_WORKTREE", sequenceIndex: 0 },
      response: { content: "WORKTREE_OK" },
    })
    await prompt(e2e, main, "E2E_CMUX_WORKTREE")
    await waitFor(
      async () => (await notifications("Cmux-Worktree-Main")).length > 0,
      "the worktree fallback notification was not posted",
      60_000,
    )
    const [notification] = await notifications("Cmux-Worktree-Main")
    expect(notification).toMatchObject({ "--workspace": WORKSPACE, "--surface": SURFACE })
  } finally {
    await tui.close()
  }
})
