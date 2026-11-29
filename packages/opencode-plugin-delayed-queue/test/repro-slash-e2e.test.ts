import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
let e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>

beforeAll(async () => {
  e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { recheckMs: 1_000 },
  })
})

afterAll(async () => {
  await e2e?.close()
})

async function delayedStatus(sessionID: string) {
  const query = `?location[directory]=${encodeURIComponent(e2e.workspace)}`
  return (await api<{ output?: Record<string, unknown> }>(e2e, `/api/rpc/max10240.delayed-queue/status${query}`, { input: { sessionID } })).output
}

test("REPRO: /delayed-queue with arguments queues instead of sending a plain message", async () => {
  const sessionID = await createSession(e2e, "Delayed-Queue-Slash-Repro")
  const tui = await createTui(e2e, sessionID, "delayed-queue-slash-repro", { width: 180, height: 48 })
  try {
    await tui.waitFor("Delayed-Queue-Slash-Repro", "TUI did not start")
    await Bun.sleep(600)
    if (tui.pane().includes("Connect an integration")) {
      tui.send(["Escape"])
      await Bun.sleep(250)
    }
    await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "session agent and model did not settle", 30_000)

    // Hold the session busy with a marker-gated shell tool so a queued item stays visible.
    const marker = path.join(e2e.workspace, `slash-hold-${crypto.randomUUID()}.marker`)
    const toolID = "call_slash_hold"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_REPRO_SLASH_HOLD", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: toolID,
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo SLASH_HOLD_RELEASED`,
            }),
          },
        ],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: "SLASH_HOLD_OK" } })
    tui.type("E2E_REPRO_SLASH_HOLD")
    tui.send(["Enter"])
    await tui.waitFor("esc interrupt", "the holding turn did not start", 20_000)

    tui.type("/delayed-queue E2E_REPRO_SLASH_ARG")
    await Bun.sleep(300)
    tui.send(["Enter"])

    await tui.waitFor("1 delayed", "slash command did not queue the message", 10_000)
    await writeFile(marker, "ready")
    const state = await delayedStatus(sessionID)
    expect((state?.items as Array<{ text: string }> | undefined)?.map((item) => item.text)).toContain("E2E_REPRO_SLASH_ARG")
  } finally {
    await tui.close()
  }
})
