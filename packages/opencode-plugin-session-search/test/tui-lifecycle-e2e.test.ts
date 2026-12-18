import { expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"

setDefaultTimeout(300_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

async function enableSessionSearch(e2e: E2E) {
  await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
    plugins: [{ package: PACKAGE_ROOT, options: { sessionSearch: { keybind: "f8" } } }],
  }, null, 2)}\n`)
}

async function importTranscript(e2e: E2E, input: { turns: number; title: string; workspace?: string; compact?: boolean }) {
  const seeded = await createSession(e2e, `${input.title}-Seed`)
  await prompt(e2e, seeded, "LIFECYCLE_SEED")
  const original = (await api<any>(e2e, `/api/experimental/session/${seeded}/export`)).data
  const user = original.messages.find((message: any) => message.type === "user")
  const assistant = original.messages.find((message: any) => message.type === "assistant")
  const idle = original.messages.find((message: any) => message.type === "idle")
  const rootID = crypto.randomUUID().replaceAll("-", "")
  const id = (index: number) => `msg_00000000${String(index).padStart(6, "0")}${rootID}`
  const messages: any[] = []
  const start = Date.now() - 1_000_000
  for (let index = 0; index < input.turns; index++) {
    const mark = String(index).padStart(4, "0")
    messages.push({ ...user, id: id(index * 3), time: { created: start + index * 100 }, text: `USER-ANCHOR-${mark} ` + "user transcript line\n".repeat(5) })
    messages.push({ ...assistant, id: id(index * 3 + 1), time: { created: start + index * 100 + 1, completed: start + index * 100 + 2 }, content: [{ type: "text", text: `AGENT-ANCHOR-${mark} ` + "agent transcript line\n".repeat(8) }] })
    messages.push({ ...idle, id: id(index * 3 + 2), time: { created: start + index * 100 + 3 } })
  }
  const imported = await api<any>(e2e, "/api/experimental/session/import", {
    info: { ...original.info, id: `ses_lifecycle_${rootID}`, title: input.title },
    messages,
    location: { directory: input.workspace ?? e2e.workspace },
  })
  const sessionID = imported.data.id
  if (input.compact) {
    await api(e2e, `/api/session/${sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
  }
  return { sessionID, messages }
}

async function search(tui: Awaited<ReturnType<typeof createTui>>, query: string, agent = false) {
  tui.send(["F8"])
  await tui.waitFor("Search current session", "session search did not open")
  tui.send(["C-u"])
  tui.type(query)
  if (agent) {
    if (!tui.pane().includes("user + agent")) tui.send(["C-t"])
    await tui.waitFor("user + agent", "agent messages did not turn on")
  }
}

async function jump(tui: Awaited<ReturnType<typeof createTui>>, target: string) {
  // Enter can be dropped while the machine is saturated by parallel suites; retry only until
  // the dialog observes the keypress.
  await tui.sendUntil(["Enter"], () => !tui.pane().includes("Search current session"), `the dialog stayed open for ${target}`, 60_000)
  await tui.waitUntil(() => tui.pane().includes(target), `${target} did not scroll into view`)
  expect(tui.pane()).not.toContain("Jump failed")
}

test("forked history stays searchable and jumpable with copied message ids", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await enableSessionSearch(e2e)
    const parent = await importTranscript(e2e, { turns: 20, title: "Session-Search-Fork-Parent" })
    const parentIDs = (await api<any>(e2e, `/api/experimental/session/${parent.sessionID}/export`)).data.messages.map((message: any) => message.id)
    const forked = await api<any>(e2e, `/api/session/${parent.sessionID}/fork`, {})
    const childID = forked.data.id
    const childIDs = (await api<any>(e2e, `/api/experimental/session/${childID}/export`)).data.messages.map((message: any) => message.id)
    expect(childIDs.filter((id: string) => parentIDs.includes(id))).toEqual([])
    expect(childIDs.every((id: string) => /_\d+$/.test(id))).toBe(true)

    const tui = await createTui(e2e, childID, "session-search-fork", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-Fork-Parent (fork #1)", "the fork TUI did not start")
      await search(tui, "USER-ANCHOR-0005")
      await tui.waitFor("1/1 matches", "the copied user message was not indexed")
      await jump(tui, "USER-ANCHOR-0005")
      await search(tui, "AGENT-ANCHOR-0015", true)
      await tui.waitFor("1/1 matches", "the copied agent message was not indexed")
      await jump(tui, "AGENT-ANCHOR-0015")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("revert across compaction keeps pre-boundary history jumpable and refuses reverted messages", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await enableSessionSearch(e2e)
    const session = await importTranscript(e2e, { turns: 120, title: "Session-Search-Revert", compact: true })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "AFTER_COMPACTION_NEEDLE", sequenceIndex: 0 }, response: { content: "AFTER_COMPACTION_ANSWER" } })
    await prompt(e2e, session.sessionID, "AFTER_COMPACTION_NEEDLE")
    const exported = (await api<any>(e2e, `/api/experimental/session/${session.sessionID}/export`)).data
    const boundary = exported.messages.find((message: any) => message.type === "user" && message.text === "AFTER_COMPACTION_NEEDLE").id
    await api(e2e, `/api/session/${session.sessionID}/revert/stage`, { messageID: boundary })

    const tui = await createTui(e2e, session.sessionID, "session-search-revert", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-Revert", "the TUI did not start")

      await search(tui, "USER-ANCHOR-0002")
      await tui.waitFor("1/1 matches", "the pre-compaction message was not indexed")
      expect(tui.pane()).not.toContain("reverted, unavailable")
      await jump(tui, "USER-ANCHOR-0002")

      await search(tui, "AFTER_COMPACTION_NEEDLE")
      await tui.waitFor("reverted, unavailable", "the reverted message was not marked unavailable")
      tui.send(["Enter"])
      await tui.waitFor("currently reverted", "selecting a reverted message did not explain why it cannot be shown")
      expect(tui.pane()).toContain("Search current session")

      await api(e2e, `/api/session/${session.sessionID}/revert/commit`, {})
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Search current session"), "the dialog did not close after commit")

      await search(tui, "AFTER_COMPACTION_NEEDLE")
      await tui.waitFor("0/0 matches", "the committed revert did not remove the message from search")
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Search current session"), "the dialog did not close before the next search")

      await search(tui, "USER-ANCHOR-0002")
      await tui.waitFor("1/1 matches", "history before the revert boundary was lost")
      await jump(tui, "USER-ANCHOR-0002")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("compaction during an active turn keeps old history searchable and the next turn searchable", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await enableSessionSearch(e2e)
    const session = await importTranscript(e2e, { turns: 80, title: "Session-Search-Active-Compaction" })
    // The latency only has to keep the turn in flight until the compact call below lands
    // (needle-seen proves the provider request started); the wait after compacting lasts
    // roughly 3x the latency, so 2s keeps the same active-turn window at a third of the cost.
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "ACTIVE_TURN_NEEDLE", sequenceIndex: 0 },
      response: { content: "ACTIVE_TURN_ANSWER" },
      latency: 2_000,
    })
    const promptID = `msg_${crypto.randomUUID().replaceAll("-", "")}`
    await api(e2e, `/api/session/${session.sessionID}/prompt`, { id: promptID, text: "ACTIVE_TURN_NEEDLE", delivery: "queue" })
    const deadline = Date.now() + 30_000
    while (!e2e.proxy.requests.some((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("ACTIVE_TURN_NEEDLE"))) {
      if (Date.now() >= deadline) throw new Error("the active turn never reached the provider")
      await Bun.sleep(25)
    }
    await api(e2e, `/api/session/${session.sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${session.sessionID}/wait`, {})

    const exported = (await api<any>(e2e, `/api/experimental/session/${session.sessionID}/export`)).data
    expect(exported.messages.some((message: any) => message.type === "assistant" && JSON.stringify(message.content).includes("ACTIVE_TURN_ANSWER"))).toBe(true)

    const tui = await createTui(e2e, session.sessionID, "session-search-active-compaction", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-Active-Compaction", "the TUI did not start")
      await search(tui, "USER-ANCHOR-0002")
      await tui.waitFor("1/1 matches", "pre-compaction history was not indexed")
      await jump(tui, "USER-ANCHOR-0002")
      await search(tui, "ACTIVE_TURN_ANSWER", true)
      await tui.waitFor("1/1 matches", "the answer that finished during compaction was not indexed")
      await jump(tui, "ACTIVE_TURN_ANSWER")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
