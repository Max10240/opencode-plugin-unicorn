import { expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"
import { ASK_BODY_TOOL, BRAIN_AGENT_ID, REPLY_TO_BRAIN_TOOL } from "../src/protocol.js"
import { ACTIVITY_GLYPHS, SPINNER_FRAMES } from "../src/footer-state.js"

setDefaultTimeout(180_000)

async function waitFor<T>(check: () => Promise<T | false | undefined>, label: string, timeout = 30_000): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await Bun.sleep(75)
  }
  throw new Error("Timed out waiting for " + label)
}

async function waitForBrainAgent(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>) {
  await waitFor(async () => {
    const agents = await api<{ data: Array<{ id: string }> }>(e2e, "/api/agent?" + new URLSearchParams({ "location[directory]": e2e.workspace }))
    return agents.data.some((agent) => agent.id === BRAIN_AGENT_ID)
  }, "brain agent registered")
}

test("real TUI footer navigates Brain and Body by independent links and shows background Body running", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
      config.tabs = { ...(config.tabs ?? {}), mode: "on", layout: "horizontal" }
    },
  })
  let tui: Awaited<ReturnType<typeof createTui>> | undefined
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "TUI_BRAIN_TURN_1", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_tui_ask", name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: "TUI_BODY_TASK_1" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_tui_ask" }, response: { content: "TUI_BRAIN_TOOL_DONE" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /TUI_BODY_TASK_1/, sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_tui_reply", name: REPLY_TO_BRAIN_TOOL, arguments: JSON.stringify({ message: "TUI_BODY_REPORT" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_tui_reply" }, response: { content: "TUI_BODY_REPLY_CONTENT" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /Message from your Body:\nTUI_BODY_REPORT/, sequenceIndex: 0 },
      response: { content: "TUI_BRAIN_WAKE_DONE" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /TUI_BG_RUN/, sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_tui_shell", name: "shell", arguments: JSON.stringify({ command: "sleep 2; echo TUI_SHELL_DONE" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_tui_shell" }, response: { content: "TUI_BG_DONE" } })
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "TUI Brain E2E",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    await prompt(e2e, brainID, "TUI_BRAIN_TURN_1")
    const ids = await waitFor(async () => {
      const list = await api<{ data: Array<{ id: string }> }>(e2e, "/api/session?" + new URLSearchParams({ "location[directory]": e2e.workspace }))
      return list.data.length === 2 ? list.data.map((item) => item.id) : false
    }, "Brain and Body sessions")
    const bodyID = ids.find((id) => id !== brainID)!

    tui = await createTui(e2e, brainID, "brain-body-footer", { width: 180, height: 48 })
    await tui.waitFor("TUI Brain E2E", "Brain TUI did not open")
    await tui.waitFor("Body · GPT-5.6 Luna", "Brain footer did not show concise Body model")

    const clickFooterUntil = async (text: string, expected: string, label: string) => {
      await waitFor(async () => {
        if (tui!.pane().includes(expected)) return true
        const lines = tui!.pane().split("\n")
        for (let row = lines.length - 1; row >= 0; row -= 1) {
          const line = lines[row]!
          const column = line.indexOf(text)
          if (column < 0) continue
          const x = Bun.stringWidth(line.slice(0, column)) + 1
          const y = row + 1
          tui!.tmux(["send-keys", "-t", tui!.target, "-l", `\u001b[<0;${x};${y}M`])
          tui!.tmux(["send-keys", "-t", tui!.target, "-l", `\u001b[<0;${x};${y}m`])
          await Bun.sleep(150)
          if (tui!.pane().includes(expected)) return true
          return false
        }
        return false
      }, label, 30_000)
    }

    // Independent Body role click switches to the Body without touching the model picker.
    await clickFooterUntil("Body", "TUI_BODY_REPLY_CONTENT", "clicking Body role did not navigate to Body")

    // Reverse role click on Body session returns to the bound Brain in the same TUI.
    await tui.waitFor("Brain", "Body footer did not show concise Brain role")
    await clickFooterUntil("Brain", "TUI_BRAIN_TOOL_DONE", "clicking Brain role did not navigate back to Brain")

    // Run Body in the background while Brain remains the active tab; footer must show the spinner.
    const background = prompt(e2e, bodyID, "TUI_BG_RUN")
    await tui.waitUntil(() => {
      const line = tui!.pane().split("\n").find((item) => item.includes("Body · GPT-5.6 Luna")) ?? ""
      return SPINNER_FRAMES.some((frame) => line.includes(frame)) || line.includes(ACTIVITY_GLYPHS.error)
    }, "background Body running state did not appear in Brain footer", 20_000)
    await background
    await tui.waitUntil(() => {
      const line = tui!.pane().split("\n").find((item) => item.includes("Body · GPT-5.6 Luna")) ?? ""
      return line.includes(ACTIVITY_GLYPHS.idle) || line.includes(ACTIVITY_GLYPHS.unknown)
    }, "background Body did not settle after run", 20_000)
  } finally {
    await tui?.close()
    await e2e.close()
  }
})
