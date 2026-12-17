import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, fullCodeMode, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(180_000)

const RPC = "max10240.delayed-queue"
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")

// These scenarios use the same plugin options and unique fixture messages, so one server and
// mock provider can serve them with per-test sessions instead of paying startup for each test.
let shared: Awaited<ReturnType<typeof createOpenCodeE2E>>
let fullMode = false

beforeAll(async () => {
  shared = await createE2E()
  fullMode = await fullCodeMode(shared)
})

afterAll(async () => {
  await shared?.close()
})

function sharedLease() {
  return { ...shared, close: async () => {} }
}


async function createE2E(configure?: (config: Record<string, any>) => void) {
  return createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { recheckMs: 1_000 },
    ...(configure === undefined ? {} : { configure }),
  })
}

function locationQuery(e2e: Awaited<ReturnType<typeof createE2E>>) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function rpc<T>(e2e: Awaited<ReturnType<typeof createE2E>>, method: string, input: unknown): Promise<T> {
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${locationQuery(e2e)}`, { input })
  return response.output as T
}

type Status = {
  sessionID: string
  paused: boolean
  pauseReason?: string
  items: Array<{ id: string; text: string }>
  waitingFor: Array<{ kind: string; sessionID: string; label?: string }>
  observed: boolean
  delivering: boolean
}

async function busy(e2e: Awaited<ReturnType<typeof createE2E>>, sessionID: string) {
  const response = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${sessionID}`)
  const time = response.data.time
  return time?.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
}

async function exported(e2e: Awaited<ReturnType<typeof createE2E>>, sessionID: string) {
  return (await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${sessionID}/export`)).data.messages
}

async function userTexts(e2e: Awaited<ReturnType<typeof createE2E>>, sessionID: string) {
  return (await exported(e2e, sessionID))
    .filter((message) => message.type === "user")
    .flatMap((message) => {
      if (typeof message.text === "string") return [message.text]
      return Array.isArray(message.content)
        ? message.content.filter((part: Record<string, any>) => part.type === "text").map((part: any) => part.text as string)
        : []
    })
}

/** Reads the plugin's persisted queue for a session straight from the E2E database. */
function storedQueue(e2e: Awaited<ReturnType<typeof createE2E>>, sessionID: string) {
  const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout=5000")
    const suffix = `state:${sessionID}`
    const row = db
      .query("SELECT key, value FROM kv WHERE substr(key, -length(?)) = ? ORDER BY time_updated DESC LIMIT 1")
      .get(suffix, suffix) as { key: string; value: string } | null
    return row === null ? undefined : { key: row.key, value: JSON.parse(row.value) as Record<string, unknown> }
  } finally {
    db.close()
  }
}

/** Replaces the plugin's persisted queue for a session, as an older version might have left it. */
function storeQueue(e2e: Awaited<ReturnType<typeof createE2E>>, key: string, value: Record<string, unknown>) {
  const db = new Database(path.join(e2e.root, "opencode.db"))
  try {
    db.exec("PRAGMA busy_timeout=5000")
    const now = Date.now()
    db.query(
      "INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, time_updated = excluded.time_updated",
    ).run(key, JSON.stringify(value), now, now)
  } finally {
    db.close()
  }
}

/** Keeps a turn busy with a shell tool that waits for a marker file, then returns a release fn. */
async function hold(
  e2e: Awaited<ReturnType<typeof createE2E>>,
  sessionID: string,
  userMessage: string,
  content: string,
) {
  const marker = path.join(e2e.workspace, `${userMessage}-${crypto.randomUUID()}.marker`)
  const toolID = `call_hold_${userMessage}`
  e2e.proxy.mock.prependFixture({
    match: { userMessage, sequenceIndex: 0 },
    response: {
      toolCalls: [
        {
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({
            command: `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo HOLD_RELEASED`,
          }),
        },
      ],
    },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content } })
  await api(e2e, `/api/session/${sessionID}/prompt`, { text: userMessage })
  await waitFor(
    async () => e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes(userMessage)),
    `${userMessage} hold request did not start`,
    20_000,
  )
  return () => writeFile(marker, "ready")
}

test("delivers a queued message when the session is idle", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-E2E")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_BEGIN", sequenceIndex: 0 },
      response: { content: "BEGIN_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_DELIVERED", sequenceIndex: 0 },
      response: { content: "DELIVERED_OK" },
    })
    await prompt(e2e, sessionID, "E2E_DQ_BEGIN")
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).observed, "idle hook never ran")

    const status = await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_DELIVERED" })
    expect(status.items).toHaveLength(0)
    await prompt(e2e, sessionID, "E2E_DQ_AFTER")
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_DELIVERED"),
      "delayed message was not delivered",
    )
  } finally {
    await e2e.close()
  }
})

test("waits for background work before delivering", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Background")
    const bgMarker = path.join(e2e.workspace, `dq-bg-${crypto.randomUUID()}.marker`)
    const command = `i=0; while [ $i -lt 600 ]; do [ -f "${bgMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo DQ_BG_DONE`
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_BG", sequenceIndex: 0 },
      response: {
        toolCalls: [
          fullMode
            ? {
                id: "call_dq_bg",
                name: "execute",
                arguments: JSON.stringify({
                  code: `await tools.shell({ command: ${JSON.stringify(command)} }); return "DQ_BG_DONE"`,
                  background: true,
                }),
              }
            : {
                id: "call_dq_bg",
                name: "shell",
                arguments: JSON.stringify({ command, background: true }),
              },
        ],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { predicate: (request: unknown) => JSON.stringify(request).includes("call_dq_bg") }, response: { content: "BG_STARTED" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: /DQ_BG_DONE/ }, response: { content: "BG_NOTICE_OK" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "E2E_DQ_BG_DELIVERED" }, response: { content: "BG_DELIVERED_OK" } })

    await prompt(e2e, sessionID, "E2E_DQ_BG")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(e2e, `/api/experimental/job${locationQuery(e2e)}&sessionID=${sessionID}`)
      return jobs.data.some((job) => job.kind === (fullMode ? "codemode" : "shell") && job.status === "running")
    }, "background work was not registered", 15_000)

    await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_BG_DELIVERED" })
    // The shell is still held by its marker, so the queued message cannot have been delivered.
    expect((await userTexts(e2e, sessionID)).includes("E2E_DQ_BG_DELIVERED")).toBe(false)
    await writeFile(bgMarker, "ready")

    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_BG_DELIVERED"),
      "delayed message did not wait for the background shell",
      20_000,
    )
  } finally {
    await e2e.close()
  }
})

test("pauses on a user interrupt and resumes after the next prompt", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Interrupt")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_RESUME", sequenceIndex: 0 },
      response: { content: "RESUME_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_INTERRUPT_DELIVERED", sequenceIndex: 0 },
      response: { content: "INTERRUPT_DELIVERED_OK" },
    })

    // The shell tool keeps the turn busy so the interrupt lands while work is running.
    const release = await hold(e2e, sessionID, "E2E_DQ_INTERRUPT", "INTERRUPT_OK")
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_INTERRUPT_DELIVERED" })
    await api(e2e, `/api/session/${sessionID}/interrupt`, { resume: true })
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).paused, "queue did not pause")
    expect((await rpc<Status>(e2e, "status", { sessionID })).pauseReason).toBe("interrupted")
    // Writing the marker guarantees the held shell ends so the turn can settle before resume.
    await release()

    await prompt(e2e, sessionID, "E2E_DQ_RESUME")
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_INTERRUPT_DELIVERED"),
      "delayed message did not resume after the next prompt",
      20_000,
    )
  } finally {
    await e2e.close()
  }
})

test("pauses after an execution failure and resumes after the next prompt", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Failure")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_FAIL_ONLY", sequenceIndex: 0 },
      response: { error: { message: "E2E intentional failure", type: "invalid_request_error" }, status: 400 },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_RESUME_AFTER_FAIL", sequenceIndex: 0 },
      response: { content: "FAIL_RESUME_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_DELIVER_AFTER_FAIL", sequenceIndex: 0 },
      response: { content: "FAIL_DELIVERED_OK" },
    })

    const release = await hold(e2e, sessionID, "E2E_DQ_SLOW_TURN", "SLOW_OK")
    await waitFor(() => busy(e2e, sessionID), "slow turn did not start")
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_DELIVER_AFTER_FAIL" })
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).items.length === 1, "delayed message was not held")
    await api(e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_DQ_FAIL_ONLY" })
    await release()

    await waitFor(async () => {
      const status = await rpc<Status>(e2e, "status", { sessionID })
      return status.paused && status.pauseReason === "failed"
    }, "queue did not pause after failure", 20_000)

    await prompt(e2e, sessionID, "E2E_DQ_RESUME_AFTER_FAIL")
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_DELIVER_AFTER_FAIL"),
      "delayed message did not resume after failure",
      20_000,
    )
  } finally {
    await e2e.close()
  }
})

test("restores a queue paused after a server restart and resumes it", async () => {
  const e2e = await createE2E()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Restart")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_RESTART_BEGIN", sequenceIndex: 0 },
      response: { content: "RESTART_BEGIN_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_RESTART_DELIVERED", sequenceIndex: 0 },
      response: { content: "RESTART_DELIVERED_OK" },
    })
    await prompt(e2e, sessionID, "E2E_DQ_RESTART_BEGIN")
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).observed, "idle hook never ran")
    await rpc<Status>(e2e, "pause", { sessionID })
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_RESTART_DELIVERED" })
    expect((await rpc<Status>(e2e, "status", { sessionID })).items).toHaveLength(1)

    await e2e.restart()
    await waitFor(async () => {
      try {
        const status = await rpc<Status>(e2e, "status", { sessionID })
        return status.paused && status.pauseReason === "restart" && status.items.length === 1
      } catch {
        return false
      }
    }, "restored queue was not paused after restart", 20_000)

    await rpc<Status>(e2e, "resume", { sessionID })
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_RESTART_DELIVERED"),
      "restored message did not deliver after resume",
      20_000,
    )
  } finally {
    await e2e.close()
  }
})

test("a fresh session is not paused after a server restart and delivers a new message", async () => {
  const e2e = await createE2E()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Restart-Empty")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_EMPTY_BEGIN", sequenceIndex: 0 },
      response: { content: "EMPTY_BEGIN_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_EMPTY_DELIVERED", sequenceIndex: 0 },
      response: { content: "EMPTY_DELIVERED_OK" },
    })
    await prompt(e2e, sessionID, "E2E_DQ_EMPTY_BEGIN")
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).observed, "idle hook never ran")

    await e2e.restart()

    // No queued message existed before the restart, so this session must stay unpaused.
    await waitFor(async () => {
      try {
        const status = await rpc<Status>(e2e, "status", { sessionID })
        return !status.paused && status.items.length === 0
      } catch {
        return false
      }
    }, "fresh session was paused after restart", 20_000)

    await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_EMPTY_DELIVERED" })
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_EMPTY_DELIVERED"),
      "message queued after restart did not deliver",
      20_000,
    )
    expect((await rpc<Status>(e2e, "status", { sessionID })).paused).toBe(false)
  } finally {
    await e2e.close()
  }
})

test("an empty automatic pause left by an older version does not block a new message after restart", async () => {
  const e2e = await createE2E()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Stale-Pause")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_STALE_BEGIN", sequenceIndex: 0 },
      response: { content: "STALE_BEGIN_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_STALE_DELIVERED", sequenceIndex: 0 },
      response: { content: "STALE_DELIVERED_OK" },
    })
    await prompt(e2e, sessionID, "E2E_DQ_STALE_BEGIN")
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).observed, "idle hook never ran")
    await waitFor(async () => storedQueue(e2e, sessionID) !== undefined, "queue state was never persisted")
    const stored = storedQueue(e2e, sessionID)
    if (stored === undefined) throw new Error("queue state was never persisted")

    // Older versions could persist an automatic pause after its queue had already emptied.
    await e2e.restart(async () => {
      storeQueue(e2e, stored.key, { ...stored.value, paused: true, pauseReason: "interrupted", items: [] })
    })
    await waitFor(async () => {
      try {
        return !(await rpc<Status>(e2e, "status", { sessionID })).paused
      } catch {
        return false
      }
    }, "stale empty automatic pause survived the restart", 20_000)

    await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_STALE_DELIVERED" })
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_STALE_DELIVERED"),
      "message queued after the stale pause did not deliver",
      20_000,
    )
    expect((await rpc<Status>(e2e, "status", { sessionID })).paused).toBe(false)
  } finally {
    await e2e.close()
  }
})

test("expands a slash command before delivering a queued message", async () => {
  const e2e = await createE2E((config) => {
    config.commands = {
      "dq-answer": { template: "$ARGUMENTS\n\n---\n\nDQ_EXPAND_SUFFIX" },
    }
  })
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Command")
    const expanded = "DQ_EXPAND_QUESTION\n\n---\n\nDQ_EXPAND_SUFFIX"
    e2e.proxy.mock.prependFixture({ match: { userMessage: expanded }, response: { content: "DQ_EXPAND_OK" } })
    const release = await hold(e2e, sessionID, "DQ_EXPAND_HOLD", "DQ_EXPAND_HOLD_OK")
    await waitFor(() => busy(e2e, sessionID), "hold turn did not start")
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "/dq-answer DQ_EXPAND_QUESTION" })
    await waitFor(async () => (await rpc<Status>(e2e, "status", { sessionID })).items.length === 1, "command was not queued")
    await release()
    await waitFor(async () => (await userTexts(e2e, sessionID)).includes(expanded), "command was not expanded", 20_000)
    expect((await rpc<Status>(e2e, "status", { sessionID })).items).toEqual([])
  } finally {
    await e2e.close()
  }
})

test("waits for a real subagent before delivering", async () => {
  const e2e = await createE2E((config) => {
    config.agents["delayed-child"] = { model: "openai/gpt-5.6-luna", mode: "subagent" }
  })
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Subagent")
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_SUBAGENT_TURN", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_dq_subagent",
            name: "subagent",
            arguments: JSON.stringify({
              agent: "delayed-child",
              description: "Delayed queue child",
              prompt: "E2E_DQ_CHILD_WORK",
            }),
          },
        ],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { toolCallId: "call_dq_subagent" },
      response: { content: "SUBAGENT_STARTED" },
    })
    const childMarker = path.join(e2e.workspace, `dq-child-${crypto.randomUUID()}.marker`)
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_DQ_CHILD_WORK/ },
      response: {
        toolCalls: [
          {
            id: "call_dq_child_hold",
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do [ -f "${childMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CHILD_HOLD_RELEASED`,
            }),
          },
        ],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_dq_child_hold" }, response: { content: "CHILD_DONE" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: /CHILD_DONE/ }, response: { content: "SUBAGENT_NOTICE_OK" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_DQ_SUBAGENT_DELIVERED" },
      response: { content: "SUBAGENT_DELIVERED_OK" },
    })

    await prompt(e2e, sessionID, "E2E_DQ_SUBAGENT_TURN")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(e2e, `/api/experimental/job${locationQuery(e2e)}&sessionID=${sessionID}`)
      return jobs.data.some((job) => job.kind === "subagent" && job.status === "running")
    }, "subagent was not registered", 15_000)

    const status = await rpc<Status>(e2e, "enqueue", { sessionID, text: "E2E_DQ_SUBAGENT_DELIVERED" })
    expect(status.waitingFor.some((work) => work.kind === "subagent")).toBe(true)
    // The child's marker-gated shell is still running, so delivery cannot have happened.
    expect((await userTexts(e2e, sessionID)).includes("E2E_DQ_SUBAGENT_DELIVERED")).toBe(false)
    await writeFile(childMarker, "ready")
    await waitFor(
      async () => (await userTexts(e2e, sessionID)).includes("E2E_DQ_SUBAGENT_DELIVERED"),
      "delayed message did not wait for the subagent",
      25_000,
    )
  } finally {
    await e2e.close()
  }
})

test("deleting a session removes its persisted queue", async () => {
  const e2e = sharedLease()
  const sessionID = await createSession(e2e, "Delayed-Queue-Delete")
  await rpc(e2e, "pause", { sessionID })
  await rpc(e2e, "enqueue", { sessionID, text: "DELETE_QUEUE_MUST_NOT_SURVIVE" })
  expect(storedQueue(e2e, sessionID)).toBeDefined()

  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, {
    method: "DELETE",
    headers: headers(),
  })
  expect(response.ok).toBe(true)

  await waitFor(
    async () => storedQueue(e2e, sessionID) === undefined,
    "deleted session left its delayed queue in storage",
    20_000,
  )
})

/** Ordered transcript entries with their text, used to prove turn boundaries. */
async function timeline(e2e: Awaited<ReturnType<typeof createE2E>>, sessionID: string) {
  const messages = await exported(e2e, sessionID)
  return messages.map((message) => {
    const text =
      typeof message.text === "string"
        ? message.text
        : Array.isArray(message.content)
          ? message.content.filter((part: Record<string, any>) => part.type === "text").map((part: any) => part.text as string).join("")
          : ""
    return { type: String(message.type), text }
  })
}

test("a dock poll between admission and promotion does not admit two delayed messages in one turn", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Repro-Window")
    const markers = ["DQ_REPRO_ALPHA", "DQ_REPRO_BRAVO", "DQ_REPRO_CHARLIE", "DQ_REPRO_DELTA"]
    for (const marker of markers) {
      e2e.proxy.mock.prependFixture({ match: { userMessage: marker }, response: { content: `${marker}_OK` } })
    }
    const release = await hold(e2e, sessionID, "DQ_REPRO_HOLD", "DQ_REPRO_HOLD_OK")
    const queued = await rpc<Status>(e2e, "enqueue", { sessionID, text: markers[0]! })
    expect(queued.items.map((item) => item.text)).toEqual(markers.slice(0, 1))
    for (const marker of markers.slice(1)) await rpc<Status>(e2e, "enqueue", { sessionID, text: marker })
    expect((await rpc<Status>(e2e, "status", { sessionID })).items).toHaveLength(4)

    // The TUI dock calls syncJobs every second. Keep one poll in flight so it is already queued
    // behind the delivery when the idle hook admits the first message, which is exactly the
    // loaded-TUI window that admits a second message before its promotion lands.
    let polling = true
    const pollers = Array.from({ length: 1 }, () =>
      (async () => {
        while (polling) {
          await rpc<Status>(e2e, "syncJobs", { sessionID, jobs: [] }).catch(() => undefined)
        }
      })(),
    )
    // Let the polls overlap the release instead of starting after it.
    await Bun.sleep(100)
    await release()
    try {
      await waitFor(
        async () => {
          const texts = await userTexts(e2e, sessionID)
          return markers.every((marker) => texts.includes(marker))
        },
        "queued messages were not all delivered",
        90_000,
      )
    } finally {
      polling = false
      await Promise.all(pollers)
    }

    const rows = await timeline(e2e, sessionID)
    const delayed = rows
      .map((row, index) => ({ ...row, index }))
      .filter((row) => row.type === "user" && markers.includes(row.text))
    expect(delayed).toHaveLength(4)
    for (let index = 1; index < delayed.length; index++) {
      const from = delayed[index - 1]!.index
      const to = delayed[index]!.index
      const between = rows.slice(from + 1, to)
      // Two delayed messages promoted at one boundary are adjacent user rows with no assistant turn between them.
      expect(between.some((row) => row.type === "assistant")).toBe(true)
    }
  } finally {
    await e2e.close()
  }
})

test("reorders pending messages and keeps the order across a restart", async () => {
  const e2e = await createE2E()
  try {
    const sessionID = await createSession(e2e, "Delayed-Queue-Reorder")
    await waitFor(async () => {
      try {
        await rpc<Status>(e2e, "status", { sessionID })
        return true
      } catch {
        return false
      }
    }, "delayed queue RPC did not become available", 20_000)
    await rpc<Status>(e2e, "pause", { sessionID })
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "DQ_ORDER_ALPHA" })
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "DQ_ORDER_BRAVO" })
    await rpc<Status>(e2e, "enqueue", { sessionID, text: "DQ_ORDER_CHARLIE" })
    let state = await rpc<Status>(e2e, "status", { sessionID })
    expect(state.items.map((item) => item.text)).toEqual(["DQ_ORDER_ALPHA", "DQ_ORDER_BRAVO", "DQ_ORDER_CHARLIE"])
    const bravo = state.items[1]!.id

    // Moving the middle message twice reaches the top; the third move is a boundary no-op.
    state = await rpc<Status>(e2e, "move", { sessionID, id: bravo, direction: "up" })
    expect(state.items.map((item) => item.text)).toEqual(["DQ_ORDER_BRAVO", "DQ_ORDER_ALPHA", "DQ_ORDER_CHARLIE"])
    await rpc<Status>(e2e, "move", { sessionID, id: bravo, direction: "up" })
    const atTop = await rpc<Status>(e2e, "move", { sessionID, id: bravo, direction: "up" })
    expect(atTop.items.map((item) => item.text)).toEqual(["DQ_ORDER_BRAVO", "DQ_ORDER_ALPHA", "DQ_ORDER_CHARLIE"])

    // An unknown id is ignored instead of throwing or reordering something else.
    const unknown = await rpc<Status>(e2e, "move", { sessionID, id: "msg_missing", direction: "down" })
    expect(unknown.items.map((item) => item.text)).toEqual(["DQ_ORDER_BRAVO", "DQ_ORDER_ALPHA", "DQ_ORDER_CHARLIE"])

    const stored = storedQueue(e2e, sessionID)
    expect((stored?.value.items as Array<{ text: string }>).map((item) => item.text)).toEqual([
      "DQ_ORDER_BRAVO",
      "DQ_ORDER_ALPHA",
      "DQ_ORDER_CHARLIE",
    ])

    await e2e.restart()
    await waitFor(async () => {
      try {
        const after = await rpc<Status>(e2e, "status", { sessionID })
        return after.items.map((item) => item.text).join(",") === "DQ_ORDER_BRAVO,DQ_ORDER_ALPHA,DQ_ORDER_CHARLIE"
      } catch {
        return false
      }
    }, "reordered queue was not restored after restart", 20_000)
  } finally {
    await e2e.close()
  }
})
