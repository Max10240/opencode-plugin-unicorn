import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { DEFAULT_MESSAGE } from "../src/options.js"

setDefaultTimeout(180_000)

const RPC = "max10240.infinite-loop"
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const UNICORN_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

function locationQuery(e2e: E2E) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function rpcCall<T>(e2e: E2E, method: string, input: unknown): Promise<T> {
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${locationQuery(e2e)}`, { input })
  return response.output as T
}

type Status = {
  active: boolean
  startedAt?: number
  deadline?: number
  sentCount?: number
  lastSentAt?: number
  cooldownMs?: number
  cooldownUntil?: number
  nextNudgeAt?: number
  phase?: string
  nudging?: boolean
  outcome?: { reason: string; at: number }
}

async function ackCount(e2e: E2E, sessionID: string): Promise<number> {
  const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${sessionID}/export`)
  return exported.data.messages
    .flatMap((message) => message.content ?? [])
    .filter((part) => part.type === "text" && part.text === "NUDGE_ACK")
    .length
}

async function waitForExportText(e2e: E2E, sessionID: string, text: string) {
  await waitFor(async () => {
    const exported = await api<{ data: unknown }>(e2e, `/api/experimental/session/${sessionID}/export`)
    return JSON.stringify(exported.data).includes(text)
  }, `the exported session never contained ${text}`)
}

/** Reads the plugin's persisted task for a session straight from the E2E database. */
function storedTask(e2e: E2E, sessionID: string) {
  const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout=5000")
    const suffix = `task:${sessionID}`
    const row = db
      .query("SELECT key, value FROM kv WHERE substr(key, -length(?)) = ? ORDER BY time_updated DESC LIMIT 1")
      .get(suffix, suffix) as { key: string; value: string } | null
    return row === null ? undefined : { key: row.key, value: JSON.parse(row.value) as Record<string, any> }
  } finally {
    db.close()
  }
}

/** Replaces the plugin's persisted task in the E2E database, as older state might have left it. */
function storeTask(e2e: E2E, key: string, value: Record<string, unknown>) {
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

async function waitForSessionIdle(e2e: E2E, sessionID: string) {
  await waitFor(async () => {
    const info = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${sessionID}`)
    return (info.data.time?.idle ?? 0) >= (info.data.time?.busy ?? 0)
  }, `the session ${sessionID} never went idle`)
}

const LOOP_OPTIONS = { delayMs: 300, recheckMs: 500, cooldownMs: 1_000, minDurationMs: 1_000, maxDurationMs: 60_000 }

async function runLoopScenario(mode: "standalone" | "unicorn") {
  const e2e = await createOpenCodeE2E(
    mode === "standalone"
      ? {
          plugin: "unicorn",
          pluginPackage: PACKAGE_ROOT,
          pluginOptions: { ...LOOP_OPTIONS },
        }
      : {
          plugin: "unicorn",
          pluginPackage: UNICORN_ROOT,
          pluginOptions: {
            features: {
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
              opencodeGoUsage: false,
              infiniteLoop: true,
            },
            infiniteLoop: { ...LOOP_OPTIONS },
          },
        },
  )
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_INFINITELOOP_BEGIN", sequenceIndex: 0 },
      response: { content: "E2E_BEGIN_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })

    const sessionID = await createSession(e2e, `Infinite-Loop-E2E-${mode}`)
    await prompt(e2e, sessionID, "E2E_INFINITELOOP_BEGIN")

    // Wait for the begin turn to be recorded before asserting it did not start a loop.
    await waitForExportText(e2e, sessionID, "E2E_BEGIN_OK")
    expect((await rpcCall<Status>(e2e, "status", { sessionID })).active).toBe(false)
    expect(await ackCount(e2e, sessionID)).toBe(0)

    const started = await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 20_000 })
    expect(started.active).toBe(true)
    expect(started.deadline).toBeDefined()
    expect(started.cooldownMs).toBe(1_000)

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 1,
      "the first nudge never arrived",
      20_000,
    )
    await waitFor(async () => (await ackCount(e2e, sessionID)) >= 1, "the first nudge turn never completed", 15_000)

    await waitFor(async () => {
      const status = await rpcCall<Status>(e2e, "status", { sessionID })
      return (status.sentCount ?? 0) >= 2
    }, "the loop did not repeat", 30_000)

    await waitFor(
      async () => (await rpcCall<Status>(e2e, "status", { sessionID })).nudging === true,
      "the quiet window never armed",
      15_000,
    )
    const stopped = await rpcCall<Status>(e2e, "stop", { sessionID })
    expect(stopped.active).toBe(false)
    expect(stopped.outcome?.reason).toBe("stopped")
    expect(stopped.sentCount ?? 0).toBeGreaterThanOrEqual(2)
    const acksAtStop = await ackCount(e2e, sessionID)

    // The stop cancels pending timers; wait for any in-flight nudge turn to settle
    // (session idle) before confirming no further nudges were delivered.
    await waitForSessionIdle(e2e, sessionID)
    expect(await ackCount(e2e, sessionID)).toBe(acksAtStop)
    expect((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount).toBe(stopped.sentCount)
  } finally {
    await e2e.close()
  }
}

for (const mode of ["standalone", "unicorn"] as const) {
  test(`infinite loop nudges an idle session and stops on request (${mode})`, async () => {
    await runLoopScenario(mode)
  })
}

test("cooldown waits from the last nudge and keeps the exact remaining time", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, cooldownMs: 2_000 },
  })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_COOLDOWN_BEGIN", sequenceIndex: 0 },
      response: { content: "E2E_BEGIN_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })
    const sessionID = await createSession(e2e, "Infinite-Loop-E2E-Cooldown")
    await prompt(e2e, sessionID, "E2E_COOLDOWN_BEGIN")
    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 30_000 })

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 1,
      "the first nudge never arrived",
      20_000,
    )
    const first = await rpcCall<Status>(e2e, "status", { sessionID })
    expect(first.lastSentAt).toBeDefined()

    // Wait for the cooldown fire time to be armed; the second nudge cannot happen
    // before it, so the sent-count check still proves the cooldown was respected.
    await waitFor(async () => (await rpcCall<Status>(e2e, "status", { sessionID })).nextNudgeAt !== undefined, "the cooldown fire time was never armed")
    expect((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount).toBe(1)

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 2,
      "the second nudge never arrived",
      20_000,
    )
    const second = await rpcCall<Status>(e2e, "status", { sessionID })
    expect(second.lastSentAt! - first.lastSentAt!).toBeGreaterThanOrEqual(1_900)
    expect(second.lastSentAt! - first.lastSentAt!).toBeLessThanOrEqual(4_000)
  } finally {
    await e2e.close()
  }
})

test("a running background shell holds the nudge until it exits", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, cooldownMs: 0 },
  })
  try {
    const toolID = `call_${crypto.randomUUID()}`
    // prependFixture unshifts: the last registered fixture is matched first. Register the
    // broad fallback first and the one-shot overrides last.
    e2e.proxy.mock.prependFixture({ match: { userMessage: DEFAULT_MESSAGE }, response: { content: "NUDGE_ACK" } })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: "BACKGROUND_STARTED" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE, sequenceIndex: 0 },
      response: {
        toolCalls: [{
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({ command: "sleep 3", background: true }),
        }],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_SHELL_BEGIN", sequenceIndex: 0 },
      response: { content: "E2E_BEGIN_OK" },
    })

    const sessionID = await createSession(e2e, "Infinite-Loop-E2E-Shell")
    await prompt(e2e, sessionID, "E2E_SHELL_BEGIN")
    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 30_000 })

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 1,
      "the first nudge never arrived",
      20_000,
    )
    // The first nudge starts a background shell; wait for that tool call to reach
    // the model, then confirm the loop holds at one nudge until the shell exits.
    await waitFor(
      async () => e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes("sleep 3")),
      "the background shell tool call never reached the model",
    )
    expect((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount).toBe(1)

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 2,
      "the loop did not resume after the background shell exited",
      40_000,
    )
  } finally {
    await e2e.close()
  }
})

test("a busy child session holds the nudge until it is idle", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, cooldownMs: 0 },
  })
  try {
    const toolID = `call_${crypto.randomUUID()}`
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CHILD_PARENT", sequenceIndex: 0 },
      response: { content: "PARENT_OK" },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: "CHILD_DONE" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CHILD_BUSY", sequenceIndex: 0 },
      response: {
        toolCalls: [{
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({ command: "sleep 8" }),
        }],
      },
    })

    const parent = await createSession(e2e, "Infinite-Loop-E2E-Parent")
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Infinite-Loop-E2E-Child",
      parentID: parent,
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const child = created.data.id
    // Start the child without waiting for it to finish: the helper `prompt` waits for idle.
    await api(e2e, `/api/session/${child}/prompt`, { text: "E2E_CHILD_BUSY", delivery: "queue" })
    await waitFor(async () => {
      const info = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${child}`)
      return (info.data.time?.busy ?? 0) > (info.data.time?.idle ?? 0)
    }, "the child session did not start", 10_000)
    await prompt(e2e, parent, "E2E_CHILD_PARENT")

    await rpcCall<Status>(e2e, "start", { sessionID: parent, durationMs: 30_000 })
    // A busy child moves the parent loop into its recheck ("waiting") phase; once
    // observed there, confirm the parent has not been nudged while the child runs.
    await waitFor(async () => (await rpcCall<Status>(e2e, "status", { sessionID: parent })).phase === "waiting", "the parent loop never reached the busy-wait phase")
    expect((await rpcCall<Status>(e2e, "status", { sessionID: parent })).sentCount ?? 0).toBe(0)

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID: parent })).sentCount ?? 0) >= 1,
      "the parent was not nudged after the child went idle",
      40_000,
    )
  } finally {
    await e2e.close()
  }
})

test("a failed nudge turn recovers and keeps the loop going", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, cooldownMs: 0 },
  })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE, sequenceIndex: 0 },
      response: { error: { message: "E2E_INFINITELOOP_FAILURE" }, status: 500 },
    })
    const sessionID = await createSession(e2e, "Infinite-Loop-E2E-Failure")
    await prompt(e2e, sessionID, "E2E_FAILURE_BEGIN")

    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 60_000 })
    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 2,
      "the loop did not recover after a failed nudge turn",
      60_000,
    )
  } finally {
    await e2e.close()
  }
})

test("a manual user interruption pauses until the next normal turn", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, cooldownMs: 0 },
  })
  try {
    const marker = `${e2e.workspace}/infinite-loop-release.marker`
    const toolID = `call_${crypto.randomUUID()}`
    e2e.proxy.mock.prependFixture({ match: { userMessage: DEFAULT_MESSAGE }, response: { content: "NUDGE_ACK" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "E2E_RESUME" }, response: { content: "RESUMED" } })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: "WAITED" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE, sequenceIndex: 0 },
      response: {
        toolCalls: [{
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({ command: `for i in $(seq 1 300); do [ -f ${JSON.stringify(marker)} ] && break; sleep 0.1; done` }),
        }],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_INTERRUPT_BEGIN", sequenceIndex: 0 },
      response: { content: "E2E_BEGIN_OK" },
    })

    const sessionID = await createSession(e2e, "Infinite-Loop-E2E-Interrupt")
    await prompt(e2e, sessionID, "E2E_INTERRUPT_BEGIN")
    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 60_000 })

    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 1,
      "the first nudge never arrived",
      20_000,
    )
    await api(e2e, `/api/session/${sessionID}/interrupt`, {})
    await waitFor(async () => (await rpcCall<Status>(e2e, "status", { sessionID })).phase === "paused", "the loop did not pause after the manual interrupt")
    const paused = await rpcCall<Status>(e2e, "status", { sessionID })
    expect(paused.sentCount).toBe(1)
    expect(paused.active).toBe(true)
    expect(paused.phase).toBe("paused")

    await prompt(e2e, sessionID, "E2E_RESUME")
    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 2,
      "the loop did not resume after the next normal turn",
      30_000,
    )
    await Bun.write(marker, "release")
  } finally {
    await e2e.close()
  }
})

test("infinite loop expires at the configured deadline", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, delayMs: 200, cooldownMs: 0 },
  })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })
    const sessionID = await createSession(e2e, "Infinite-Loop-E2E-Expiry")
    await prompt(e2e, sessionID, "E2E_EXPIRY_BEGIN")

    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 1_500 })
    await waitFor(
      async () => (await rpcCall<Status>(e2e, "status", { sessionID })).outcome?.reason === "expired",
      "the task never expired",
      30_000,
    )
    const sentCount = (await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0
    expect(sentCount).toBeGreaterThanOrEqual(1)

    // Expiry removes the task; wait for the last nudge turn to settle before
    // confirming no further nudges were delivered.
    await waitForSessionIdle(e2e, sessionID)
    expect((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount).toBe(sentCount)
  } finally {
    await e2e.close()
  }
})

test("deleting a session stops its active loop", async () => {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { ...LOOP_OPTIONS, delayMs: 200, cooldownMs: 0 },
  })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })
    const sessionID = await createSession(e2e, "Infinite-Loop-E2E-Delete")
    await prompt(e2e, sessionID, "E2E_DELETE_BEGIN")
    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 60_000 })
    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 1,
      "the loop never nudged before deletion",
      20_000,
    )

    const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, {
      method: "DELETE",
      headers: headers(),
    })
    expect(response.ok).toBe(true)

    await waitFor(
      async () => (await rpcCall<Status>(e2e, "status", { sessionID })).active === false,
      "the loop kept running after its session was deleted",
      10_000,
    )
    expect((await rpcCall<Status>(e2e, "status", { sessionID })).outcome).toBeUndefined()
  } finally {
    await e2e.close()
  }
})

async function runRestartScenario(mode: "standalone" | "unicorn") {
  const e2e = await createOpenCodeE2E(
    mode === "standalone"
      ? {
          plugin: "unicorn",
          pluginPackage: PACKAGE_ROOT,
          pluginOptions: { ...LOOP_OPTIONS },
        }
      : {
          plugin: "unicorn",
          pluginPackage: UNICORN_ROOT,
          pluginOptions: {
            features: {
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
              opencodeGoUsage: false,
              infiniteLoop: true,
            },
            infiniteLoop: { ...LOOP_OPTIONS },
          },
        },
  )
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_RESTART_BEGIN", sequenceIndex: 0 },
      response: { content: "E2E_RESTART_OK" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: DEFAULT_MESSAGE },
      response: { content: "NUDGE_ACK" },
    })

    const sessionID = await createSession(e2e, `Infinite-Loop-E2E-Restart-${mode}`)
    await prompt(e2e, sessionID, "E2E_RESTART_BEGIN")
    const siblingID = await createSession(e2e, `Infinite-Loop-E2E-Restart-Sibling-${mode}`)
    await prompt(e2e, siblingID, "E2E_RESTART_BEGIN")

    const started = await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 60_000 })
    expect(started.active).toBe(true)
    await waitFor(
      async () => ((await rpcCall<Status>(e2e, "status", { sessionID })).sentCount ?? 0) >= 1,
      "the first nudge never arrived",
      20_000,
    )
    await waitFor(async () => (await ackCount(e2e, sessionID)) >= 1, "the first nudge turn never completed", 15_000)
    // Restart only proves something if the snapshot reached durable storage first.
    await waitFor(
      async () => (storedTask(e2e, sessionID)?.value.sentCount ?? 0) >= 1,
      "the task was never persisted",
      15_000,
    )
    const before = await rpcCall<Status>(e2e, "status", { sessionID })
    const acksBefore = await ackCount(e2e, sessionID)

    await e2e.restart()

    await waitFor(
      async () => {
        const status = await rpcCall<Status>(e2e, "status", { sessionID })
        return (
          status.active &&
          status.startedAt === before.startedAt &&
          status.deadline === before.deadline &&
          (status.sentCount ?? 0) >= (before.sentCount ?? 0)
        )
      },
      "the loop was not restored after the restart",
      20_000,
    )
    // A sibling session that never started a loop stays untouched by the restore.
    expect((await rpcCall<Status>(e2e, "status", { sessionID: siblingID })).active).toBe(false)
    expect(storedTask(e2e, siblingID)).toBeUndefined()

    await waitFor(
      async () => (await ackCount(e2e, sessionID)) > acksBefore,
      "the restored loop never nudged again",
      30_000,
    )

    const stopped = await rpcCall<Status>(e2e, "stop", { sessionID })
    expect(stopped.outcome?.reason).toBe("stopped")
    await waitFor(
      async () => storedTask(e2e, sessionID) === undefined,
      "the stopped task stayed persisted and would resurrect after a restart",
      15_000,
    )

    // A stopped task must stay stopped across another restart.
    await e2e.restart()
    await waitFor(
      async () => (await rpcCall<Status>(e2e, "status", { sessionID })).active === false,
      "the stopped task resurrected after a restart",
      20_000,
    )

    // A deadline that passes while the server is down ends the task instead of resuming it.
    await rpcCall<Status>(e2e, "start", { sessionID, durationMs: 60_000 })
    await waitFor(async () => storedTask(e2e, sessionID) !== undefined, "the new task was never persisted", 15_000)
    const stored = storedTask(e2e, sessionID)
    if (stored === undefined) throw new Error("the new task was never persisted")
    const now = Date.now()
    await e2e.restart(async () => {
      storeTask(e2e, stored.key, { ...stored.value, startedAt: now - 120_000, deadline: now - 1_000 })
    })
    await waitFor(
      async () =>
        (await rpcCall<Status>(e2e, "status", { sessionID })).active === false &&
        storedTask(e2e, sessionID) === undefined,
      "a task whose deadline passed during downtime resumed or stayed persisted",
      20_000,
    )
  } finally {
    await e2e.close()
  }
}

for (const mode of ["standalone", "unicorn"] as const) {
  test(`restores a running loop after a server restart and keeps nudging (${mode})`, async () => {
    await runRestartScenario(mode)
  })
}

