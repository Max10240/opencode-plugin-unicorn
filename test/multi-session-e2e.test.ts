/**
 * Template for cross-session/cross-folder E2E coverage. Keep this suite small: it is slower than
 * unit tests and exists to catch cross-talk that mocks cannot. One server is shared per file, while
 * createOpenCodeE2E still gives the file its own temp root/HOME/XDG/DB. Sessions inside one case
 * deliberately share that server and plugin storage so contamination makes the case fail.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { api, headers, prompt, waitFor } from "../packages/opencode-plugin-show-img/test/e2e-utils.js"
import { MESSAGE_SUFFIX } from "../packages/opencode-plugin-send-message-across-sessions/src/setup.js"
import { createTui, type Tui } from "./tui-support.js"

setDefaultTimeout(180_000)

const RPC = "max10240.delayed-queue"
const FEATURES = {
  recommendedOpencodeConfig: false,
  sendMessageAcrossSessions: true,
  delayedQueue: true,
  imageGen: false,
  notepad: false,
  showImg: false,
  promptSearch: false,
  sessionSearch: false,
  sensitiveEncrypt: false,
  sensitiveProtection: false,
  nonBlocking: false,
  infiniteLoop: false,
}

let e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>
let folderA: string
let folderB: string

beforeAll(async () => {
  e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginOptions: { features: FEATURES } })
  folderA = e2e.workspace
  folderB = path.join(e2e.root, "workspace-b")
  await mkdir(folderB, { recursive: true })
  await Promise.all([activatePlugin(folderA), activatePlugin(folderB)])
})

afterAll(async () => {
  await e2e?.close()
})

async function activatePlugin(directory: string) {
  const query = `?location[directory]=${encodeURIComponent(directory)}`
  await createSession(directory, `Multi-Session-Activation-${path.basename(directory)}`)
  await waitFor(async () => {
    const response = await api<{ data: Array<{ id: string; state: { status: string } }> }>(e2e, `/api/plugin${query}`)
    return response.data.some((plugin) => plugin.id === "max10240.unicorn" && plugin.state.status === "active")
  }, `unicorn plugin did not activate for ${directory}`, 30_000)
}

async function createSession(directory: string, title: string) {
  const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
    title,
    agent: "compaction-e2e",
    model: { providerID: "openai", id: "gpt-5.6-luna" },
    location: { directory },
  })
  return created.data.id
}

async function rpc<T>(directory: string, method: string, input: unknown): Promise<T> {
  const query = `?location[directory]=${encodeURIComponent(directory)}`
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${query}`, { input })
  return response.output as T
}

async function moveSession(sessionID: string, directory: string) {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}/move`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ directory }),
  })
  if (!response.ok) throw new Error(`session move failed: ${response.status} ${await response.text()}`)
}

type Status = { items: Array<{ text: string }>; paused: boolean; pauseReason?: string }
type UserTextResult = { data: { messages: Array<Record<string, any>> } }

async function userTexts(sessionID: string): Promise<string[]> {
  const exported = await api<UserTextResult>(e2e, `/api/experimental/session/${sessionID}/export`)
  return exported.data.messages
    .filter((message) => message.type === "user")
    .map((message) => (typeof message.text === "string" ? message.text : ""))
}

async function readyTui(tui: Tui, title: string) {
  await tui.waitFor(title, "TUI did not start")
  await Bun.sleep(600)
  if (tui.pane().includes("Connect an integration")) {
    tui.send(["Escape"])
    await tui.waitUntil(() => !tui.pane().includes("Connect an integration"), "integration dialog did not close", 5_000)
  }
  await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "session agent and model did not settle", 30_000)
}

/** Keeps a turn busy with a shell tool that waits for a marker file, then returns a release fn. */
async function hold(sessionID: string, directory: string, marker: string) {
  const markerPath = path.join(directory, `${marker}.marker`)
  const toolID = `call_hold_${marker}`
  e2e.proxy.mock.prependFixture({
    match: { userMessage: marker, sequenceIndex: 0 },
    response: {
      toolCalls: [
        {
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({
            command: `i=0; while [ $i -lt 600 ]; do [ -f "${markerPath}" ] && break; sleep 0.05; i=$((i+1)); done; echo ${marker}_RELEASED`,
          }),
        },
      ],
    },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: `${marker}_OK` } })
  await api(e2e, `/api/session/${sessionID}/prompt`, { id: `msg_hold_${crypto.randomUUID()}`, text: marker, delivery: "queue" })
  await waitFor(
    async () => e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes(marker)),
    `${marker} hold request did not start`,
    20_000,
  )
  return () => writeFile(markerPath, "ready")
}


test("sessions in different folders consume only their own delayed messages", async () => {
  const sessionA = await createSession(folderA, "Multi-Session-A")
  const sessionB = await createSession(folderB, "Multi-Session-B")
  const bystander = await createSession(folderA, "Multi-Session-Bystander-A")
  const tuiA = await createTui(e2e, sessionA, "multi-session-a", { width: 160, height: 48, directory: folderA })
  const tuiB = await createTui(e2e, sessionB, "multi-session-b", { width: 160, height: 48, directory: folderB })
  const tuiBystander = await createTui(e2e, bystander, "multi-session-bystander-a", { width: 160, height: 48, directory: folderA })
  try {
    await Promise.all([
      readyTui(tuiA, "Multi-Session-A"),
      readyTui(tuiB, "Multi-Session-B"),
      readyTui(tuiBystander, "Multi-Session-Bystander-A"),
    ])

    const releaseA = await hold(sessionA, folderA, "MULTI_HOLD_A")
    const releaseB = await hold(sessionB, folderB, "MULTI_HOLD_B")
    e2e.proxy.mock.prependFixture({ match: { userMessage: "MULTI_A_ONLY" }, response: { content: "MULTI_A_DELIVERED" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "MULTI_B_ONLY" }, response: { content: "MULTI_B_DELIVERED" } })

    await Promise.all([
      rpc<Status>(folderA, "enqueue", { sessionID: sessionA, text: "MULTI_A_ONLY" }),
      rpc<Status>(folderB, "enqueue", { sessionID: sessionB, text: "MULTI_B_ONLY" }),
    ])

    await Promise.all([tuiA.waitFor("1 delayed", "folder A pending bar did not appear"), tuiB.waitFor("1 delayed", "folder B pending bar did not appear")])
    await Promise.all([releaseA(), releaseB()])
    expect(tuiA.pane()).toContain("MULTI_A_ONLY")
    expect(tuiB.pane()).toContain("MULTI_B_ONLY")
    expect(tuiA.pane()).not.toContain("MULTI_B_ONLY")
    expect(tuiB.pane()).not.toContain("MULTI_A_ONLY")
    // An idle session in the same folder must not inherit either queue.
    expect(tuiBystander.pane()).not.toContain("delayed")
    expect(tuiBystander.pane()).not.toContain("MULTI_A_ONLY")
    expect(tuiBystander.pane()).not.toContain("MULTI_B_ONLY")

    await Promise.all([
      waitFor(async () => (await userTexts(sessionA)).filter((text) => text === "MULTI_A_ONLY").length === 1, "folder A message was not delivered exactly once", 30_000),
      waitFor(async () => (await userTexts(sessionB)).filter((text) => text === "MULTI_B_ONLY").length === 1, "folder B message was not delivered exactly once", 30_000),
    ])
    const textsA = await userTexts(sessionA)
    const textsB = await userTexts(sessionB)
    expect(textsA.filter((text) => text === "MULTI_A_ONLY")).toHaveLength(1)
    expect(textsB.filter((text) => text === "MULTI_B_ONLY")).toHaveLength(1)
    expect(textsA).not.toContain("MULTI_B_ONLY")
    expect(textsB).not.toContain("MULTI_A_ONLY")
    // A duplicated delivery would also show up as a second model response for the same marker.
    expect(textsA.filter((text) => text === "MULTI_HOLD_A")).toHaveLength(1)
    expect(textsB.filter((text) => text === "MULTI_HOLD_B")).toHaveLength(1)
    expect(await userTexts(bystander)).toEqual([])
    expect((await rpc<Status>(folderA, "status", { sessionID: sessionA })).items).toEqual([])
    expect((await rpc<Status>(folderB, "status", { sessionID: sessionB })).items).toEqual([])
    await Promise.all([
      tuiA.waitUntil(() => !tuiA.pane().includes("1 delayed"), "folder A pending bar did not clear", 10_000),
      tuiB.waitUntil(() => !tuiB.pane().includes("1 delayed"), "folder B pending bar did not clear", 10_000),
    ])
  } finally {
    await tuiA.close()
    await tuiB.close()
    await tuiBystander.close()
  }
})

test("a moved session keeps its queue and delivers it from the new folder", async () => {
  const sessionID = await createSession(folderA, "Multi-Move-A")
  e2e.proxy.mock.prependFixture({
    match: { userMessage: "MULTI_MOVE_DELIVER" },
    response: { content: "MULTI_MOVE_OK" },
  })
  await rpc<Status>(folderA, "pause", { sessionID })
  await rpc<Status>(folderA, "enqueue", { sessionID, text: "MULTI_MOVE_DELIVER" })
  expect((await rpc<Status>(folderA, "status", { sessionID })).items).toHaveLength(1)

  await moveSession(sessionID, folderB)

  await waitFor(async () => {
    try {
      const status = await rpc<Status>(folderB, "status", { sessionID })
      return status.paused && status.items.some((item) => item.text === "MULTI_MOVE_DELIVER")
    } catch {
      return false
    }
  }, "the moved session's queue was not hydrated in the destination folder", 30_000)

  await rpc<Status>(folderB, "resume", { sessionID })
  await waitFor(
    async () => (await userTexts(sessionID)).filter((text) => text === "MULTI_MOVE_DELIVER").length === 1,
    "the moved session did not deliver its queue exactly once",
    30_000,
  )
  expect((await rpc<Status>(folderB, "status", { sessionID })).items).toEqual([])
})

test("after a server restart only the session with waiting messages is paused", async () => {
  const sessionA = await createSession(folderA, "Multi-Restart-A")
  const sessionB = await createSession(folderB, "Multi-Restart-B")
  const releaseA = await hold(sessionA, folderA, "MULTI_RESTART_HOLD_A")
  e2e.proxy.mock.prependFixture({
    match: { userMessage: "MULTI_RESTART_A_ONLY" },
    response: { content: "MULTI_RESTART_A_OK" },
  })
  e2e.proxy.mock.prependFixture({
    match: { userMessage: "MULTI_RESTART_B_ONLY" },
    response: { content: "MULTI_RESTART_B_OK" },
  })

  await rpc<Status>(folderA, "enqueue", { sessionID: sessionA, text: "MULTI_RESTART_A_ONLY" })
  await rpc<Status>(folderA, "pause", { sessionID: sessionA })

  await e2e.restart()

  await waitFor(async () => {
    try {
      const statusA = await rpc<Status>(folderA, "status", { sessionID: sessionA })
      const statusB = await rpc<Status>(folderB, "status", { sessionID: sessionB })
      return (
        statusA.paused &&
        statusA.pauseReason === "restart" &&
        statusA.items.length === 1 &&
        !statusB.paused &&
        statusB.items.length === 0
      )
    } catch {
      return false
    }
  }, "restart pause was not scoped to the session with waiting messages", 30_000)

  await rpc<Status>(folderB, "enqueue", { sessionID: sessionB, text: "MULTI_RESTART_B_ONLY" })
  await waitFor(
    async () => (await userTexts(sessionB)).filter((text) => text === "MULTI_RESTART_B_ONLY").length === 1,
    "fresh session did not deliver its message after restart",
    30_000,
  )
  expect((await rpc<Status>(folderB, "status", { sessionID: sessionB })).paused).toBe(false)
  await releaseA()
})

test("a cross-folder message reaches only its target and keeps the review suffix", async () => {
  const sender = await createSession(folderA, "Multi-Session-Sender")
  const bystander = await createSession(folderA, "Multi-Session-Bystander")
  const target = await createSession(folderB, "Multi-Session-Target")
  const tui = await createTui(e2e, target, "multi-session-target", { width: 160, height: 48, directory: folderB })
  try {
    await readyTui(tui, "Multi-Session-Target")
    const releaseTarget = await hold(target, folderB, "MULTI_TARGET_BUSY")

    e2e.proxy.mock.prependFixture({
      match: { userMessage: "MULTI_SEND_PROMPT", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_multi_send",
            name: "send_message_across_sessions",
            arguments: JSON.stringify({
              target_session_id: target,
              message: "MULTI_CROSS_CONTENT",
              need_reply: false,
              delivery: "queue",
            }),
          },
        ],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_multi_send" }, response: { content: "MULTI_SEND_OK" } })
    await prompt(e2e, sender, "MULTI_SEND_PROMPT")
    await releaseTarget()

    const expected = `Message from <${sender}>${MESSAGE_SUFFIX}: MULTI_CROSS_CONTENT`
    await waitFor(async () => (await userTexts(target)).filter((text) => text === expected).length === 1, "target did not receive exactly one cross-folder message", 30_000)
    const senderExport = await api<UserTextResult>(e2e, `/api/experimental/session/${sender}/export`)
    const call = senderExport.data.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((part: Record<string, any>) => part.type === "tool" && part.name === "send_message_across_sessions")
    expect(call?.state?.status).toBe("completed")
    expect((await userTexts(target)).filter((text) => text === expected)).toHaveLength(1)
    expect(await userTexts(bystander)).not.toContain(expected)
    expect(await userTexts(sender)).not.toContain(expected)
    expect(await userTexts(bystander)).not.toContain("MULTI_CROSS_CONTENT")
  } finally {
    await tui.close()
  }
})
