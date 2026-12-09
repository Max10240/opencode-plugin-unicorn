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
type Recording = { recordingID: string; sessionID: string; status: string; active: boolean }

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

test("TUI files view deletes a stopped recording with a two-press ctrl+d", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-tui-files-"))
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
  })
  try {
    await writeFile(
      path.join(e2e.configDirectory, "cli.json"),
      `${JSON.stringify({ $schema: "https://opencode.ai/v2/cli.json", plugins: [{ package: PACKAGE_ROOT }] }, null, 2)}\n`,
    )
    e2e.proxy.mock.prependFixture({ match: { userMessage: "TUI_FILE" }, response: { content: "TUI_FILE_OK" } })
    const sessionID = await createSession(e2e, "Session-Record-TUI-Files")
    rpcDirectory = await realpath(e2e.workspace).catch(() => e2e.workspace)
    await waitForRpc(e2e)
    const started = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
    await prompt(e2e, sessionID, "TUI_FILE")
    await rpc(e2e, "stop", { recordingID: started.recording.recordingID })

    const tui = await createTui(e2e, sessionID, "session-record-tui-files", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Record-TUI-Files", "the TUI did not start")
      await tui.waitFor(READY, "the session agent and model did not settle")
      if (tui.pane().includes("Connect an integration")) {
        tui.send(["Escape"])
        await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "the integration dialog did not close", 5_000)
      }
      await openPanel(tui)
      tui.send(["Tab"])
      await tui.waitFor("Recording files", "tab did not open the files view")
      await tui.waitFor("Session-Record-TUI-Files", "the files view did not list the recording")
      await tui.waitFor("stopped", "the files view did not show the stopped recording")

      tui.send(["C-d"])
      await tui.waitFor("Press ctrl+d again to delete", "the delete confirmation is missing")
      await expect(rpc(e2e, "get", { recordingID: started.recording.recordingID })).resolves.toBeDefined()
      tui.send(["C-d"])
      await waitFor(async () => {
        try {
          await rpc(e2e, "get", { recordingID: started.recording.recordingID })
          return false
        } catch {
          return true
        }
      }, "the second ctrl+d did not delete the recording")

      tui.send(["Tab"])
      await tui.waitFor("Current session", "tab did not return to the recording view")
      await tui.waitFor("No recordings yet", "the session view still lists the deleted recording")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})
