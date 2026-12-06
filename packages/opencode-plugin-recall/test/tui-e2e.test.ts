import { expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"
import { createTui, type Tui } from "../../../test/tui-support.js"

setDefaultTimeout(120_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")

async function instruction(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string): Promise<string> {
  const result = await api<{ data: Array<{ key: string; value?: string }> }>(
    e2e,
    `/api/experimental/session/${sessionID}/instructions/entries`,
  )
  return result.data.find((entry) => entry.key === "recall.messages")?.value ?? ""
}

async function compact(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string) {
  await api(e2e, `/api/session/${sessionID}/compact`, {})
  await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
}

async function openRecall(tui: Tui) {
  tui.type("/recall")
  await tui.waitFor("Show the turns currently restored after compaction", "the /recall command did not appear", 10_000)
  tui.send(["Enter"])
  await tui.waitFor("Recall Injected turns", "recall panel did not open", 10_000)
}

test("recall footer and /recall open the injected list and exact instruction", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { features: { memories: false } },
  })
  try {
    const conversation = await seedConversation(e2e, { turns: 12, prefix: "RTUI" })
    await compact(e2e, conversation.sessionID)
    await prompt(e2e, conversation.sessionID, "RTUI_AFTER")
    const text = await instruction(e2e, conversation.sessionID)
    const count = (text.match(/^--- \[U\d+\]/gm) ?? []).length
    expect(count).toBeGreaterThan(0)

    const tui = await createTui(e2e, conversation.sessionID, "recall-tui", { width: 180, height: 48 })
    try {
      await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "model did not settle", 30_000)
      expect(tui.pane()).not.toContain("memories")
      await tui.waitFor(`recall ${count} turns`, "footer did not show the recall count", 10_000)
      tui.clickText(`recall ${count} turns`)
      await tui.waitFor("Recall Injected turns", "footer click did not open Recall")
      await tui.waitFor("RTUI_USER_", "recall list did not load the injected user text", 10_000)
      expect(tui.pane()).not.toContain("Search")

      // Read-only list: printable action keys and delete do nothing here.
      tui.send(["C-d"])
      tui.type("dx")
      expect(tui.pane()).toContain("RTUI_USER_")

      tui.send(["C-g"])
      await tui.waitFor("Recall Instruction", "ctrl+g did not open the instruction")
      expect(tui.pane()).toContain("## Earlier conversation")
      expect(tui.pane()).toContain("User messages are authoritative.")
      expect(tui.pane()).toContain(`recall ${count} turns`)
      expect(tui.pane()).not.toContain("<context key=")
      tui.send(["C-g"])
      await tui.waitFor("Recall Injected turns", "ctrl+g did not return to the list")
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Recall Injected turns"), "recall panel did not close")

      await openRecall(tui)
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Recall Injected turns"), "recall panel did not close after /recall")
    } finally {
      await tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("empty recall footer shows none and opens empty list and instruction", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { features: { memories: false } },
  })
  const sessionID = await createSession(e2e, "Recall-Empty")
  const tui = await createTui(e2e, sessionID, "recall-empty", { width: 180, height: 48 })
  try {
    await tui.waitFor("Recall-Empty", "TUI did not start")
    if (tui.pane().includes("Connect an integration")) {
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "integration dialog did not close", 5_000)
    }
    await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "model did not settle", 30_000)
    expect(tui.pane()).not.toContain("memories")
    await tui.waitFor("recall none", "empty recall footer was not shown")
    tui.clickText("recall none")
    await tui.waitFor("Recall Injected turns", "empty footer click did not open Recall")
    expect(tui.pane()).toContain("none")
    tui.send(["C-g"])
    await tui.waitFor("Recall Instruction", "ctrl+g did not open the empty instruction")
    expect(tui.pane()).toContain("none")
    tui.send(["C-g"])
    await tui.waitFor("Recall Injected turns", "ctrl+g did not return to the empty list")
  } finally {
    await tui.close()
    await e2e.close()
  }
})

test("both footers render and open their own panels", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const conversation = await seedConversation(e2e, { turns: 12, prefix: "BOTH" })
    await compact(e2e, conversation.sessionID)
    await prompt(e2e, conversation.sessionID, "BOTH_AFTER")
    const text = await instruction(e2e, conversation.sessionID)
    const count = (text.match(/^--- \[U\d+\]/gm) ?? []).length
    const query = `?location[directory]=${encodeURIComponent(e2e.workspace)}`
    await api(e2e, `/api/rpc/max10240.memories/add${query}`, {
      input: { sessionID: conversation.sessionID, directory: e2e.workspace, seqs: [1] },
    })

    const tui = await createTui(e2e, conversation.sessionID, "both-footers", { width: 180, height: 48 })
    try {
      await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "model did not settle", 30_000)
      await tui.waitFor("memories 1", "memory footer missing", 10_000)
      await tui.waitFor(`recall ${count} turns`, "recall footer missing", 10_000)
      expect(tui.pane().indexOf("memories 1")).toBeLessThan(tui.pane().indexOf(`recall ${count} turns`))

      tui.clickText("memories 1")
      await tui.waitFor("Important memories Saved", "memory footer click opened the wrong panel")
      await tui.waitFor("memories 1 ·", "memory panel did not show its own stats")
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Important memories Saved"), "memory panel did not close")

      tui.clickText(`recall ${count} turns`)
      await tui.waitFor("Recall Injected turns", "recall footer click opened the wrong panel")
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Recall Injected turns"), "recall panel did not close")
    } finally {
      await tui.close()
    }
  } finally {
    await e2e.close()
  }
})
