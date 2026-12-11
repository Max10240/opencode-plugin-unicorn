import { expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui, type Tui } from "../../../test/tui-support.js"

setDefaultTimeout(120_000)

const RPC = "max10240.memories"
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")

async function openMemories(tui: Tui) {
  tui.send(["C-p"])
  await tui.waitFor("Search commands", "command palette did not open", 10_000)
  tui.type("memories")
  await tui.waitFor("Important memories", "memories command missing from palette", 10_000)
  tui.send(["Enter"])
  await tui.waitFor("Selected 0 user turn(s)", "memories panel did not open", 10_000)
}

test("memories panel ignores printable action keys and needs a second ctrl+d to delete", async () => {
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: PACKAGE_ROOT })
  const sessionID = await createSession(e2e, "Memories-TUI")
  const tui = await createTui(e2e, sessionID, "memories-tui", { width: 180, height: 48 })
  const query = `?location[directory]=${encodeURIComponent(e2e.workspace)}`
  const count = async () => {
    const state = await api<{ output?: { entries: unknown[] } }>(e2e, `/api/rpc/${RPC}/list${query}`, {
      input: { sessionID, directory: e2e.workspace },
    })
    return state.output?.entries.length ?? 0
  }
  try {
    await tui.waitFor("Memories-TUI", "TUI did not start")
    if (tui.pane().includes("Connect an integration")) {
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "integration dialog did not close", 5_000)
    }
    await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "model did not settle", 30_000)
    await prompt(e2e, sessionID, "MEMORIES_TUI_FIRST")
    await prompt(e2e, sessionID, "MEMORIES_TUI_SECOND")

    // Wait for the autocomplete result before Enter: while autocomplete is visible,
    // Enter selects the suggestion instead of submitting the prompt.
    await openMemories(tui)
    await tui.waitFor("MEMORIES_TUI_SECOND", "messages did not load into the panel", 10_000)

    // Panel has a search input: printable action letters must only filter, never act.
    tui.type("dxaer")
    await tui.waitFor("dxaer", "the panel search input did not receive the text")
    expect(tui.pane()).not.toContain("Press ctrl+d again")
    expect(tui.pane()).toContain("Selected 0 user turn(s)")
    expect(await count()).toBe(0)
    for (let index = 0; index < 5; index++) tui.send(["BSpace"])
    await tui.waitUntil(() => !tui.pane().includes("dxaer"), "search filter did not clear")

    tui.send(["C-x"])
    await tui.waitFor("Selected 1 user turn(s)", "ctrl+x did not select the turn")
    tui.send(["C-a"])
    // The success toast is transient; assert the durable Saved view and stored entry instead.
    await tui.waitFor("Important memories Saved", "ctrl+a did not save the selection")
    expect(await count()).toBe(1)
    await tui.waitUntil(() => tui.pane().includes("memories 1"), "footer did not show the memory count", 10_000)
    // The instruction preview keeps the user text but references the agent reply by ID.
    tui.send(["C-g"])
    await tui.waitFor("Instruction preview", "ctrl+g did not open the preview", 10_000)
    await tui.waitUntil(() => tui.pane().includes("AGENT: A"), "preview did not contain an A ID", 10_000)
    expect(tui.pane()).toContain("MEMORIES_TUI_SECOND")
    tui.send(["Escape"])
    await tui.waitFor("Important memories Saved", "escape did not return to Saved", 10_000)

    // In Saved view a bare printable 'd' must not delete the entry.
    tui.type("d")
    await waitFor(async () => tui.pane().includes("d"), "printable key did not reach the search input", 5_000)
    expect(tui.pane()).not.toContain("Press ctrl+d again")
    expect(await count()).toBe(1)
    tui.send(["BSpace"])

    // First ctrl+d arms; second confirms.
    tui.send(["C-d"])
    await tui.waitFor("Press ctrl+d again", "first ctrl+d did not request confirmation")
    expect(await count()).toBe(1)
    tui.send(["C-d"])
    await waitFor(async () => (await count()) === 0, "second ctrl+d did not delete the entry", 10_000)
    await tui.waitUntil(() => !tui.pane().includes("memories 1"), "footer did not clear the memory count", 10_000)
  } finally {
    await tui.close()
    await e2e.close()
  }
})

test("footer appears with content, opens Saved, and hides empty or Recall footers", async () => {
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: PACKAGE_ROOT })
  const sessionID = await createSession(e2e, "Memories-Footer")
  const tui = await createTui(e2e, sessionID, "memories-footer", { width: 180, height: 48 })
  try {
    await tui.waitFor("Memories-Footer", "TUI did not start")
    if (tui.pane().includes("Connect an integration")) {
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "integration dialog did not close", 5_000)
    }
    await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "model did not settle", 30_000)
    await prompt(e2e, sessionID, "MEMORIES_FOOTER_PROBE")

    // Empty footer segments are omitted, and a disabled Recall contributes nothing.
    await tui.waitUntil(() => !tui.pane().includes("memories none"), "empty memory footer was not hidden", 10_000)
    expect(tui.pane()).not.toContain("recall")

    // The command palette entry still opens Messages.
    await openMemories(tui)
    await tui.waitFor("MEMORIES_FOOTER_PROBE", "messages did not load")
    tui.send(["C-g"])
    await tui.waitFor("Instruction preview", "ctrl+g did not open the instruction")
    expect(tui.pane()).toContain("memories none")
    expect(tui.pane()).toContain("none")
    tui.send(["C-g"])
    await tui.waitFor("Important memories Saved", "ctrl+g did not return to Saved")

    tui.send(["Tab"])
    await tui.waitFor("Important memories Messages", "tab did not return to Messages")
    tui.send(["C-x"])
    await tui.waitFor("Selected 1 user turn(s)", "ctrl+x did not select the turn")
    tui.send(["C-a"])
    await tui.waitFor("Important memories Saved", "ctrl+a did not save the selection")
    await tui.waitUntil(() => tui.pane().includes("memories 1"), "footer did not show one memory", 10_000)

    tui.send(["Escape"])
    await tui.waitUntil(() => !tui.pane().includes("Important memories Saved"), "panel did not close")
    await tui.waitUntil(() => tui.pane().includes("memories 1"), "footer did not update after saving", 10_000)
    tui.clickText("memories 1")
    await tui.waitFor("Important memories Saved", "footer click did not reopen Saved")
    tui.send(["C-g"])
    await tui.waitFor("Instruction preview", "ctrl+g did not reopen the instruction")
    expect(tui.pane()).toContain("## Important memories (curated by user)")
    expect(tui.pane()).toContain("memories 1 ·")
    tui.send(["C-g"])
    await tui.waitFor("Important memories Saved", "ctrl+g did not return to Saved again")
  } finally {
    await tui.close()
    await e2e.close()
  }
})

test("arrow navigation keeps the highlighted row inside the scroll view", async () => {
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: PACKAGE_ROOT })
  try {
    const base = await createSession(e2e, "Scroll-Seed")
    await prompt(e2e, base, "SCROLL_BASE")
    const exported = await api<any>(e2e, `/api/experimental/session/${base}/export`)
    const user = exported.data.messages.find((message: any) => message.type === "user")
    const assistant = exported.data.messages.find((message: any) => message.type === "assistant")
    const root = crypto.randomUUID().replaceAll("-", "")
    const messages: any[] = []
    for (let index = 0; index < 60; index++) {
      const id = (offset: number) => `msg_${String(index * 2 + offset).padStart(6, "0")}${root}`
      messages.push({ ...user, id: id(0), time: { created: 1000 + index * 10 }, text: `SCROLL_MARK_${index}` })
      const tool = (n: number) => ({
        type: "tool", id: `${id(1)}_${n}`, name: "shell",
        state: { status: "completed", input: { command: "bun run check" }, content: [{ type: "text", text: "ok" }] },
        time: { created: 1001 + index * 10, completed: 1002 + index * 10 },
      })
      messages.push({ ...assistant, id: id(1), time: { created: 1001 + index * 10, completed: 1002 + index * 10 }, content: [{ type: "text", text: "ok" }, tool(0), tool(1), tool(2)] })
    }
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...exported.data.info, id: `ses_scroll_${root}`, title: "Scroll-Session" },
      messages,
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id as string
    const tui = await createTui(e2e, sessionID, "scroll-tui", { width: 180, height: 32 })
    try {
      await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "model did not settle", 30_000)
      await openMemories(tui)
      await tui.waitFor("SCROLL_MARK_59", "messages did not load into the panel", 10_000)
      // The aggregated tool label renders in a later frame than the message rows; wait for the
      // panel to settle instead of asserting whichever frame happened to be current.
      await tui.waitFor("memories none", "memories panel did not settle", 10_000)
      await tui.waitFor("shell x3", "tool aggregation did not render in the panel", 10_000)

      // Route through a view that unmounts the search input, then return to Saved.
      tui.send(["C-g"])
      await tui.waitFor("Instruction preview", "ctrl+g did not open the preview", 10_000)
      tui.send(["Escape"])
      await tui.waitFor("Important memories Saved", "escape did not return to Saved", 10_000)
      tui.type("SCROLL_MARK_34")
      await tui.waitUntil(() => (tui.pane().match(/SCROLL_MARK_34/g) ?? []).length === 1, "search input lost focus after leaving preview", 10_000)
      for (let index = 0; index < 14; index++) tui.send(["BSpace"])
      await tui.waitUntil(() => !tui.pane().includes("SCROLL_MARK_34"), "search filter did not clear")

      tui.send(["Tab"])
      await tui.waitFor("Important memories Messages", "tab did not return to Messages", 10_000)
      tui.send(["C-x"])
      await tui.waitFor("Selected 1 user turn(s)", "ctrl+x did not select the focused turn")
      tui.send(["C-x"])
      await tui.waitFor("Selected 0 user turn(s)", "ctrl+x did not deselect the focused turn")

      // Newest first; 25 Down presses land on SCROLL_MARK_34, far past the visible rows.
      for (let index = 0; index < 25; index++) tui.send(["Down"])
      await tui.waitUntil(() => tui.pane().includes("SCROLL_MARK_34"), "selected row did not scroll into view", 10_000)
      expect(tui.pane()).toContain("SCROLL_MARK_34")

      tui.send(["C-g"])
      await tui.waitFor("Instruction preview", "ctrl+g did not open the preview", 10_000)
      expect(tui.pane()).toContain("memories none")
      tui.send(["Escape"])
      await tui.waitFor("Important memories Saved", "escape did not return from preview", 10_000)
    } finally {
      await tui.close()
    }
  } finally {
    await e2e.close()
  }
})
