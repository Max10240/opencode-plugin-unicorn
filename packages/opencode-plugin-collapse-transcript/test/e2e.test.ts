import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui, type Tui } from "../../../test/tui-support.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"

setDefaultTimeout(240_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const READY = "Compaction-E2e · GPT-5.6 Luna"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

async function writeCli(e2e: E2E, session: Record<string, unknown>, options: Record<string, unknown> = {}) {
  await writeFile(
    path.join(e2e.configDirectory, "cli.json"),
    `${JSON.stringify({
      $schema: "https://opencode.ai/v2/cli.json",
      session,
      plugins: [{ package: PACKAGE_ROOT, ...(Object.keys(options).length === 0 ? {} : { options }) }],
    }, null, 2)}\n`,
  )
}

async function start(mode: "high" | "low", options: Record<string, unknown> = {}) {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: PACKAGE_ROOT })
  try {
    await writeCli(e2e, { verbosity: mode, thinking: "show", grouping: "auto" }, options)
    return e2e
  } catch (error) {
    await e2e.close()
    throw error
  }
}

/** A read tool call gives the transcript an exploration/activity group with visible body text. */
async function seedRead(e2e: E2E, sessionID: string, marker: string, fileName = `${marker.toLowerCase()}.txt`) {
  const file = path.join(e2e.workspace, fileName)
  await writeFile(file, `${marker}_BODY`)
  const toolID = `call_${marker}`
  e2e.proxy.mock.prependFixture({
    match: { userMessage: marker, sequenceIndex: 0 },
    response: { toolCalls: [{ id: toolID, name: "read", arguments: JSON.stringify({ path: file }) }] },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: `${marker}_READ_OK` } })
  await prompt(e2e, sessionID, marker)
}

async function ready(tui: Tui, title: string) {
  await tui.waitFor(title, "the TUI did not start")
  await tui.waitFor(READY, "the session agent and model did not settle", 30_000)
  if (tui.pane().includes("Connect an integration")) {
    tui.send(["Escape"])
    await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "the integration dialog did not close", 5_000)
  }
}

/** SGR left click at the first character of a visible line. */
function clickLine(tui: Tui, needle: string) {
  const lines = tui.pane().split("\n")
  const row = lines.findIndex((line) => line.includes(needle))
  if (row < 0) throw new Error(`missing ${JSON.stringify(needle)}\n${tui.pane()}`)
  const column = lines[row]!.indexOf(needle) + 1
  clickAt(tui, column, row + 1)
}

function clickAt(tui: Tui, column: number, row: number) {
  tui.send(["-l", `\x1b[<0;${column};${row}M\x1b[<0;${column};${row}m`])
}

type GroupRow = { row: number; icon: "+" | "\u2212" }

/** Visible low-verbosity activity rows, top to bottom. */
function groupRows(tui: Tui): GroupRow[] {
  return tui.pane()
    .split("\n")
    .flatMap((line, index) => {
      const match = line.match(/^\s*([+\u2212])\s+\d+\s+(?:thought|thoughts|command|commands|edit|edits|read|reads|tool|tools|step|steps)\b/)
      return match ? [{ row: index + 1, icon: match[1] as GroupRow["icon"] }] : []
    })
}

test.serial("collapses groups that high verbosity opens by default", async () => {
  const e2e = await start("high")
  try {
    const sessionID = await createSession(e2e, "Collapse-Transcript-High")
    await seedRead(e2e, sessionID, "COLLAPSE_HIGH", "collapse-high.txt")
    const tui = await createTui(e2e, sessionID, "collapse-high", { width: 160, height: 48 })
    try {
      await ready(tui, "Collapse-Transcript-High")
      await tui.waitFor("Collapse all (1)", "the default-expanded group was not counted", 20_000)
      expect(tui.pane()).toContain("Explored")
      expect(tui.pane()).toContain("collapse-high.txt")

      clickLine(tui, "Collapse all (")
      await tui.waitUntil(() => !tui.pane().includes("Collapse all"), "the hint did not disappear after collapsing", 15_000)
      // The group header remains, its expanded body is gone.
      expect(tui.pane()).toContain("Explored")
      expect(tui.pane()).not.toContain("collapse-high.txt")
    } finally {
      tui.close()
    }

    // A new TUI has no persisted count; high verbosity seeds the open group again.
    const restarted = await createTui(e2e, sessionID, "collapse-high-restart", { width: 160, height: 48 })
    try {
      await ready(restarted, "Collapse-Transcript-High")
      await restarted.waitFor("Collapse all (1)", "a restarted TUI did not seed the visible group", 20_000)
    } finally {
      restarted.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("counts a manually expanded activity group and collapses it again", async () => {
  const e2e = await start("low")
  try {
    const sessionID = await createSession(e2e, "Collapse-Transcript-Low")
    await seedRead(e2e, sessionID, "COLLAPSE_LOW", "collapse-low.txt")
    const tui = await createTui(e2e, sessionID, "collapse-low", { width: 160, height: 48 })
    try {
      await ready(tui, "Collapse-Transcript-Low")
      await tui.waitFor("1 read", "the collapsed activity group did not render", 20_000)
      expect(tui.pane()).not.toContain("Collapse all")

      clickLine(tui, "1 read")
      await tui.waitFor("Collapse all (1)", "the manual expansion was not counted", 15_000)
      await tui.waitFor("Explored: 1 read", "the nested exploration group did not render", 15_000)

      // Low verbosity nests exploration inside the activity group; open it too.
      clickLine(tui, "Explored: 1 read")
      await tui.waitFor("Collapse all (2)", "the nested expansion was not counted", 15_000)
      expect(tui.pane()).toContain("collapse-low.txt")

      clickLine(tui, "Collapse all (")
      await tui.waitUntil(() => !tui.pane().includes("Collapse all"), "the hint did not disappear after collapsing", 15_000)
      expect(tui.pane()).not.toContain("collapse-low.txt")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("a revert removes destroyed groups from the count and a fork starts empty", async () => {
  const e2e = await start("high")
  try {
    const parent = await createSession(e2e, "Collapse-Transcript-Lifecycle")
    await seedRead(e2e, parent, "COLLAPSE_LIFECYCLE", "collapse-lifecycle.txt")
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      e2e,
      `/api/experimental/session/${parent}/export`,
    )
    const boundary = exported.data.messages.find(
      (message) => message.type === "user" && typeof message.text === "string" && message.text.includes("COLLAPSE_LIFECYCLE"),
    )?.id
    expect(boundary).toBeString()

    const tui = await createTui(e2e, parent, "collapse-lifecycle", { width: 160, height: 48 })
    try {
      await ready(tui, "Collapse-Transcript-Lifecycle")
      await tui.waitFor("Collapse all (1)", "the parent group was not counted", 20_000)

      // The child is forked before the user prompt, so it has no transcript rows and no hint.
      const forked = await api<{ data: { id: string } }>(e2e, `/api/session/${parent}/fork`, { before: boundary })
      const child = forked.data.id
      const childTui = await createTui(e2e, child, "collapse-fork-child", { width: 160, height: 48 })
      try {
        await ready(childTui, "Collapse-Transcript-Lifecycle")
        expect(childTui.pane()).not.toContain("Collapse all")
      } finally {
        childTui.close()
      }

      // Reverting the parent unmounts the group; the hint must not keep a stale count.
      await api(e2e, `/api/session/${parent}/revert/stage`, { messageID: boundary })
      await api(e2e, `/api/session/${parent}/revert/commit`, {})
      await tui.waitUntil(() => !tui.pane().includes("Collapse all"), "the hint survived the reverted transcript", 20_000)
      expect(tui.pane()).not.toContain("collapse-lifecycle.txt")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("a hint in one folder does not appear in a sibling folder", async () => {
  const e2e = await start("high")
  try {
    const folderB = path.join(e2e.root, "workspace-b")
    await mkdir(folderB, { recursive: true })
    const sessionA = await createSession(e2e, "Collapse-Transcript-Folder-A")
    await seedRead(e2e, sessionA, "COLLAPSE_FOLDER", "collapse-folder.txt")
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Collapse-Transcript-Folder-B",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: folderB },
    })
    const sessionB = created.data.id

    const tuiA = await createTui(e2e, sessionA, "collapse-folder-a", { width: 160, height: 48 })
    const tuiB = await createTui(e2e, sessionB, "collapse-folder-b", { width: 160, height: 48, directory: folderB })
    try {
      await ready(tuiA, "Collapse-Transcript-Folder-A")
      await ready(tuiB, "Collapse-Transcript-Folder-B")
      await tuiA.waitFor("Collapse all (1)", "folder A did not count its group", 20_000)
      expect(tuiB.pane()).not.toContain("Collapse all")
    } finally {
      tuiA.close()
      tuiB.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("collapses groups in a long multi-page transcript", async () => {
  const e2e = await start("high")
  try {
    const fixture = await seedConversation(e2e, { turns: 80, prefix: "LONG" })
    const tui = await createTui(e2e, fixture.sessionID, "collapse-long", { width: 160, height: 48 })
    try {
      await ready(tui, "Fixture-LONG")
      await tui.waitUntil(
        () => tui.pane().includes("Collapse all ("),
        "the long transcript did not count any expanded group",
        30_000,
      )
      const count = Number(tui.pane().match(/Collapse all \((\d+)\)/)?.[1])
      expect(count).toBeGreaterThan(0)

      clickLine(tui, "Collapse all (")
      await tui.waitUntil(
        () => !tui.pane().includes("Collapse all"),
        "the long transcript did not collapse",
        30_000,
      )
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("keeps counting a group after its header scrolls away", async () => {
  const e2e = await start("low")
  try {
    const fixture = await seedConversation(e2e, { turns: 8, prefix: "SCROLL" })
    const tui = await createTui(e2e, fixture.sessionID, "collapse-scroll", { width: 160, height: 48 })
    try {
      await ready(tui, "Fixture-SCROLL")
      await tui.waitUntil(() => groupRows(tui).length > 0, "no activity groups rendered", 20_000)

      // Click a currently-collapsed group row from the visible pane. Which group is
      // visible depends on scroll settling, so retry until the count actually moves.
      const clickCollapsed = async (fromEnd: boolean, expected: string) => {
        for (let attempt = 0; attempt < 6; attempt++) {
          const rows = groupRows(tui).filter((row) => row.icon === "+")
          const target = fromEnd ? rows.at(-1) : rows[0]
          if (!target) break
          clickAt(tui, 8, target.row)
          try {
            await tui.waitFor(expected, "group expansion was not counted", 3_000)
            return
          } catch { /* row shifted while mounting; re-read the pane and click again */ }
        }
        await tui.waitFor(expected, "the group expansion was not counted", 15_000)
      }
      await clickCollapsed(true, "Collapse all (1)")

      // Navigate to the first message. The expanded bottom header is now off the viewport.
      tui.send(["C-g"])
      await tui.waitFor("SCROLL_USER_000", "the first message did not come into view", 20_000)
      expect(tui.pane()).not.toContain("SCROLL_USER_007")
      await tui.waitUntil(() => groupRows(tui).length > 0, "the top groups did not render", 20_000)

      await clickCollapsed(false, "Collapse all (2)")

      clickLine(tui, "Collapse all (")
      await tui.waitUntil(() => !tui.pane().includes("Collapse all"), "the hint did not disappear", 15_000)
      tui.send(["C-M-g"])
      await tui.waitUntil(
        () => !groupRows(tui).some((group) => group.icon === "\u2212"),
        "the offscreen group stayed expanded after Collapse all",
        15_000,
      )
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
