import { expect, setDefaultTimeout, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, fullCodeMode, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"

setDefaultTimeout(180_000)

test("backgrounds long foreground work that exceeds the configured threshold", async () => {
  const pluginPackage = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: path.resolve(pluginPackage, "dist"),
    pluginOptions: {
      features: {
        recommendedOpencodeConfig: false,
        sendMessageAcrossSessions: false,
        imageGen: false,
        notepad: false,
        showImg: false,
        promptSearch: false,
        sessionSearch: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        nonBlocking: true,
      },
      nonBlocking: { thresholdMs: 1_500 },
    },
  })
  try {
    const fullMode = await fullCodeMode(e2e)
    const sessionID = await createSession(e2e, "Non-Blocking-E2E")
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{
        package: pluginPackage,
        options: {
          features: {
            recommendedOpencodeConfig: false,
            sendMessageAcrossSessions: false,
            imageGen: false,
            notepad: false,
            showImg: false,
            promptSearch: false,
            sessionSearch: false,
            sensitiveEncrypt: false,
            sensitiveProtection: false,
            nonBlocking: true,
          },
          nonBlocking: { thresholdMs: 1_500 },
        },
      }],
    }, null, 2)}\n`)

    const tui = await createTui(e2e, sessionID, "non-blocking")
    try {
      await tui.waitFor("Non-Blocking-E2E", "non-blocking TUI did not start")
      e2e.proxy.mock.prependFixture({
        match: { userMessage: "E2E_NON_BLOCKING_SHELL", sequenceIndex: 0 },
        response: {
          toolCalls: [fullMode
            ? {
                id: "call_non_blocking_shell",
                name: "execute",
                arguments: JSON.stringify({ code: 'await tools.shell({ command: "sleep 3" }); return "SHELL_DONE"' }),
              }
            : {
                id: "call_non_blocking_shell",
                name: "shell",
                arguments: JSON.stringify({ command: "sleep 3" }),
              }],
        },
      })
      e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_non_blocking_shell" }, response: { content: "SHELL_BACKGROUNDED" } })
      await prompt(e2e, sessionID, "E2E_NON_BLOCKING_SHELL")
      await waitFor(async () => {
        const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${sessionID}/export`)
        const tool = exported.data.messages.flatMap((message) => message.content ?? []).find((part) => part.type === "tool" && part.id === "call_non_blocking_shell")
        return fullMode
          ? tool?.state.status === "completed" && typeof tool.state.metadata?.jobID === "string" &&
              tool.state.content?.some((item: any) => item.type === "text" && item.text.includes("moved to the background"))
          : tool?.state.status === "completed" && tool.state.metadata?.status === "running"
      }, "long foreground work was not moved to the background", 10_000)
    } finally {
      await tui.close()
    }
  } finally {
    await e2e.close()
  }
})

const EXEC_FEATURES_OFF = {
  recommendedOpencodeConfig: false,
  sendMessageAcrossSessions: false,
  imageGen: false,
  notepad: false,
  showImg: false,
  promptSearch: false,
  sessionSearch: false,
  sensitiveEncrypt: false,
  sensitiveProtection: false,
  nonBlocking: true,
}

async function executeE2E(flags: string, thresholdMs: number) {
  const pluginPackage = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: path.resolve(pluginPackage, "dist"),
    pluginOptions: { features: EXEC_FEATURES_OFF, nonBlocking: { thresholdMs } },
    env: { OPENCODE_FLAGS: flags },
  })
  const sessionID = await createSession(e2e, "Non-Blocking-Execute-E2E")
  return { e2e, sessionID }
}

type E2EHandle = Awaited<ReturnType<typeof executeE2E>>["e2e"]

function mockExecute(e2e: E2EHandle, marker: string, callID: string, args: Record<string, unknown>, final: string) {
  e2e.proxy.mock.prependFixture({
    match: { userMessage: marker, sequenceIndex: 0 },
    response: {
      toolCalls: [{ id: callID, name: "execute", arguments: JSON.stringify(args) }],
    },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: final } })
}

async function exportedMessages(e2e: E2EHandle, sessionID: string) {
  const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
    e2e,
    `/api/experimental/session/${sessionID}/export`,
  )
  return exported.data.messages
}

function toolPart(messages: Array<Record<string, any>>, callID: string) {
  return messages.flatMap((message) => message.content ?? []).find((part) => part.type === "tool" && part.id === callID)
}

function partText(part: Record<string, any> | undefined) {
  return ((part?.state?.content ?? []) as Array<Record<string, any>>)
    .filter((item) => item.type === "text")
    .map((item) => String(item.text ?? ""))
    .join("\n")
}

const longCode = (marker: string) => `await tools.shell({ command: "true && sleep 10" }); return "${marker}"`

test("backgrounds a long execute at the threshold in full Code Mode and delivers its result", async () => {
  const { e2e, sessionID } = await executeE2E("full_codemode", 1_500)
  try {
    mockExecute(e2e, "E2E_EXEC_LONG", "call_exec_long", { code: longCode("EXEC_LONG_DONE") }, "EXEC_LONG_RECEIPT")
    await prompt(e2e, sessionID, "E2E_EXEC_LONG")

    const tool = toolPart(await exportedMessages(e2e, sessionID), "call_exec_long")
    expect(tool?.name).toBe("execute")
    expect(tool?.state.status).toBe("completed")
    const jobID = tool?.state.metadata?.jobID
    expect(typeof jobID).toBe("string")
    expect(String(jobID)).toMatch(/^cm_/)
    expect(partText(tool)).toContain("1.5 seconds")
    expect(partText(tool)).toContain("moved to the background")

    const jobs = await api<{ data: Array<Record<string, any>> }>(
      e2e,
      `/api/experimental/job?location[directory]=${encodeURIComponent(e2e.workspace)}&sessionID=${sessionID}`,
    )
    expect(jobs.data.some((job) => job.id === jobID && job.kind === "codemode" && job.status === "running")).toBe(true)

    await waitFor(
      async () =>
        (await exportedMessages(e2e, sessionID)).some(
          (message) =>
            message.type === "synthetic" &&
            typeof message.text === "string" &&
            message.text.includes('kind="codemode"') &&
            message.text.includes(`id="${String(jobID)}"`) &&
            message.text.includes("EXEC_LONG_DONE"),
        ),
      "backgrounded execute result was not delivered",
      30_000,
    )
  } finally {
    await e2e.close()
  }
})

test("preserves short executes and model timeout/background inputs in full Code Mode", async () => {
  const { e2e, sessionID } = await executeE2E("full_codemode", 1_500)
  try {
    mockExecute(e2e, "E2E_EXEC_SHORT", "call_exec_short", { code: 'return "EXEC_SHORT_DONE"' }, "SHORT_OK")
    await prompt(e2e, sessionID, "E2E_EXEC_SHORT")
    const short = toolPart(await exportedMessages(e2e, sessionID), "call_exec_short")
    expect(short?.state.status).toBe("completed")
    expect(partText(short)).toContain("EXEC_SHORT_DONE")
    expect(short?.state.metadata?.jobID).toBeUndefined()

    mockExecute(
      e2e,
      "E2E_EXEC_SMALL",
      "call_exec_small",
      { code: longCode("EXEC_SMALL_DONE"), timeout: 800 },
      "SMALL_RECEIPT",
    )
    await prompt(e2e, sessionID, "E2E_EXEC_SMALL")
    const small = toolPart(await exportedMessages(e2e, sessionID), "call_exec_small")
    expect(small?.state.status).toBe("completed")
    expect(typeof small?.state.metadata?.jobID).toBe("string")
    expect(partText(small)).toContain("0.8 seconds")

    mockExecute(
      e2e,
      "E2E_EXEC_CAP",
      "call_exec_cap",
      { code: longCode("EXEC_CAP_DONE"), timeout: 60_000 },
      "CAP_RECEIPT",
    )
    await prompt(e2e, sessionID, "E2E_EXEC_CAP")
    const capped = toolPart(await exportedMessages(e2e, sessionID), "call_exec_cap")
    expect(capped?.state.status).toBe("completed")
    expect(typeof capped?.state.metadata?.jobID).toBe("string")
    expect(partText(capped)).toContain("1.5 seconds")

    mockExecute(
      e2e,
      "E2E_EXEC_BG",
      "call_exec_bg",
      { code: longCode("EXEC_BG_DONE"), background: true },
      "BG_RECEIPT",
    )
    await prompt(e2e, sessionID, "E2E_EXEC_BG")
    const backgrounded = toolPart(await exportedMessages(e2e, sessionID), "call_exec_bg")
    expect(backgrounded?.state.status).toBe("completed")
    expect(typeof backgrounded?.state.metadata?.jobID).toBe("string")
    expect(partText(backgrounded)).toContain("started in the background")
  } finally {
    await e2e.close()
  }
})

test("leaves execute untouched outside full Code Mode", async () => {
  const { e2e, sessionID } = await executeE2E("-full_codemode", 1)
  try {
    mockExecute(e2e, "E2E_EXEC_OFF", "call_exec_off", { code: 'return "EXEC_OFF_DONE"' }, "OFF_OK")
    await prompt(e2e, sessionID, "E2E_EXEC_OFF")

    const tool = toolPart(await exportedMessages(e2e, sessionID), "call_exec_off")
    expect(tool?.state.status).toBe("completed")
    expect(partText(tool)).toContain("EXEC_OFF_DONE")
    expect(tool?.state.metadata?.jobID).toBeUndefined()
  } finally {
    await e2e.close()
  }
})

test("backgrounds a long execute when loaded standalone on the server", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-non-blocking/dist"),
    pluginOptions: { thresholdMs: 1_500 },
    env: { OPENCODE_FLAGS: "full_codemode" },
  })
  try {
    const sessionID = await createSession(e2e, "Non-Blocking-Standalone-E2E")
    mockExecute(
      e2e,
      "E2E_EXEC_STANDALONE",
      "call_exec_standalone",
      { code: longCode("EXEC_STANDALONE_DONE") },
      "STANDALONE_RECEIPT",
    )
    await prompt(e2e, sessionID, "E2E_EXEC_STANDALONE")

    const tool = toolPart(await exportedMessages(e2e, sessionID), "call_exec_standalone")
    expect(tool?.state.status).toBe("completed")
    expect(typeof tool?.state.metadata?.jobID).toBe("string")
    expect(partText(tool)).toContain("1.5 seconds")
  } finally {
    await e2e.close()
  }
})

test("rejects consecutive sleep commands before execution per session", async () => {
  const EXPECTED = "Don’t sleep or poll; if you have nothing else to do, briefly update the user and end your turn—you’ll resume automatically when the task finishes."
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../dist"),
    pluginOptions: { thresholdMs: 1_500 },
  })
  try {
    const sessionA = await createSession(e2e, "Sleep-Guard-A")
    const sessionB = await createSession(e2e, "Sleep-Guard-B")
    const marker = path.join(e2e.workspace, "blocked-sleep-marker.txt")
    const note = path.join(e2e.workspace, "sleep-guard-note.txt")
    await writeFile(note, "note\n")

    const turn = async (sessionID: string, label: string, toolName: string, args: Record<string, unknown>) => {
      const callID = `call_sleep_${crypto.randomUUID()}`
      const message = `E2E_SLEEP_${label}`
      e2e.proxy.mock.prependFixture({
        match: { userMessage: message, sequenceIndex: 0 },
        response: { toolCalls: [{ id: callID, name: toolName, arguments: JSON.stringify(args) }] },
      })
      e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: `ACK_${label}` } })
      await prompt(e2e, sessionID, message)
      return toolPart(await exportedMessages(e2e, sessionID), callID)
    }
    const shell = (sessionID: string, label: string, command: string) =>
      turn(sessionID, label, "shell", { command })
    const expectBlocked = (part: Record<string, any> | undefined) => {
      expect(part?.state.status).toBe("error")
      expect(part?.state.error?.message).toBe(EXPECTED)
    }

    const first = await shell(sessionA, "A_FIRST", "sleep 0")
    expect(first?.state.status).toBe("completed")

    const blocked = await shell(sessionA, "A_BLOCKED", `  sleep 0; printf executed > ${JSON.stringify(marker)}`)
    expectBlocked(blocked)
    const markerExists = await readFile(marker, "utf8").then(() => true, () => false)
    expect(markerExists).toBe(false)

    expectBlocked(await shell(sessionA, "A_BLOCKED_AGAIN", "sleep 0"))

    const reset = await shell(sessionA, "A_RESET", "true")
    expect(reset?.state.status).toBe("completed")
    const afterReset = await shell(sessionA, "A_AFTER_RESET", "sleep 0")
    expect(afterReset?.state.status).toBe("completed")

    const read = await turn(sessionA, "A_NON_BASH", "read", { path: note })
    expect(read?.name).toBe("read")
    expect(read?.state.status).toBe("completed")
    expectBlocked(await shell(sessionA, "A_STILL_BLOCKED", "sleep 0"))

    const otherSession = await shell(sessionB, "B_FIRST", "sleep 0")
    expect(otherSession?.state.status).toBe("completed")
    expectBlocked(await shell(sessionA, "A_ISOLATED", "sleep 0"))
  } finally {
    await e2e.close()
  }
})
