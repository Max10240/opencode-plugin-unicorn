import { expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { commandIsListed } from "../../opencode-plugin-prompt-search/test/palette.js"
import { createTui, type Tui } from "../../../test/tui-support.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")
const baseFeatures = {
  recommendedOpencodeConfig: false,
  sendMessageAcrossSessions: false,
  imageGen: false,
  notepad: false,
  showImg: false,
  promptSearch: false,
  sessionSearch: false,
  sensitiveEncrypt: false,
  sensitiveProtection: false,
  nonBlocking: false,
  infiniteLoop: false,
  delayedQueue: false,
  retry: true,
}
const baseRetry = { keybind: "f5", continueText: "Continue" }
type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

async function start(input: { retry?: Record<string, unknown>; features?: Record<string, boolean> } = {}) {
  const features = { ...baseFeatures, ...input.features }
  const retry = { ...baseRetry, ...input.retry }
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { features, retry },
  })
  await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
    plugins: [{ package: PACKAGE_ROOT, options: { features, retry } }],
    keybinds: { "command.palette.show": "f10" },
  }, null, 2)}\n`)
  return e2e
}

async function open(e2e: E2E, title: string, name: string) {
  const sessionID = await createSession(e2e, title)
  const tui = await createTui(e2e, sessionID, name, { width: 160, height: 48 })
  try {
    await tui.waitFor(title, "the TUI did not start")
    // The composer commits its selected agent and model on submit. Wait for the session's values
    // to hydrate so a loaded machine cannot submit with the TUI fallback model.
    await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "session agent and model did not settle", 30_000)
  } catch (error) {
    tui.close()
    throw error
  }
  return { sessionID, tui }
}

/** Keeps a turn busy with a marker-gated shell tool so F5 exercises the running-turn path. */
async function holdBusyTurn(e2e: E2E, tui: Tui, userMessage: string, toolID: string, markerName: string) {
  const marker = path.join(e2e.workspace, `${markerName}-${crypto.randomUUID()}.marker`)
  e2e.proxy.mock.prependFixture({
    match: { userMessage, sequenceIndex: 0 },
    response: {
      toolCalls: [
        {
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({
            command: `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo ${markerName}_RELEASED`,
          }),
        },
      ],
    },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: `${markerName}_OK` } })
  tui.type(userMessage)
  tui.send(["Enter"])
  await tui.waitFor("esc interrupt", "the busy turn did not start", 20_000)
  return () => writeFile(marker, "ready")
}

async function userTexts(e2e: E2E, sessionID: string) {
  const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${sessionID}/export`)
  return exported.data.messages
    .filter((message) => message.type === "user")
    .flatMap((message) => typeof message.text === "string" ? [message.text] : [])
}

test("F5 and /retry interrupt a running turn, then send Continue while idle", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await start()
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 0 }, response: { content: "RETRY_CONTINUE_OK" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 1 }, response: { content: "RETRY_IDLE_OK" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 2 }, response: { content: "RETRY_SLASH_OK" } })

    const { sessionID, tui } = await open(e2e, "Retry-TUI-E2E", "retry-tui")
    try {
      const release = await holdBusyTurn(e2e, tui, "E2E_RETRY_BUSY", "call_retry_busy", "RETRY_BUSY")
      tui.send(["F5"])
      await tui.waitUntil(
        () => tui.pane().includes("queued until the current turn stops") || tui.pane().includes("RETRY_CONTINUE_OK"),
        "F5 did not act on the busy turn",
        20_000,
      )
      await release()
      await tui.waitFor("RETRY_CONTINUE_OK", "Continue did not run after the interrupt", 20_000)
      await tui.waitFor("Continue", "the Continue prompt was not sent")
      expect(tui.pane()).not.toContain("Retry with Continue")

      tui.send(["F5"])
      await tui.waitFor("RETRY_IDLE_OK", "idle F5 did not send Continue", 20_000)

      tui.type("/retry ")
      tui.send(["Enter"])
      await tui.waitFor("RETRY_SLASH_OK", "/retry did not send Continue while idle", 20_000)

      const texts = await userTexts(e2e, sessionID)
      expect(texts).toContain("E2E_RETRY_BUSY")
      expect(texts.filter((text) => text === "Continue")).toHaveLength(3)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("a settlement timeout queues Continue and still delivers it", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await start({ retry: { timeoutMs: 1 } })
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 0 }, response: { content: "QUEUED_CONTINUE_OK" } })
    const { sessionID, tui } = await open(e2e, "Retry-Queued-E2E", "retry-queued")
    try {
      // This case specifically exercises settlement timeout: F5 must interrupt an in-flight
      // model request that cannot settle within timeoutMs=1. A marker-gated shell tool settles
      // too quickly and takes the "send" path instead, so this one case keeps a slow LLM turn.
      e2e.proxy.mock.prependFixture({
        match: { userMessage: "E2E_RETRY_QUEUED", sequenceIndex: 0 },
        response: { content: "QUEUED_HOLD_OK" },
        latency: 3_000,
      })
      tui.type("E2E_RETRY_QUEUED")
      tui.send(["Enter"])
      await tui.waitFor("esc interrupt", "the busy turn did not start", 20_000)
      tui.send(["F5"])
      // Whether the 1ms settlement timeout ends in a queued prompt or a steer depends on how
      // fast the interrupt settles; assert the durable outcome: Continue runs exactly once.
      await tui.waitFor("QUEUED_CONTINUE_OK", "queued Continue did not run", 30_000)
      expect((await userTexts(e2e, sessionID)).filter((text) => text === "Continue")).toHaveLength(1)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("F5 is ignored while the command palette is open", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await start()
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 0 }, response: { content: "UNEXPECTED_CONTINUE" } })
    const { sessionID, tui } = await open(e2e, "Retry-Modal-E2E", "retry-modal")
    try {
      tui.send(["F10"])
      await Bun.sleep(50)
      tui.type("Rename session")
      await waitFor(async () => commandIsListed(tui.pane(), "Rename session"), "the command palette did not open")
      tui.send(["F5"])
      await Bun.sleep(200)
      expect(tui.pane()).not.toContain("UNEXPECTED_CONTINUE")
      expect(await userTexts(e2e, sessionID)).not.toContain("Continue")
      tui.send(["Escape"])
      await tui.waitUntil(() => !commandIsListed(tui.pane(), "Rename session"), "the command palette did not close")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("F5 leaves the composer draft intact and sends Continue", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await start()
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 0 }, response: { content: "DRAFT_CONTINUE_OK" } })
    const { sessionID, tui } = await open(e2e, "Retry-Draft-E2E", "retry-draft")
    try {
      tui.type("DRAFT_TEXT")
      await tui.waitFor("DRAFT_TEXT", "the draft did not appear")
      tui.send(["F5"])
      await tui.waitFor("DRAFT_CONTINUE_OK", "Continue did not run with a draft present", 20_000)
      expect(tui.pane()).toContain("DRAFT_TEXT")
      const texts = await userTexts(e2e, sessionID)
      expect(texts).toContain("Continue")
      expect(texts).not.toContain("DRAFT_TEXT")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("keybind false keeps slash only and uses the configured Continue text", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await start({ retry: { keybind: false, continueText: "Keep going" } })
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Keep going", sequenceIndex: 0 }, response: { content: "CUSTOM_CONTINUE_OK" } })
    const { sessionID, tui } = await open(e2e, "Retry-Slash-E2E", "retry-slash")
    try {
      tui.send(["F5"])
      // F5 is unbound: a normal prompt is the event that proves enough time passed for a bound
      // F5 to have sent Continue, so there is no need to guess a fixed delay.
      e2e.proxy.mock.prependFixture({ match: { userMessage: "E2E_KEYBIND_PROBE" }, response: { content: "KEYBIND_PROBE_OK" } })
      tui.type("E2E_KEYBIND_PROBE")
      tui.send(["Enter"])
      await tui.waitFor("KEYBIND_PROBE_OK", "the session did not accept a prompt after F5", 20_000)
      expect(await userTexts(e2e, sessionID)).not.toContain("Keep going")

      tui.type("/retry ")
      tui.send(["Enter"])
      await tui.waitFor("CUSTOM_CONTINUE_OK", "the slash command did not use the configured Continue text", 20_000)
      expect(await userTexts(e2e, sessionID)).toContain("Keep going")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("deleting the session while retry waits never sends Continue", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const continueText = "RETRY_DELETE_CONTINUE"
  const e2e = await start({ retry: { continueText, timeoutMs: 30_000 } })
  try {
    const { sessionID, tui } = await open(e2e, "Retry-Delete-E2E", "retry-delete")
    try {
      await holdBusyTurn(e2e, tui, "E2E_RETRY_DELETE_BUSY", "call_retry_delete_busy", "RETRY_DELETE_BUSY")
      tui.send(["F5"])
      const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
      expect(response.ok).toBe(true)
      await tui.waitUntil(() => !tui.pane().includes("Retry-Delete-E2E"), "the TUI did not leave the deleted session", 20_000)
      expect(JSON.stringify(e2e.proxy.mock.getRequests().map((request) => request.body))).not.toContain(continueText)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("the feature switch leaves F5 unbound", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await start({ features: { retry: false } })
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "Continue", sequenceIndex: 0 }, response: { content: "UNEXPECTED_CONTINUE" } })
    const { sessionID, tui } = await open(e2e, "Retry-Disabled-E2E", "retry-disabled")
    try {
      tui.send(["F5"])
      // A normal prompt is the event that proves enough time passed for a bound F5 to have sent
      // Continue, so there is no need to guess a fixed delay.
      e2e.proxy.mock.prependFixture({ match: { userMessage: "E2E_DISABLED_PROBE" }, response: { content: "DISABLED_PROBE_OK" } })
      tui.type("E2E_DISABLED_PROBE")
      tui.send(["Enter"])
      await tui.waitFor("DISABLED_PROBE_OK", "the session did not accept a prompt after F5", 20_000)
      expect(tui.pane()).not.toContain("UNEXPECTED_CONTINUE")
      expect(await userTexts(e2e, sessionID)).not.toContain("Continue")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
