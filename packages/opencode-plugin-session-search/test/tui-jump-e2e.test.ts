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

/** Import a compacted transcript with deterministic markers and an optional second assistant text part. */
async function seedCompactedTranscript(e2e: E2E, turns: number, extraPartAt?: number) {
  const seeded = await createSession(e2e, "Session-Search-Jump-Seed")
  await prompt(e2e, seeded, "JUMP_SEED")
  const original = (await api<any>(e2e, `/api/experimental/session/${seeded}/export`)).data
  const user = original.messages.find((message: any) => message.type === "user")
  const assistant = original.messages.find((message: any) => message.type === "assistant")
  const idle = original.messages.find((message: any) => message.type === "idle")
  const rootID = crypto.randomUUID().replaceAll("-", "")
  const id = (index: number) => `msg_00000000${String(index).padStart(6, "0")}${rootID}`
  const messages: any[] = []
  const start = Date.now() - 1_000_000
  for (let index = 0; index < turns; index++) {
    const mark = String(index).padStart(4, "0")
    messages.push({ ...user, id: id(index * 3), time: { created: start + index * 100 }, text: `USER-ANCHOR-${mark} ` + "user transcript line\n".repeat(5) })
    messages.push({ ...assistant, id: id(index * 3 + 1), time: { created: start + index * 100 + 1, completed: start + index * 100 + 2 }, content: [
      { type: "text", text: `AGENT-ANCHOR-${mark} ` + "agent transcript line\n".repeat(8) },
      ...(index === extraPartAt ? [{ type: "text", text: `SECOND-PART-${mark}\n` + "second transcript line\n".repeat(6) }] : []),
    ] })
    messages.push({ ...idle, id: id(index * 3 + 2), time: { created: start + index * 100 + 3 } })
  }
  const imported = await api<any>(e2e, "/api/experimental/session/import", {
    info: { ...original.info, id: `ses_jump_${rootID}`, title: "Session-Search-Jump" },
    messages,
    location: { directory: e2e.workspace },
  })
  const sessionID = imported.data.id
  await api(e2e, `/api/session/${sessionID}/compact`, {})
  await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
  return sessionID
}

function lineOf(pane: string, text: string) {
  return pane.split("\n").findIndex((line) => line.includes(text))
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
  await tui.waitFor("1/1 matches", `${query} was not indexed`)
}

async function jump(tui: Awaited<ReturnType<typeof createTui>>, target: string) {
  tui.send(["Enter"])
  await tui.waitUntil(() => !tui.pane().includes("Search current session"), `the dialog stayed open for ${target}`)
  // The match's message or text part is aligned to the top of the transcript, not merely somewhere on screen.
  await tui.waitUntil(() => {
    const at = lineOf(tui.pane(), target)
    return at >= 0 && at < 12
  }, `${target} did not align to the top of the transcript`)
  expect(tui.pane()).not.toContain("Jump failed")
}

test.serial("jumps to compacted user and agent text and keeps the target at the top", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await enableSessionSearch(e2e)
    const sessionID = await seedCompactedTranscript(e2e, 200, 40)
    const tui = await createTui(e2e, sessionID, "session-search-jump", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-Jump", "the TUI did not start")
      await Bun.sleep(1_000)

      await search(tui, "USER-ANCHOR-0040")
      await jump(tui, "USER-ANCHOR-0040")

      await search(tui, "SECOND-PART-0040", true)
      await jump(tui, "SECOND-PART-0040")

      await search(tui, "AGENT-ANCHOR-0150", true)
      await jump(tui, "AGENT-ANCHOR-0150")

      await search(tui, "USER-ANCHOR-0010")
      await jump(tui, "USER-ANCHOR-0010")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("jumps inside a long transcript whose old pages were never loaded", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await enableSessionSearch(e2e)
    const sessionID = await seedCompactedTranscript(e2e, 1_200)
    const tui = await createTui(e2e, sessionID, "session-search-long-jump", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-Jump", "the TUI did not start")
      await Bun.sleep(1_000)
      await search(tui, "USER-ANCHOR-0040")
      await jump(tui, "USER-ANCHOR-0040")
      await search(tui, "AGENT-ANCHOR-1000", true)
      await jump(tui, "AGENT-ANCHOR-1000")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
