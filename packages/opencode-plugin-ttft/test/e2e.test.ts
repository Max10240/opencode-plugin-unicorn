import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, headers } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui, type Tui } from "../../../test/tui-support.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"

setDefaultTimeout(240_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const READY = "Compaction-E2e · GPT-5.6 Luna"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Msg = Record<string, any>

async function start(options: Record<string, unknown> = {}) {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: PACKAGE_ROOT })
  try {
    await writeFile(
      path.join(e2e.configDirectory, "cli.json"),
      `${JSON.stringify({
        $schema: "https://opencode.ai/v2/cli.json",
        session: { verbosity: "low", thinking: "show", grouping: "auto" },
        plugins: [{ package: PACKAGE_ROOT, ...(Object.keys(options).length === 0 ? {} : { options }) }],
      }, null, 2)}\n`,
    )
    return e2e
  } catch (error) {
    await e2e.close()
    throw error
  }
}

async function ready(tui: Tui, title: string) {
  await tui.waitFor(title, "the TUI did not start")
  await tui.waitFor(READY, "the session agent and model did not settle", 30_000)
  if (tui.pane().includes("Connect an integration")) {
    tui.send(["Escape"])
    await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "the integration dialog did not close", 5_000)
  }
}

/**
 * Seeds a fresh session from the shared conversation fixture, stamping per-case
 * time.created / time.firstToken timestamps through the fixture adjustMessages hook before
 * its single import. The shared fixture itself records no firstToken, so positive TTFT cases
 * derive their timing there instead of changing the rows every other plugin consumes. Each
 * call seeds its own session; cases never share mutable state.
 */
async function seedAdjusted(
  e2e: E2E,
  opts: {
    readonly title: string
    readonly prefix: string
    readonly turns?: number
    readonly compactEvery?: number
    readonly splitReplies?: boolean
    readonly directory?: string
    readonly adjust: (messages: Msg[], helpers: { readonly userText: (index: number) => string; readonly agentText: (index: number, fragment?: number) => string }) => void
  },
) {
  let messages: Msg[] = []
  const fixture = await seedConversation(e2e, {
    turns: opts.turns ?? 12,
    compactEvery: opts.compactEvery ?? 0,
    prefix: opts.prefix,
    splitReplies: opts.splitReplies ?? false,
    locationDirectory: opts.directory,
    adjustMessages: (rows, helpers) => {
      messages = rows as Msg[]
      opts.adjust(rows as Msg[], helpers)
    },
  })
  return { fixture, sessionID: fixture.sessionID, title: `Fixture-${opts.prefix}`, messages }
}

function userIndex(messages: Msg[], fixture: { readonly userText: (index: number) => string }, turn: number) {
  const index = messages.findIndex((message) => message.type === "user" && message.text === fixture.userText(turn))
  if (index < 0) throw new Error(`seeded user turn ${turn} not found`)
  return index
}

/** Assistant steps of one turn, in stored order (the shared fixture groups them contiguously after the prompt). */
function turnSteps(messages: Msg[], fixture: { readonly userText: (index: number) => string }, turn: number) {
  const steps: Msg[] = []
  for (let index = userIndex(messages, fixture, turn) + 1; index < messages.length; index++) {
    if (messages[index]!.type !== "assistant") break
    steps.push(messages[index]!)
  }
  if (steps.length === 0) throw new Error(`seeded turn ${turn} has no assistant steps`)
  return steps
}

function setStep(step: Msg, created: number, firstToken?: number) {
  step.time = firstToken === undefined
    ? { created, streamed: created + 10, completed: created + 20 }
    : { created, firstToken, streamed: firstToken + 10, completed: firstToken + 20 }
}

/** Gives one seeded turn a TTFT profile: offsets[i] is step i firstToken delay, undefined means none recorded. */
function profileTurn(messages: Msg[], fixture: { readonly userText: (index: number) => string }, turn: number, offsets: Array<number | undefined>, base = 900_000) {
  const steps = turnSteps(messages, fixture, turn)
  steps.forEach((step, index) => {
    const created = base + index * 10_000
    const offset = offsets[index]
    setStep(step, created, offset === undefined ? undefined : created + offset)
  })
  return steps
}

test("shows the latest long-history turn TTFT from its first token-producing step", async () => {
  const e2e = await start()
  try {
    const seed = await seedAdjusted(e2e, {
      title: "Timing-Long", prefix: "LTTFT", turns: 80, compactEvery: 40,
      adjust: (messages, fixture) => {
        profileTurn(messages, fixture, 78, [610, 610, 610])
        // Turn 79 in the shared fixture is a two-step turn; the later step waits longer on purpose.
        profileTurn(messages, fixture, 79, [250, 900])
      },
    })
    const tui = await createTui(e2e, seed.sessionID, "timing-long", { width: 160, height: 48 })
    try {
      await ready(tui, seed.title)
      await tui.waitFor("ttft 250ms", "the latest turn TTFT was not shown", 20_000)
      expect(tui.pane()).not.toContain("ttft 900ms")
      expect(tui.pane()).not.toContain("ttft 610ms")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("split fragments own their segment and steps without a first token are skipped", async () => {
  const e2e = await start()
  try {
    const split = await seedAdjusted(e2e, {
      title: "Timing-Split", prefix: "STTFT", turns: 16, compactEvery: 5, splitReplies: true,
      adjust: (messages, fixture) => {
        profileTurn(messages, fixture, 15, [111, 222])
        const fragment = messages.find((message) => typeof message.id === "string" && message.id.startsWith("msg_split_15_"))
        if (!fragment) throw new Error("seeded split fragment for turn 15 not found")
        setStep(fragment, 950_000, 950_777)
      },
    })
    const splitTui = await createTui(e2e, split.sessionID, "timing-split", { width: 160, height: 48 })
    try {
      await ready(splitTui, split.title)
      await splitTui.waitFor("ttft 777ms", "the split fragment TTFT was not shown", 20_000)
      expect(splitTui.pane()).not.toContain("ttft 111ms")
      expect(splitTui.pane()).not.toContain("ttft 222ms")
    } finally {
      splitTui.close()
    }

    const skipped = await seedAdjusted(e2e, {
      title: "Timing-Skipped-Step", prefix: "STTB", turns: 16, compactEvery: 5,
      adjust: (messages, fixture) => {
        profileTurn(messages, fixture, 15, [undefined, 600])
      },
    })
    const skippedTui = await createTui(e2e, skipped.sessionID, "timing-skipped", { width: 160, height: 48 })
    try {
      await ready(skippedTui, skipped.title)
      await skippedTui.waitFor("ttft 600ms", "the later step TTFT was not shown", 20_000)
    } finally {
      skippedTui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("the first request after repeated compaction reports its own TTFT", async () => {
  const e2e = await start()
  try {
    const seed = await seedAdjusted(e2e, {
      title: "Timing-After-Compaction", prefix: "CTTFT", turns: 12, compactEvery: 4,
      adjust: (messages, fixture) => {
        profileTurn(messages, fixture, 11, [111, 222])
        // Append a live-shaped turn after the seeded compaction rows: the first request
        // OpenCode runs immediately after compaction.
        const source = messages[userIndex(messages, fixture, 11)]!
        const suffix = `_post_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`
        const idle = [...messages].reverse().find((message) => message.type === "idle")
        if (!idle) throw new Error("seeded idle marker not found")
        const steps = turnSteps(messages, fixture, 11).map((step) => structuredClone(step) as Msg)
        steps.forEach((step, index) => {
          step.id = `${step.id}${suffix}`
          const created = 2_000_000 + index * 10_000
          setStep(step, created, created + (index === 0 ? 333 : 888))
        })
        messages.push(
          { ...structuredClone(source), id: `${source.id}${suffix}`, text: fixture.userText(900), time: { created: 1_950_000 } },
          ...steps,
          { ...structuredClone(idle), id: `${idle.id}${suffix}`, time: { created: 2_100_000 } },
        )
      },
    })
    const tui = await createTui(e2e, seed.sessionID, "timing-after-compaction", { width: 160, height: 48 })
    try {
      await ready(tui, seed.title)
      await tui.waitFor("ttft 333ms", "the post-compaction TTFT was not shown", 20_000)
      expect(tui.pane()).not.toContain("ttft 111ms")
      expect(tui.pane()).not.toContain("ttft 888ms")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("reverting the latest turn, then across a compaction boundary, drops stale TTFT values", async () => {
  const e2e = await start()
  try {
    const seed = await seedAdjusted(e2e, {
      title: "Timing-Revert", prefix: "RTTFT", turns: 16, compactEvery: 4,
      adjust: (messages, fixture) => {
        profileTurn(messages, fixture, 3, [111, 111])
        profileTurn(messages, fixture, 10, [610, 610, 610])
        profileTurn(messages, fixture, 15, [222, 222])
      },
    })
    const tui = await createTui(e2e, seed.sessionID, "timing-revert", { width: 160, height: 48 })
    try {
      await ready(tui, seed.title)
      await tui.waitFor("ttft 222ms", "the latest turn TTFT was not shown before revert", 20_000)
      const userID = (turn: number) => seed.messages[userIndex(seed.messages, seed.fixture, turn)]!.id as string
      await api(e2e, `/api/session/${seed.sessionID}/revert/stage`, { messageID: userID(11) })
      await api(e2e, `/api/session/${seed.sessionID}/revert/commit`, {})
      await tui.waitFor("ttft 610ms", "the TTFT after reverting the latest turn was not shown", 20_000)
      expect(tui.pane()).not.toContain("ttft 222ms")
      await api(e2e, `/api/session/${seed.sessionID}/revert/stage`, { messageID: userID(4) })
      await api(e2e, `/api/session/${seed.sessionID}/revert/commit`, {})
      await tui.waitFor("ttft 111ms", "the TTFT after reverting across compaction was not shown", 20_000)
      expect(tui.pane()).not.toContain("ttft 610ms")
      expect(tui.pane()).not.toContain("ttft 222ms")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("fork keeps parent and child TTFT isolated with copied records readable in the child", async () => {
  const e2e = await start()
  try {
    const seed = await seedAdjusted(e2e, {
      title: "Timing-Fork", prefix: "FTTFT", turns: 12,
      adjust: (messages, fixture) => {
        profileTurn(messages, fixture, 10, [610, 610, 610])
        profileTurn(messages, fixture, 11, [250, 900])
      },
    })
    const parentTui = await createTui(e2e, seed.sessionID, "timing-fork-parent", { width: 160, height: 48 })
    try {
      await ready(parentTui, seed.title)
      await parentTui.waitFor("ttft 250ms", "the parent TTFT was not shown", 20_000)
      const boundary = seed.messages[userIndex(seed.messages, seed.fixture, 11)]!.id as string
      const forked = await api<{ data: { id: string } }>(e2e, `/api/session/${seed.sessionID}/fork`, { before: boundary })
      const child = forked.data.id
      const exported = await api<{ data: { messages: Msg[] } }>(e2e, `/api/experimental/session/${child}/export`)
      expect(exported.data.messages.some((message) => message.type === "assistant" && JSON.stringify(message.content ?? []).includes(seed.fixture.agentText(10, 0)))).toBe(true)
      const childTui = await createTui(e2e, child, "timing-fork-child", { width: 160, height: 48 })
      try {
        await ready(childTui, seed.title)
        await childTui.waitFor("ttft 610ms", "the child TTFT was not shown", 20_000)
        expect(childTui.pane()).not.toContain("ttft 250ms")
        expect(parentTui.pane()).toContain("ttft 250ms")
        expect(parentTui.pane()).not.toContain("ttft 610ms")
      } finally {
        childTui.close()
      }
    } finally {
      parentTui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("deleting one session leaves its sibling untouched and restart recomputes the in-progress TTFT", async () => {
  const e2e = await start()
  try {
    const folderB = path.join(e2e.root, "workspace-b")
    await mkdir(folderB, { recursive: true })
    const a = await seedAdjusted(e2e, {
      title: "Timing-Delete-A", prefix: "DAA", turns: 10,
      adjust: (messages, fixture) => profileTurn(messages, fixture, 9, [250, 900, 901]),
    })
    const b = await seedAdjusted(e2e, {
      title: "Timing-Delete-B", prefix: "DBB", turns: 10, directory: folderB,
      adjust: (messages, fixture) => {
        const steps = profileTurn(messages, fixture, 9, [610, 610, 610])
        // Leave the latest step unfinished: first token recorded, nothing completed.
        steps[0]!.time = { created: 930_000, firstToken: 930_610 }
      },
    })
    const tuiA = await createTui(e2e, a.sessionID, "timing-delete-a", { width: 160, height: 48 })
    const tuiB = await createTui(e2e, b.sessionID, "timing-delete-b", { width: 160, height: 48, directory: folderB })
    try {
      await ready(tuiA, a.title)
      await ready(tuiB, b.title)
      await tuiA.waitFor("ttft 250ms", "session A TTFT was not shown", 20_000)
      await tuiB.waitFor("ttft 610ms", "session B TTFT was not shown", 20_000)
      expect(tuiA.pane()).not.toContain("ttft 610ms")
      expect(tuiB.pane()).not.toContain("ttft 250ms")
      const deleted = await fetch(`${e2e.baseURL}/api/session/${a.sessionID}`, { method: "DELETE", headers: headers() })
      if (!deleted.ok) throw new Error(`session deletion failed (${deleted.status}): ${await deleted.text()}`)
      expect(tuiB.pane()).toContain("ttft 610ms")
      let exported = true
      try {
        await api(e2e, `/api/experimental/session/${a.sessionID}/export`)
      } catch {
        exported = false
      }
      expect(exported).toBe(false)
    } finally {
      tuiA.close()
      tuiB.close()
    }
    await e2e.restart()
    const restarted = await createTui(e2e, b.sessionID, "timing-delete-b-restarted", { width: 160, height: 48, directory: folderB })
    try {
      await ready(restarted, b.title)
      await restarted.waitFor("ttft 610ms", "the TTFT did not survive a server restart", 20_000)
    } finally {
      restarted.close()
    }
  } finally {
    await e2e.close()
  }
})

test("the feature switch and legacy sessions without firstToken show nothing", async () => {
  const e2e = await start({ enabled: false })
  try {
    const off = await seedAdjusted(e2e, {
      title: "Timing-Off", prefix: "OFFT", turns: 10,
      adjust: (messages, fixture) => profileTurn(messages, fixture, 9, [250, 900, 901]),
    })
    const offTui = await createTui(e2e, off.sessionID, "timing-off", { width: 160, height: 48 })
    try {
      await ready(offTui, off.title)
      await offTui.waitFor(off.fixture.agentText(9, 0), "the seeded reply did not load", 20_000)
      expect(offTui.pane()).not.toContain("ttft")
    } finally {
      offTui.close()
    }

    const legacy = await seedConversation(e2e, { turns: 10, compactEvery: 0, prefix: "LEGTT", splitReplies: false })
    const legacyTui = await createTui(e2e, legacy.sessionID, "timing-legacy", { width: 160, height: 48 })
    try {
      await ready(legacyTui, "Fixture-LEGTT")
      await legacyTui.waitFor(legacy.agentText(9, 0), "the legacy reply did not load", 20_000)
      expect(legacyTui.pane()).not.toContain("ttft")
    } finally {
      legacyTui.close()
    }
  } finally {
    await e2e.close()
  }
})
