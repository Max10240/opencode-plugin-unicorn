import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"

setDefaultTimeout(300_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const RPC = "max10240.session-record"
const READY = "Compaction-E2e · GPT-5.6 Luna"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Recording = { recordingID: string; sessionID: string; status: string; active: boolean; calls: number }

let rpcDirectory = ""

async function rpc<T>(e2e: E2E, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}?location[directory]=${encodeURIComponent(rpcDirectory || e2e.workspace)}`, { input })
  return result.output as T
}

async function waitForRpc(e2e: E2E) {
  await waitFor(async () => {
    try {
      await rpc(e2e, "list", {})
      return true
    } catch {
      return false
    }
  }, "the session-record RPC never became available")
}

function panelOpen(tui: Awaited<ReturnType<typeof createTui>>) {
  return tui.pane().includes("ctrl+a all sessions")
}

async function openPanel(tui: Awaited<ReturnType<typeof createTui>>) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (panelOpen(tui)) return
    if (!tui.pane().includes("/record-session-transcript")) tui.type("/record-session-transcript")
    tui.send(["Enter"])
    for (let wait = 0; wait < 8; wait += 1) {
      await Bun.sleep(100)
      if (panelOpen(tui)) return
    }
  }
  throw new Error(`the session-record command never opened the panel\n${tui.pane()}`)
}

async function prepare(output: string) {
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
  })
  await writeFile(
    path.join(e2e.configDirectory, "cli.json"),
    `${JSON.stringify({ $schema: "https://opencode.ai/v2/cli.json", plugins: [{ package: PACKAGE_ROOT }] }, null, 2)}\n`,
  )
  e2e.proxy.mock.prependFixture({ match: { userMessage: "TUI_SEED" }, response: { content: "TUI_SEED_OK" } })
  e2e.proxy.mock.prependFixture({ match: { userMessage: "TUI_RECORD" }, response: { content: "TUI_RECORD_OK" } })
  const sessionID = await createSession(e2e, "Session-Record-TUI")
  rpcDirectory = await realpath(e2e.workspace).catch(() => e2e.workspace)
  await waitForRpc(e2e)
  await prompt(e2e, sessionID, "TUI_SEED")
  return { e2e, sessionID }
}

async function settle(tui: Awaited<ReturnType<typeof createTui>>) {
  await tui.waitFor("Session-Record-TUI", "the TUI did not start")
  await tui.waitFor(READY, "the session agent and model did not settle")
  if (tui.pane().includes("Connect an integration")) {
    tui.send(["Escape"])
    await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "the integration dialog did not close", 5_000)
  }
}

test("TUI panel starts and stops a recording with a two-press ctrl+d", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-tui-"))
  const { e2e, sessionID } = await prepare(output)
  try {
    const tui = await createTui(e2e, sessionID, "session-record-tui", { width: 160, height: 48 })
    try {
      await settle(tui)
      await openPanel(tui)
      await tui.waitFor("Not recording", "the panel did not show the idle state")

      tui.send(["C-s"])
      await tui.waitFor("Output directory", "ctrl+s did not open the output directory")
      // Use the action key again: unlike Enter it does not depend on input focus, which
      // can lag under the E2E suite's parallel load.
      tui.send(["C-s"])
      await waitFor(
        async () => (await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.some((item) => item.active),
        "the panel did not start a recording",
      )

      // Keep the panel open: the API prompt is independent of the dialog.
      await prompt(e2e, sessionID, "TUI_RECORD")
      const active = (await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.find((item) => item.active)
      expect(active?.calls).toBeGreaterThan(0)

      // Printable action letters never trigger the panel; only the ctrl combination does.
      tui.type("dd")
      await Bun.sleep(150)
      expect((await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.find((item) => item.active)?.recordingID).toBe(active?.recordingID)

      tui.send(["C-d"])
      await tui.waitFor("Press ctrl+d again to stop", "the stop confirmation is missing")
      expect((await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.find((item) => item.active)?.recordingID).toBe(active?.recordingID)
      tui.send(["C-d"])
      await waitFor(
        async () => !(await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.some((item) => item.active),
        "the second ctrl+d did not stop the recording",
      )
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("● REC"), "the footer badge did not disappear", 15_000)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})

test("the footer shows REC for the current recording", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-tui-footer-"))
  const { e2e, sessionID } = await prepare(output)
  try {
    const started = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
    const tui = await createTui(e2e, sessionID, "session-record-tui-footer", { width: 160, height: 48 })
    try {
      await settle(tui)
      await tui.waitFor("● REC", "the footer badge is missing", 15_000)
      await rpc(e2e, "stop", { recordingID: started.recording.recordingID })
      await tui.waitUntil(() => !tui.pane().includes("● REC"), "the footer badge did not disappear after stop", 15_000)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})

test("panel recording captures a prompt typed in the TUI", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-tui-typed-"))
  const { e2e, sessionID } = await prepare(output)
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "TUI_TYPED" }, response: { content: "TUI_TYPED_OK" } })
    const tui = await createTui(e2e, sessionID, "session-record-tui-typed", { width: 160, height: 48 })
    try {
      await settle(tui)
      await openPanel(tui)
      tui.send(["C-s"])
      await tui.waitFor("Output directory", "ctrl+s did not open the output directory")
      tui.send(["C-s"])
      await waitFor(
        async () => (await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.some((item) => item.active),
        "the panel did not start a recording",
      )
      tui.send(["Escape"])
      await tui.waitUntil(() => !panelOpen(tui), "panel did not close", 10_000)
      tui.type("TUI_TYPED")
      tui.send(["Enter"])
      await tui.waitFor("TUI_TYPED_OK", "typed prompt did not complete", 30_000)
      await waitFor(
        async () => (await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })).recordings.some((item) => item.calls >= 1),
        "the typed prompt was not captured",
      )
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})
