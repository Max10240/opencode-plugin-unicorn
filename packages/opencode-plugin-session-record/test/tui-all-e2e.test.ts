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

async function rpc<T>(e2e: E2E, directory: string, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}?location[directory]=${encodeURIComponent(directory)}`, { input })
  return result.output as T
}

async function waitForRpc(e2e: E2E, directory: string) {
  await waitFor(async () => {
    try {
      await rpc(e2e, directory, "list", {})
      return true
    } catch {
      return false
    }
  }, "the session-record RPC never became available")
}

async function openPanel(tui: Awaited<ReturnType<typeof createTui>>) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (tui.pane().includes("ctrl+a all sessions")) return
    if (!tui.pane().includes("/record-session-transcript")) tui.type("/record-session-transcript")
    tui.send(["Enter"])
    for (let wait = 0; wait < 8; wait += 1) {
      await Bun.sleep(100)
      if (tui.pane().includes("ctrl+a all sessions")) return
    }
  }
  throw new Error(`the panel never opened\n${tui.pane()}`)
}

test("all-sessions view lists every active recording", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-tui-all-"))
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
    e2e.proxy.mock.prependFixture({ match: { userMessage: "TUI_SEED" }, response: { content: "TUI_SEED_OK" } })
    const sessionID = await createSession(e2e, "Session-Record-TUI")
    const otherID = await createSession(e2e, "Session-Record-TUI-B")
    const directory = await realpath(e2e.workspace).catch(() => e2e.workspace)
    await waitForRpc(e2e, directory)
    await prompt(e2e, sessionID, "TUI_SEED")
    const first = await rpc<{ recording: Recording }>(e2e, directory, "start", { sessionID })
    const second = await rpc<{ recording: Recording }>(e2e, directory, "start", { sessionID: otherID })

    const tui = await createTui(e2e, sessionID, "session-record-tui-all", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Record-TUI", "the TUI did not start")
      await tui.waitFor(READY, "the session agent and model did not settle")
      if (tui.pane().includes("Connect an integration")) {
        tui.send(["Escape"])
        await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "the integration dialog did not close", 5_000)
      }
      await openPanel(tui)
      expect(tui.pane()).toContain("● REC")
      tui.send(["C-a"])
      await tui.waitFor("2 session(s) recording", "ctrl+a did not show both active sessions", 5_000)
      await tui.waitFor(otherID, "the all-sessions view did not list the other session", 5_000)
      expect(tui.pane()).toContain(first.recording.recordingID)

      await rpc(e2e, directory, "stop", { recordingID: first.recording.recordingID })
      await rpc(e2e, directory, "stop", { recordingID: second.recording.recordingID })
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})
