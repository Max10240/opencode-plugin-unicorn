import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, fullCodeMode, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const RPC = "max10240.cmux-notify"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Harness = {
  readonly e2e: E2E
  readonly log: string
  readonly mapping: string
  readonly close: () => Promise<void>
}

let shared: Harness

beforeAll(async () => {
  shared = await createHarness({ env: { CMUX_WORKSPACE_ID: "workspace-e2e" } })
})

afterAll(async () => {
  await shared?.close()
})

function lease(harness: Harness): Harness {
  return { ...harness, close: async () => {} }
}

async function createHarness(
  options: {
    pluginOptions?: Record<string, unknown>
    env?: Record<string, string>
    beforeStart?: (paths: { root: string; configDirectory: string; configPath: string }) => Promise<void>
  } = {},
): Promise<Harness> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cmux-notify-e2e-"))
  const log = path.join(directory, "notifications.bin")
  const mapping = path.join(directory, "current.json")
  const quotedLog = log.replaceAll("'", "'\\''")
  const quotedMapping = mapping.replaceAll("'", "'\\''")
  const binary = path.join(directory, "cmux")
  await writeFile(
    binary,
    `#!/bin/sh
if [ "$1" = "list-windows" ]; then printf '[]'; exit 0; fi
if [ "$1" = "current" ]; then
  if [ -f '${quotedMapping}' ]; then cat '${quotedMapping}'; fi
  exit 0
fi
printf '%s\\0' "$@" '' >> '${quotedLog}'
`,
    "utf8",
  )
  await chmod(binary, 0o755)

  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: {
      binary,
      recheckMs: 500,
      interruptReasons: ["user", "shutdown", "superseded", "inactivity"],
      ...options.pluginOptions,
    },
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.beforeStart === undefined ? {} : { beforeStart: options.beforeStart }),
    configure: (config) => {
      config.agents["cmux-child"] = { model: "openai/gpt-5.6-luna", mode: "subagent" }
      config.permissions = { question: "allow" }
    },
  })
  return {
    e2e,
    log,
    mapping,
    close: async () => {
      await e2e.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

async function createCombinedHarness(): Promise<Harness> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cmux-notify-combined-"))
  const log = path.join(directory, "notifications.bin")
  const mapping = path.join(directory, "current.json")
  const quotedLog = log.replaceAll("'", "'\\''")
  const binary = path.join(directory, "cmux")
  await writeFile(
    binary,
    `#!/bin/sh\nif [ "$1" = "list-windows" ]; then printf '[]'; exit 0; fi\nif [ "$1" = "current" ]; then exit 0; fi\nprintf '%s\\0' "$@" '' >> '${quotedLog}'\n`,
    "utf8",
  )
  await chmod(binary, 0o755)

  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginOptions: {
      features: {
        recommendedOpencodeConfig: false,
        god: false,
        brainBody: false,
        sendMessageAcrossSessions: false,
        imageGen: false,
        notepad: false,
        showImg: false,
        promptSearch: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        sessionSearch: false,
        nonBlocking: false,
        sessionCost: false,
        infiniteLoop: false,
        delayedQueue: true,
        retry: false,
        recall: false,
        memories: false,
        collapseTranscript: false,
        sessionRecord: false,
        cmuxNotify: true,
        ttft: false,
      },
      cmuxNotify: {
        binary,
        recheckMs: 500,
        interruptReasons: ["user", "shutdown", "superseded", "inactivity"],
      },
      delayedQueue: { recheckMs: 1_000 },
    },
    env: { CMUX_WORKSPACE_ID: "workspace-combined" },
  })
  return {
    e2e,
    log,
    mapping,
    close: async () => {
      await e2e.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

function locationQuery(e2e: E2E) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function rpc<T>(e2e: E2E, method: string, input: Record<string, unknown>): Promise<T> {
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${locationQuery(e2e)}`, { input })
  return response.output as T
}

async function rpcAt<T>(
  e2e: E2E,
  method: string,
  input: Record<string, unknown>,
  directory: string,
): Promise<T> {
  const location = `?location[directory]=${encodeURIComponent(directory)}`
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${location}`, { input })
  return response.output as T
}

async function createSessionAt(e2e: E2E, directory: string, title: string) {
  const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
    title,
    agent: "compaction-e2e",
    model: { providerID: "openai", id: "gpt-5.6-luna" },
    location: { directory },
  })
  return created.data.id
}

async function waitForRpc(e2e: E2E): Promise<void> {
  await waitFor(async () => {
    try {
      await rpc(e2e, "status", {})
      return true
    } catch {
      return false
    }
  }, "cmux-notify RPC did not activate", 15_000)
}

async function readNotifications(log: string): Promise<Record<string, string>[]> {
  const text = await readFile(log, "utf8").catch(() => "")
  return text
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const args = record.split("\0").filter(Boolean)
      const map: Record<string, string> = {}
      for (let index = 1; index < args.length; index += 2) {
        map[args[index]!] = args[index + 1] ?? ""
      }
      return map
    })
}

async function writeMapping(harness: Harness, sessions: Record<string, { workspace: string; surface: string }>) {
  await writeFile(
    harness.mapping,
    JSON.stringify({
      items: Object.entries(sessions).map(([sessionID, target]) => ({
        agents: [{ kind: "opencode", session_id: sessionID }],
        durable_surface_id: target.surface,
        projections: [{ workspace_id: target.workspace, panel_id: target.surface }],
      })),
    }),
  )
}

async function clearNotifications(log: string): Promise<void> {
  await writeFile(log, "")
}

async function notificationsFor(log: string, subtitle: string): Promise<Record<string, string>[]> {
  return (await readNotifications(log)).filter((entry) => entry["--subtitle"] === subtitle)
}

async function waitForNotification(log: string, subtitle: string, message: string, timeout = 30_000) {
  await waitFor(
    async () => (await notificationsFor(log, subtitle)).length > 0,
    message,
    timeout,
  )
}

async function busy(e2e: E2E, sessionID: string): Promise<boolean> {
  const response = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${sessionID}`)
  const time = response.data.time
  return time?.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
}

async function settled(e2e: E2E, sessionID: string): Promise<boolean> {
  const response = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${sessionID}`)
  const time = response.data.time
  return time?.busy !== undefined && time.idle !== undefined && time.idle >= time.busy
}

async function hold(e2e: E2E, sessionID: string, userMessage: string, content: string) {
  const marker = path.join(e2e.workspace, `${userMessage}-${crypto.randomUUID()}.marker`)
  const toolID = `call_hold_${crypto.randomUUID().slice(0, 8)}`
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

type SessionForm = { id: string; sessionID: string; metadata?: { kind?: string } }

async function sessionForms(e2e: E2E, sessionID: string): Promise<SessionForm[]> {
  const response = await api<{ data: SessionForm[] }>(e2e, `/api/session/${sessionID}/form`)
  return response.data
}

function questionFixture(toolID: string, userMessage: string) {
  return {
    match: { userMessage, sequenceIndex: 0 },
    response: {
      toolCalls: [
        {
          id: toolID,
          name: "question",
          arguments: JSON.stringify({
            questions: [
              {
                header: "E2E question header",
                question: "Which option should I take?",
                options: [
                  { label: "Option A", description: "First option" },
                  { label: "Option B", description: "Second option" },
                ],
              },
            ],
          }),
        },
      ],
    },
  }
}

test.serial("posts one workspace notification when a turn completes", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Success-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_OK", sequenceIndex: 0 },
      response: { content: "CMUX_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_OK")
    await waitForNotification(harness.log, "Cmux-Success-E2E", "success notification was not posted")

    const [notification] = await notificationsFor(harness.log, "Cmux-Success-E2E")
    expect(notification).toMatchObject({
      "--title": "OpenCode",
      "--body": "Task completed",
      "--workspace": "workspace-e2e",
      "--desktop": "true",
    })
    expect(notification?.["--surface"]).toBeUndefined()
    expect(await notificationsFor(harness.log, "Cmux-Success-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("notifies when an agent asks a question and still notifies when the turn completes", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Question-E2E")
    const toolID = `call_cmux_question_${crypto.randomUUID().slice(0, 8)}`
    harness.e2e.proxy.mock.prependFixture(questionFixture(toolID, "E2E_CMUX_QUESTION"))
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: "QUESTION_ANSWERED_OK" } })
    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_CMUX_QUESTION", delivery: "queue" })
    await waitFor(async () => (await sessionForms(harness.e2e, sessionID)).length > 0, "question form was not created", 20_000)
    await waitForNotification(harness.log, "Cmux-Question-E2E", "question notification was not posted")

    const waiting = await notificationsFor(harness.log, "Cmux-Question-E2E")
    expect(waiting).toHaveLength(1)
    expect(waiting[0]).toMatchObject({
      "--title": "OpenCode",
      "--body": "Waiting for your answer",
      "--workspace": "workspace-e2e",
      "--desktop": "true",
    })
    expect(waiting[0]?.["--surface"]).toBeUndefined()
    expect(await readNotifications(harness.log)).toHaveLength(1)

    const [form] = await sessionForms(harness.e2e, sessionID)
    expect(form).toBeDefined()
    await api(harness.e2e, `/api/session/${sessionID}/form/${form!.id}/reply`, { answer: { q0: "Option A" } })
    await waitFor(
      async () => (await notificationsFor(harness.log, "Cmux-Question-E2E")).some((entry) => entry["--body"] === "Task completed"),
      "completion notification after answering the question was not posted",
      30_000,
    )
    expect((await notificationsFor(harness.log, "Cmux-Question-E2E")).map((entry) => entry["--body"])).toEqual([
      "Waiting for your answer",
      "Task completed",
    ])
  } finally {
    await harness.close()
  }
})

test.serial("never notifies for a subagent's question", async () => {
  const harness = await createHarness({ env: { CMUX_WORKSPACE_ID: "workspace-child-question" } })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Child-Question-E2E")
    const subagentCallID = `call_cmux_child_question_${crypto.randomUUID().slice(0, 8)}`
    const questionToolID = `call_cmux_child_question_tool_${crypto.randomUUID().slice(0, 8)}`
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_CHILD_QUESTION_PARENT", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: subagentCallID,
            name: "subagent",
            arguments: JSON.stringify({
              agent: "cmux-child",
              description: "Cmux child question",
              prompt: "E2E_CMUX_CHILD_QUESTION_PROMPT",
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: subagentCallID }, response: { content: "PARENT_DONE" } })
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_CMUX_CHILD_QUESTION_PROMPT/ },
      response: {
        toolCalls: [
          {
            id: questionToolID,
            name: "question",
            arguments: JSON.stringify({
              questions: [
                {
                  header: "Child question header",
                  question: "Which child option should I take?",
                  options: [
                    { label: "Option A", description: "First option" },
                    { label: "Option B", description: "Second option" },
                  ],
                },
              ],
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: questionToolID }, response: { content: "CHILD_DONE" } })
    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_CMUX_CHILD_QUESTION_PARENT", delivery: "queue" })
    const childSession = async () => {
      const response = await api<{ data: Array<{ id: string; parentID?: string }> }>(
        harness.e2e,
        `/api/session?parentID=${sessionID}`,
      )
      return response.data.find((item) => item.id !== sessionID && item.parentID === sessionID)
    }
    await waitFor(async () => (await childSession()) !== undefined, "subagent session was not created", 30_000)
    const child = await childSession()
    const childQuestion = async () => {
      const forms = await sessionForms(harness.e2e, child!.id)
      return forms.find((form) => form.metadata?.kind === "question")
    }
    await waitFor(async () => (await childQuestion()) !== undefined, "subagent question form was not created", 30_000)
    const form = await childQuestion()
    expect(form).toBeDefined()
    await api(harness.e2e, `/api/session/${child!.id}/form/${form!.id}/reply`, { answer: { q0: "Option A" } })
    await waitForNotification(harness.log, "Cmux-Child-Question-E2E", "parent completion after the subagent question was not posted", 35_000)
    const all = await readNotifications(harness.log)
    expect(all.map((entry) => entry["--body"])).toEqual(["Task completed"])
    expect(all[0]?.["--workspace"]).toBe("workspace-child-question")
  } finally {
    await harness.close()
  }
})

test.serial("waits for an official queued turn to finish before notifying once", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Queued-E2E")
    const queuedMarker = path.join(harness.e2e.workspace, `cmux-queued-${crypto.randomUUID()}.marker`)
    const queuedToolID = `call_cmux_queued_${crypto.randomUUID().slice(0, 8)}`
    const queuedCommand = `i=0; while [ $i -lt 600 ]; do [ -f "${queuedMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo QUEUED_HOLD_DONE`
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_QUEUED", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: queuedToolID,
            name: "shell",
            arguments: JSON.stringify({ command: queuedCommand }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: queuedToolID }, response: { content: "QUEUED_OK" } })
    const release = await hold(harness.e2e, sessionID, "E2E_CMUX_QUEUED_HOLD", "HOLD_OK")
    await waitFor(() => busy(harness.e2e, sessionID), "held turn did not start")
    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_CMUX_QUEUED", delivery: "queue" })
    await release()

    await waitFor(
      async () => harness.e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes("E2E_CMUX_QUEUED")),
      "official queued turn did not start",
      30_000,
    )
    expect(await notificationsFor(harness.log, "Cmux-Queued-E2E")).toHaveLength(0)

    await writeFile(queuedMarker, "ready")
    await waitForNotification(harness.log, "Cmux-Queued-E2E", "queued turn notification was not posted", 35_000)
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      harness.e2e,
      `/api/experimental/session/${sessionID}/export`,
    )
    expect(JSON.stringify(exported.data.messages)).toContain("QUEUED_OK")
    const notifications = await notificationsFor(harness.log, "Cmux-Queued-E2E")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.["--body"]).toBe("Task completed")
  } finally {
    await harness.close()
  }
})

test.serial("waits for all delayed queue turns before notifying once", async () => {
  const harness = await createCombinedHarness()
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Delayed-E2E")
    const turns = [
      { user: "E2E_CMUX_DELAYED_FIRST", done: "FIRST_DONE" },
      { user: "E2E_CMUX_DELAYED_MIDDLE", done: "MIDDLE_DONE" },
      { user: "E2E_CMUX_DELAYED_LAST", done: "LAST_DONE" },
    ]
    const markers = turns.map((_, index) => path.join(harness.e2e.workspace, `cmux-turn-${index}-${crypto.randomUUID()}.marker`))
    for (const [index, turn] of turns.entries()) {
      const toolID = `call_cmux_turn_${index}_${crypto.randomUUID().slice(0, 8)}`
      const command = `i=0; while [ $i -lt 600 ]; do [ -f "${markers[index]}" ] && break; sleep 0.05; i=$((i+1)); done; echo TURN_DONE`
      harness.e2e.proxy.mock.prependFixture({
        match: { userMessage: turn.user, sequenceIndex: 0 },
        response: { toolCalls: [{ id: toolID, name: "shell", arguments: JSON.stringify({ command }) }] },
      })
      harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: turn.done } })
    }

    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: turns[0]!.user, delivery: "queue" })
    await waitFor(
      async () => harness.e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes(turns[0]!.user)),
      "first delayed-queue turn did not start",
      30_000,
    )
    for (const turn of turns.slice(1)) {
      const queued = await api<{ output?: { items?: unknown[] } }>(
        harness.e2e,
        `/api/rpc/max10240.delayed-queue/enqueue${locationQuery(harness.e2e)}`,
        { input: { sessionID, text: turn.user } },
      )
      expect(queued.output?.items?.length).toBeGreaterThan(0)
    }

    await writeFile(markers[0]!, "ready")
    await waitFor(
      async () => harness.e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes(turns[1]!.user)),
      "first delayed queue follow-up turn did not start",
      30_000,
    )
    expect(await notificationsFor(harness.log, "Cmux-Delayed-E2E")).toHaveLength(0)

    await writeFile(markers[1]!, "ready")
    await waitFor(
      async () => harness.e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes(turns[2]!.user)),
      "second delayed queue follow-up turn did not start",
      30_000,
    )
    expect(await notificationsFor(harness.log, "Cmux-Delayed-E2E")).toHaveLength(0)

    await writeFile(markers[2]!, "ready")
    await waitForNotification(harness.log, "Cmux-Delayed-E2E", "final delayed-queue turn was not notified", 35_000)
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      harness.e2e,
      `/api/experimental/session/${sessionID}/export`,
    )
    expect(JSON.stringify(exported.data.messages)).toContain("LAST_DONE")
    const notifications = await notificationsFor(harness.log, "Cmux-Delayed-E2E")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({
      "--body": "Task completed",
      "--workspace": "workspace-combined",
    })
  } finally {
    await harness.close()
  }
})

test.serial("waits for background work and then delayed queue turns before notifying", async () => {
  const harness = await createCombinedHarness()
  try {
    await clearNotifications(harness.log)
    const fullMode = await fullCodeMode(harness.e2e)
    const sessionID = await createSession(harness.e2e, "Cmux-Delayed-Background")
    const bgMarker = path.join(harness.e2e.workspace, `cmux-dq-bg-${crypto.randomUUID()}.marker`)
    const delayedMarker = path.join(harness.e2e.workspace, `cmux-dq-next-${crypto.randomUUID()}.marker`)
    const bgCommand = `i=0; while [ $i -lt 600 ]; do [ -f "${bgMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CMUX_DQ_BG_DONE`
    const delayedToolID = `call_cmux_dq_next_${crypto.randomUUID().slice(0, 8)}`
    const delayedCommand = `i=0; while [ $i -lt 600 ]; do [ -f "${delayedMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CMUX_DQ_NEXT_DONE`
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DQ_BG", sequenceIndex: 0 },
      response: {
        toolCalls: [
          fullMode
            ? {
                id: "call_cmux_dq_bg",
                name: "execute",
                arguments: JSON.stringify({
                  code: `await tools.shell({ command: ${JSON.stringify(bgCommand)} }); return "CMUX_DQ_BG_DONE"`,
                  background: true,
                }),
              }
            : {
                id: "call_cmux_dq_bg",
                name: "shell",
                arguments: JSON.stringify({ command: bgCommand, background: true }),
              },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_dq_bg" }, response: { content: "BG_STARTED" } })
    harness.e2e.proxy.mock.prependFixture({ match: { userMessage: /CMUX_DQ_BG_DONE/ }, response: { content: "BG_NOTICE_OK" } })
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DQ_BG_DELIVERED", sequenceIndex: 0 },
      response: { toolCalls: [{ id: delayedToolID, name: "shell", arguments: JSON.stringify({ command: delayedCommand }) }] },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: delayedToolID }, response: { content: "CMUX_DQ_NEXT_DONE" } })

    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_CMUX_DQ_BG", delivery: "queue" })
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === (fullMode ? "codemode" : "shell") && job.status === "running")
    }, "background work was not registered", 15_000)
    const queued = await api<{ output?: { items?: unknown[] } }>(
      harness.e2e,
      `/api/rpc/max10240.delayed-queue/enqueue${locationQuery(harness.e2e)}`,
      { input: { sessionID, text: "E2E_CMUX_DQ_BG_DELIVERED" } },
    )
    expect(queued.output?.items).toHaveLength(1)

    await writeFile(bgMarker, "ready")
    await waitFor(
      async () => harness.e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes("E2E_CMUX_DQ_BG_DELIVERED")),
      "delayed message after background work did not start",
      30_000,
    )
    expect(await notificationsFor(harness.log, "Cmux-Delayed-Background")).toHaveLength(0)

    await writeFile(delayedMarker, "ready")
    await waitForNotification(harness.log, "Cmux-Delayed-Background", "final background delayed-queue turn was not notified", 35_000)
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      harness.e2e,
      `/api/experimental/session/${sessionID}/export`,
    )
    expect(JSON.stringify(exported.data.messages)).toContain("CMUX_DQ_NEXT_DONE")
    const notifications = await notificationsFor(harness.log, "Cmux-Delayed-Background")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.["--body"]).toBe("Task completed")
  } finally {
    await harness.close()
  }
})

test.serial("notifies completion when a delayed queue is paused and will not continue", async () => {
  const harness = await createCombinedHarness()
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Delayed-Paused")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_PAUSED_DELAYED", sequenceIndex: 0 },
      response: { content: "PAUSED_DELAYED_SHOULD_NOT_RUN" },
    })
    const release = await hold(harness.e2e, sessionID, "E2E_CMUX_PAUSED_HOLD", "HOLD_OK")
    await waitFor(() => busy(harness.e2e, sessionID), "held turn did not start")
    const rpc = (method: string, input: Record<string, unknown>) =>
      api<{ output?: unknown }>(
        harness.e2e,
        `/api/rpc/max10240.delayed-queue/${method}${locationQuery(harness.e2e)}`,
        { input: { sessionID, ...input } },
      )
    await rpc("enqueue", { text: "E2E_CMUX_PAUSED_DELAYED" })
    await rpc("pause", {})
    await release()

    await waitForNotification(harness.log, "Cmux-Delayed-Paused", "paused delayed queue completion was not notified", 35_000)
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      harness.e2e,
      `/api/experimental/session/${sessionID}/export`,
    )
    expect(JSON.stringify(exported.data.messages)).not.toContain("PAUSED_DELAYED_SHOULD_NOT_RUN")
    const notifications = await notificationsFor(harness.log, "Cmux-Delayed-Paused")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.["--body"]).toBe("Task completed")
  } finally {
    await harness.close()
  }
})

test.serial("waits for background work before reporting success", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const fullMode = await fullCodeMode(harness.e2e)
    const sessionID = await createSession(harness.e2e, "Cmux-Background-E2E")
    const marker = path.join(harness.e2e.workspace, `cmux-bg-${crypto.randomUUID()}.marker`)
    const command = `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CMUX_BG_DONE`
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_BG", sequenceIndex: 0 },
      response: {
        toolCalls: [
          fullMode
            ? {
                id: "call_cmux_bg",
                name: "execute",
                arguments: JSON.stringify({
                  code: `await tools.shell({ command: ${JSON.stringify(command)} }); return "CMUX_BG_DONE"`,
                  background: true,
                }),
              }
            : {
                id: "call_cmux_bg",
                name: "shell",
                arguments: JSON.stringify({ command, background: true }),
              },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_bg" }, response: { content: "BG_STARTED" } })
    harness.e2e.proxy.mock.prependFixture({ match: { userMessage: /CMUX_BG_DONE/ }, response: { content: "BG_NOTICE_OK" } })

    await prompt(harness.e2e, sessionID, "E2E_CMUX_BG")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === (fullMode ? "codemode" : "shell") && job.status === "running")
    }, "background work was not registered", 15_000)
    await waitFor(() => settled(harness.e2e, sessionID), "turn did not settle with the background work running")

    // The turn's model work is finished, but the background shell is not. The notification
    // must not be posted yet.
    expect(await notificationsFor(harness.log, "Cmux-Background-E2E")).toHaveLength(0)

    await writeFile(marker, "ready")
    await waitForNotification(
      harness.log,
      "Cmux-Background-E2E",
      "success notification did not wait for the background shell",
      30_000,
    )
    expect(await notificationsFor(harness.log, "Cmux-Background-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("waits for a subagent and does not notify for its child session", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Subagent-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SUBAGENT", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_subagent",
            name: "subagent",
            arguments: JSON.stringify({
              agent: "cmux-child",
              description: "Cmux child",
              prompt: "E2E_CMUX_CHILD",
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_subagent" }, response: { content: "SUBAGENT_STARTED" } })

    const childMarker = path.join(harness.e2e.workspace, `cmux-child-${crypto.randomUUID()}.marker`)
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_CMUX_CHILD/ },
      response: {
        toolCalls: [
          {
            id: "call_cmux_child_hold",
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do [ -f "${childMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CHILD_HOLD_RELEASED`,
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_child_hold" }, response: { content: "CHILD_DONE" } })
    harness.e2e.proxy.mock.prependFixture({ match: { userMessage: /CHILD_DONE/ }, response: { content: "SUBAGENT_NOTICE_OK" } })

    await prompt(harness.e2e, sessionID, "E2E_CMUX_SUBAGENT")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === "subagent" && job.status === "running")
    }, "subagent was not registered", 15_000)

    expect(await notificationsFor(harness.log, "Cmux-Subagent-E2E")).toHaveLength(0)
    await writeFile(childMarker, "ready")
    await waitForNotification(
      harness.log,
      "Cmux-Subagent-E2E",
      "success notification did not wait for the subagent",
      35_000,
    )
    const all = await readNotifications(harness.log)
    expect(all).toHaveLength(1)
    expect(all[0]?.["--workspace"]).toBe("workspace-e2e")
  } finally {
    await harness.close()
  }
})

test.serial("drops a pending notification when the session is deleted", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const fullMode = await fullCodeMode(harness.e2e)
    const sessionID = await createSession(harness.e2e, "Cmux-Delete-E2E")
    const command = `i=0; while [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done; echo DELETE_DONE`
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DELETE", sequenceIndex: 0 },
      response: {
        toolCalls: [
          fullMode
            ? {
                id: "call_cmux_delete",
                name: "execute",
                arguments: JSON.stringify({
                  code: `await tools.shell({ command: ${JSON.stringify(command)} }); return "DELETE_DONE"`,
                  background: true,
                }),
              }
            : {
                id: "call_cmux_delete",
                name: "shell",
                arguments: JSON.stringify({ command, background: true }),
              },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_delete" }, response: { content: "DELETE_STARTED" } })

    await prompt(harness.e2e, sessionID, "E2E_CMUX_DELETE")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === (fullMode ? "codemode" : "shell") && job.status === "running")
    }, "background work was not registered", 15_000)
    await waitFor(() => settled(harness.e2e, sessionID), "turn did not settle before deletion")

    const response = await fetch(`${harness.e2e.baseURL}/api/session/${sessionID}`, {
      method: "DELETE",
      headers: headers(),
    })
    expect(response.ok).toBe(true)
    await waitFor(async () => {
      try {
        const jobs = await api<{ data: Array<Record<string, any>> }>(
          harness.e2e,
          `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
        )
        return !jobs.data.some((job) => job.kind === (fullMode ? "codemode" : "shell") && job.status === "running")
      } catch {
        return true
      }
    }, "deleted session's background work did not end")
    expect(await notificationsFor(harness.log, "Cmux-Delete-E2E")).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("reports a failed execution with the error", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Failure-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_FAIL", sequenceIndex: 0 },
      response: { error: { message: "E2E intentional failure", type: "invalid_request_error" }, status: 400 },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_FAIL")
    await waitForNotification(harness.log, "Cmux-Failure-E2E", "failure notification was not posted")

    const [notification] = await notificationsFor(harness.log, "Cmux-Failure-E2E")
    expect(notification?.["--body"]).toStartWith("Execution failed:")
    expect(notification?.["--body"]).toContain("E2E intentional failure")
    expect(await notificationsFor(harness.log, "Cmux-Failure-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("reports a user interruption", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Interrupt-E2E")
    const release = await hold(harness.e2e, sessionID, "E2E_CMUX_INTERRUPT", "INTERRUPT_OK")
    await waitFor(() => busy(harness.e2e, sessionID), "held turn did not start")
    await api(harness.e2e, `/api/session/${sessionID}/interrupt`, {})
    await waitForNotification(harness.log, "Cmux-Interrupt-E2E", "interrupt notification was not posted")
    expect((await notificationsFor(harness.log, "Cmux-Interrupt-E2E"))[0]?.["--body"]).toBe("Interrupted (user)")
    await release()
  } finally {
    await harness.close()
  }
})

test.serial("reports a forked child's turn separately from its parent", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const parent = await createSession(harness.e2e, "Cmux-Fork-Parent")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_FORK_PARENT", sequenceIndex: 0 },
      response: { content: "PARENT_OK" },
    })
    await prompt(harness.e2e, parent, "E2E_CMUX_FORK_PARENT")
    await waitForNotification(harness.log, "Cmux-Fork-Parent", "parent notification was not posted")

    const forked = await api<{ data: { id: string } }>(harness.e2e, `/api/session/${parent}/fork`, {})
    const child = forked.data.id
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_FORK_CHILD", sequenceIndex: 0 },
      response: { content: "CHILD_OK" },
    })
    await prompt(harness.e2e, child, "E2E_CMUX_FORK_CHILD")
    await waitFor(
      async () => (await readNotifications(harness.log)).length >= 2,
      "forked child notification was not posted",
    )
    expect(await readNotifications(harness.log)).toHaveLength(2)
  } finally {
    await harness.close()
  }
})

test.serial("does not add a notification for a compaction-only boundary", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    await harness.e2e.runLargePrompt()
    await waitForNotification(
      harness.log,
      "OpenCode plugin compaction E2E",
      "compaction session notification was not posted",
      60_000,
    )
    expect(await notificationsFor(harness.log, "OpenCode plugin compaction E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("isolates notifications between two concurrent workspaces", async () => {
  const [left, right] = await Promise.all([
    createHarness({ env: { CMUX_WORKSPACE_ID: "workspace-a" } }),
    createHarness({ env: { CMUX_WORKSPACE_ID: "workspace-b" } }),
  ])
  try {
    await clearNotifications(left.log)
    await clearNotifications(right.log)

    const leftSession = await createSession(left.e2e, "Cmux-Workspace-A")
    left.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_A", sequenceIndex: 0 },
      response: { content: "A_OK" },
    })
    await prompt(left.e2e, leftSession, "E2E_CMUX_A")
    await waitForNotification(left.log, "Cmux-Workspace-A", "workspace A notification was not posted")
    expect(await readNotifications(right.log)).toHaveLength(0)

    const rightSession = await createSession(right.e2e, "Cmux-Workspace-B")
    right.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_B", sequenceIndex: 0 },
      response: { content: "B_OK" },
    })
    await prompt(right.e2e, rightSession, "E2E_CMUX_B")
    await waitForNotification(right.log, "Cmux-Workspace-B", "workspace B notification was not posted")

    const leftEntries = await readNotifications(left.log)
    const rightEntries = await readNotifications(right.log)
    expect(leftEntries).toHaveLength(1)
    expect(rightEntries).toHaveLength(1)
    expect(leftEntries[0]?.["--workspace"]).toBe("workspace-a")
    expect(rightEntries[0]?.["--workspace"]).toBe("workspace-b")
  } finally {
    await Promise.all([left.close(), right.close()])
  }
})

test.serial("does not replay an already delivered notification after a server restart", async () => {
  const harness = await createHarness({ env: { CMUX_WORKSPACE_ID: "workspace-restart" } })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Restart-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_RESTART", sequenceIndex: 0 },
      response: { content: "RESTART_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_RESTART")
    await waitForNotification(harness.log, "Cmux-Restart-E2E", "notification was not posted before restart")
    await clearNotifications(harness.log)
    await harness.e2e.restart()
    expect(await readNotifications(harness.log)).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("targets a surface and omits the subtitle when configured", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-surface", CMUX_SURFACE_ID: "surface-e2e" },
    pluginOptions: {
      target: "surface",
      includeSessionTitle: false,
      desktop: false,
    },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Surface-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SURFACE", sequenceIndex: 0 },
      response: { content: "SURFACE_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_SURFACE")
    await waitFor(async () => (await readNotifications(harness.log)).length > 0, "surface notification was not posted")
    const [notification] = await readNotifications(harness.log)
    expect(notification?.["--workspace"]).toBe("workspace-surface")
    expect(notification?.["--surface"]).toBe("surface-e2e")
    expect(notification?.["--desktop"]).toBe("false")
    expect(notification?.["--subtitle"]).toBeUndefined()
  } finally {
    await harness.close()
  }
})

test.serial("honors disabled success and failure notifications", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-disabled" },
    pluginOptions: { notifyOnSuccess: false, notifyOnFailure: false },
  })
  try {
    await clearNotifications(harness.log)
    const success = await createSession(harness.e2e, "Cmux-Disabled-Success")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DISABLED_OK", sequenceIndex: 0 },
      response: { content: "DISABLED_OK" },
    })
    await prompt(harness.e2e, success, "E2E_CMUX_DISABLED_OK")
    await waitFor(() => settled(harness.e2e, success), "success turn did not settle")

    const failure = await createSession(harness.e2e, "Cmux-Disabled-Failure")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DISABLED_FAIL", sequenceIndex: 0 },
      response: { error: { message: "DISABLED_FAILURE", type: "invalid_request_error" }, status: 400 },
    })
    await prompt(harness.e2e, failure, "E2E_CMUX_DISABLED_FAIL")
    await waitFor(async () => {
      const info = await api<{ data: { outcome?: string } }>(harness.e2e, `/api/session/${failure}`)
      return info.data.outcome === "failed"
    }, "failure turn did not settle")
    expect(await readNotifications(harness.log)).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("can post success before background work drains when configured", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-no-wait" },
    pluginOptions: { waitForBackground: false },
  })
  try {
    await clearNotifications(harness.log)
    const fullMode = await fullCodeMode(harness.e2e)
    const sessionID = await createSession(harness.e2e, "Cmux-NoWait-E2E")
    const marker = path.join(harness.e2e.workspace, `cmux-nowait-${crypto.randomUUID()}.marker`)
    const command = `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo NOWAIT_DONE`
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_NOWAIT", sequenceIndex: 0 },
      response: {
        toolCalls: [
          fullMode
            ? {
                id: "call_cmux_nowait",
                name: "execute",
                arguments: JSON.stringify({
                  code: `await tools.shell({ command: ${JSON.stringify(command)} }); return "NOWAIT_DONE"`,
                  background: true,
                }),
              }
            : {
                id: "call_cmux_nowait",
                name: "shell",
                arguments: JSON.stringify({ command, background: true }),
              },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_nowait" }, response: { content: "NOWAIT_STARTED" } })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_NOWAIT")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === (fullMode ? "codemode" : "shell") && job.status === "running")
    }, "background work was not registered", 15_000)
    await waitForNotification(
      harness.log,
      "Cmux-NoWait-E2E",
      "success was not posted at the idle boundary",
    )
    await writeFile(marker, "ready")
  } finally {
    await harness.close()
  }
})

test.serial("never notifies for a subagent child session", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-subagents" },
    // A legacy opt-in must not resurrect child notifications: subagents are excluded outright.
    pluginOptions: { notifySubagents: true },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Subagents-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SUBAGENTS", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_subagents",
            name: "subagent",
            arguments: JSON.stringify({
              agent: "cmux-child",
              description: "Cmux child",
              prompt: "E2E_CMUX_CHILD_ONLY",
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_subagents" }, response: { content: "SUBAGENTS_STARTED" } })
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_CMUX_CHILD_ONLY/ },
      response: { content: "CHILD_ONLY_DONE" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_SUBAGENTS")
    // The child finishes first; only the parent's completion may notify, exactly once.
    await waitForNotification(harness.log, "Cmux-Subagents-E2E", "parent notification was not posted", 35_000)
    expect(await readNotifications(harness.log)).toHaveLength(1)
    expect((await notificationsFor(harness.log, "Cmux-Subagents-E2E"))[0]?.["--workspace"]).toBe("workspace-subagents")
  } finally {
    await harness.close()
  }
})

test.serial("honors notifyOnQuestion false without affecting completion notifications", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-question-disabled" },
    pluginOptions: { notifyOnQuestion: false },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Question-Disabled")
    const toolID = `call_cmux_question_disabled_${crypto.randomUUID().slice(0, 8)}`
    harness.e2e.proxy.mock.prependFixture(questionFixture(toolID, "E2E_CMUX_QUESTION_DISABLED"))
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content: "QUESTION_DISABLED_ANSWERED" } })
    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_CMUX_QUESTION_DISABLED", delivery: "queue" })
    await waitFor(async () => (await sessionForms(harness.e2e, sessionID)).length > 0, "question form was not created", 20_000)
    const [form] = await sessionForms(harness.e2e, sessionID)
    await api(harness.e2e, `/api/session/${sessionID}/form/${form!.id}/reply`, { answer: { q0: "Option A" } })
    await waitFor(
      async () => (await notificationsFor(harness.log, "Cmux-Question-Disabled")).some((entry) => entry["--body"] === "Task completed"),
      "completion notification was not posted",
      30_000,
    )
    const all = await notificationsFor(harness.log, "Cmux-Question-Disabled")
    expect(all.map((entry) => entry["--body"])).toEqual(["Task completed"])
  } finally {
    await harness.close()
  }
})

test.serial("omits the error text when includeError is false", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-no-error" },
    pluginOptions: { includeError: false },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-NoError-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_NO_ERROR", sequenceIndex: 0 },
      response: { error: { message: "SECRET_FAILURE_TEXT", type: "invalid_request_error" }, status: 400 },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_NO_ERROR")
    await waitForNotification(harness.log, "Cmux-NoError-E2E", "failure notification was not posted")
    const [notification] = await notificationsFor(harness.log, "Cmux-NoError-E2E")
    expect(notification?.["--body"]).toBe("Execution failed")
  } finally {
    await harness.close()
  }
})

test.serial("resolves each shared-server session to its own cmux workspace", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
    pluginOptions: { target: "surface" },
  })
  try {
    await clearNotifications(harness.log)
    const a = await createSession(harness.e2e, "Cmux-Mapped-A")
    const b = await createSession(harness.e2e, "Cmux-Mapped-B")
    const fallback = await createSession(harness.e2e, "Cmux-Mapped-Fallback")
    await writeMapping(harness, {
      [a]: { workspace: "workspace-a", surface: "surface-a" },
      [b]: { workspace: "workspace-b", surface: "surface-b" },
    })
    for (const text of ["E2E_CMUX_MAPPED_A", "E2E_CMUX_MAPPED_B", "E2E_CMUX_MAPPED_FALLBACK"]) {
      harness.e2e.proxy.mock.prependFixture({
        match: { userMessage: text, sequenceIndex: 0 },
        response: { content: `${text}_OK` },
      })
    }
    await Promise.all([
      prompt(harness.e2e, a, "E2E_CMUX_MAPPED_A"),
      prompt(harness.e2e, b, "E2E_CMUX_MAPPED_B"),
      prompt(harness.e2e, fallback, "E2E_CMUX_MAPPED_FALLBACK"),
    ])
    await waitForNotification(harness.log, "Cmux-Mapped-A", "workspace A notification was not posted")
    await waitForNotification(harness.log, "Cmux-Mapped-B", "workspace B notification was not posted")
    await waitForNotification(harness.log, "Cmux-Mapped-Fallback", "fallback notification was not posted")

    const aNotification = (await notificationsFor(harness.log, "Cmux-Mapped-A"))[0]
    const bNotification = (await notificationsFor(harness.log, "Cmux-Mapped-B"))[0]
    const fallbackNotification = (await notificationsFor(harness.log, "Cmux-Mapped-Fallback"))[0]
    expect(aNotification?.["--workspace"]).toBe("workspace-a")
    expect(aNotification?.["--surface"]).toBe("surface-a")
    expect(bNotification?.["--workspace"]).toBe("workspace-b")
    expect(bNotification?.["--surface"]).toBe("surface-b")
    expect(fallbackNotification?.["--workspace"]).toBe("workspace-first")
    expect(fallbackNotification?.["--surface"]).toBe("surface-first")
  } finally {
    await harness.close()
  }
})

test.serial("resolves two panes in one cmux workspace to their own surfaces", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
    pluginOptions: { target: "surface" },
  })
  try {
    await clearNotifications(harness.log)
    const first = await createSession(harness.e2e, "Cmux-Pane-One")
    const second = await createSession(harness.e2e, "Cmux-Pane-Two")
    await writeMapping(harness, {
      [first]: { workspace: "workspace-shared", surface: "surface-pane-1" },
      [second]: { workspace: "workspace-shared", surface: "surface-pane-2" },
    })
    for (const [text] of [["E2E_CMUX_PANE_ONE"], ["E2E_CMUX_PANE_TWO"]] as const) {
      harness.e2e.proxy.mock.prependFixture({
        match: { userMessage: text, sequenceIndex: 0 },
        response: { content: `${text}_OK` },
      })
    }
    await Promise.all([
      prompt(harness.e2e, first, "E2E_CMUX_PANE_ONE"),
      prompt(harness.e2e, second, "E2E_CMUX_PANE_TWO"),
    ])
    await waitForNotification(harness.log, "Cmux-Pane-One", "first pane notification was not posted")
    await waitForNotification(harness.log, "Cmux-Pane-Two", "second pane notification was not posted")

    const firstNotification = (await notificationsFor(harness.log, "Cmux-Pane-One"))[0]
    const secondNotification = (await notificationsFor(harness.log, "Cmux-Pane-Two"))[0]
    expect(firstNotification?.["--workspace"]).toBe("workspace-shared")
    expect(secondNotification?.["--workspace"]).toBe("workspace-shared")
    expect(firstNotification?.["--surface"]).toBe("surface-pane-1")
    expect(secondNotification?.["--surface"]).toBe("surface-pane-2")
  } finally {
    await harness.close()
  }
})

test.serial("uses a TUI-registered target instead of the server environment and cmux current", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-TuiTarget-A")
    await waitForRpc(harness.e2e)
    await writeMapping(harness, {
      [sessionID]: { workspace: "workspace-current", surface: "surface-current" },
    })
    const registered = await rpc<{ registered: boolean }>(harness.e2e, "register", {
      sessionID,
      workspace: "workspace-tui",
      surface: "surface-tui",
      pid: process.pid,
    })
    expect(registered.registered).toBe(true)
    const status = await rpc<{
      targets: Array<{ sessionID: string; workspace: string; surface?: string; pid?: number; current: boolean; at: number }>
    }>(harness.e2e, "status", {})
    expect(status.targets).toContainEqual({
      sessionID,
      workspace: "workspace-tui",
      surface: "surface-tui",
      pid: process.pid,
      current: true,
      at: expect.any(Number),
    })

    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_TUI_TARGET_A", sequenceIndex: 0 },
      response: { content: "TUI_TARGET_A_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_TUI_TARGET_A")
    await waitForNotification(harness.log, "Cmux-TuiTarget-A", "TUI target notification was not posted")
    const notification = (await notificationsFor(harness.log, "Cmux-TuiTarget-A"))[0]
    expect(notification?.["--workspace"]).toBe("workspace-tui")
    expect(notification?.["--surface"]).toBe("surface-tui")
  } finally {
    await harness.close()
  }
})

test.serial("keeps two panes in the same TUI workspace separate", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
    pluginOptions: { target: "surface" },
  })
  try {
    await clearNotifications(harness.log)
    const first = await createSession(harness.e2e, "Cmux-TuiPane-One")
    const second = await createSession(harness.e2e, "Cmux-TuiPane-Two")
    await waitForRpc(harness.e2e)
    await writeMapping(harness, {
      [first]: { workspace: "workspace-current", surface: "surface-current" },
      [second]: { workspace: "workspace-current", surface: "surface-current" },
    })
    await rpc(harness.e2e, "register", { sessionID: first, workspace: "workspace-shared", surface: "surface-pane-1", pid: process.pid })
    await rpc(harness.e2e, "register", { sessionID: second, workspace: "workspace-shared", surface: "surface-pane-2", pid: process.pid })
    for (const text of ["E2E_CMUX_TUI_PANE_ONE", "E2E_CMUX_TUI_PANE_TWO"]) {
      harness.e2e.proxy.mock.prependFixture({
        match: { userMessage: text, sequenceIndex: 0 },
        response: { content: `${text}_OK` },
      })
    }
    await Promise.all([
      prompt(harness.e2e, first, "E2E_CMUX_TUI_PANE_ONE"),
      prompt(harness.e2e, second, "E2E_CMUX_TUI_PANE_TWO"),
    ])
    await waitForNotification(harness.log, "Cmux-TuiPane-One", "first TUI pane notification was not posted")
    await waitForNotification(harness.log, "Cmux-TuiPane-Two", "second TUI pane notification was not posted")
    const firstTarget = (await notificationsFor(harness.log, "Cmux-TuiPane-One"))[0]
    const secondTarget = (await notificationsFor(harness.log, "Cmux-TuiPane-Two"))[0]
    expect(firstTarget).toMatchObject({ "--workspace": "workspace-shared", "--surface": "surface-pane-1" })
    expect(secondTarget).toMatchObject({ "--workspace": "workspace-shared", "--surface": "surface-pane-2" })
  } finally {
    await harness.close()
  }
})

test.serial("a TUI that only visited a session cannot steal it from the one displaying it", async () => {
  const harness = await createHarness()
  try {
    await waitForRpc(harness.e2e)
    const sessionID = await createSession(harness.e2e, "Cmux-TuiCurrent-E2E")
    const current = async () =>
      (await rpc<{ targets: Array<{ sessionID: string; workspace: string; surface?: string; current: boolean }> }>(
        harness.e2e,
        "status",
        {},
      )).targets.find((entry) => entry.sessionID === sessionID)

    // pid 1 is alive but is not this process, standing in for the other TUI.
    await rpc(harness.e2e, "register", {
      sessionID,
      workspace: "workspace-owner",
      surface: "surface-owner",
      pid: 1,
      current: true,
    })
    await rpc(harness.e2e, "register", {
      sessionID,
      workspace: "workspace-visitor",
      surface: "surface-visitor",
      pid: process.pid,
      current: false,
    })
    expect(await current()).toMatchObject({ workspace: "workspace-owner", surface: "surface-owner" })

    await rpc(harness.e2e, "register", {
      sessionID,
      workspace: "workspace-visitor",
      surface: "surface-visitor",
      pid: process.pid,
      current: true,
    })
    expect(await current()).toMatchObject({ workspace: "workspace-visitor", surface: "surface-visitor" })

    // The owner switched away and now only refreshes as a visitor; the displaying TUI keeps it.
    await rpc(harness.e2e, "register", {
      sessionID,
      workspace: "workspace-owner",
      surface: "surface-owner",
      pid: 1,
      current: false,
    })
    expect(await current()).toMatchObject({ workspace: "workspace-visitor", surface: "surface-visitor" })
  } finally {
    await harness.close()
  }
})

test.serial("keeps every session one TUI showed on its surface", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
  })
  try {
    await clearNotifications(harness.log)
    const first = await createSession(harness.e2e, "Cmux-TuiTabs-One")
    const second = await createSession(harness.e2e, "Cmux-TuiTabs-Two")
    await waitForRpc(harness.e2e)
    await writeMapping(harness, {
      [first]: { workspace: "workspace-current", surface: "surface-current" },
      [second]: { workspace: "workspace-current", surface: "surface-current" },
    })
    await rpc(harness.e2e, "register", {
      sessionID: first,
      workspace: "workspace-tabs",
      surface: "surface-tabs",
      pid: process.pid,
    })
    await rpc(harness.e2e, "register", {
      sessionID: second,
      workspace: "workspace-tabs",
      surface: "surface-tabs",
      pid: process.pid,
    })
    for (const text of ["E2E_CMUX_TUI_TABS_ONE", "E2E_CMUX_TUI_TABS_TWO"]) {
      harness.e2e.proxy.mock.prependFixture({
        match: { userMessage: text, sequenceIndex: 0 },
        response: { content: `${text}_OK` },
      })
    }
    await Promise.all([
      prompt(harness.e2e, first, "E2E_CMUX_TUI_TABS_ONE"),
      prompt(harness.e2e, second, "E2E_CMUX_TUI_TABS_TWO"),
    ])
    await waitForNotification(harness.log, "Cmux-TuiTabs-One", "first tab notification was not posted")
    await waitForNotification(harness.log, "Cmux-TuiTabs-Two", "second tab notification was not posted")
    expect((await notificationsFor(harness.log, "Cmux-TuiTabs-One"))[0]).toMatchObject({
      "--workspace": "workspace-tabs",
      "--surface": "surface-tabs",
    })
    expect((await notificationsFor(harness.log, "Cmux-TuiTabs-Two"))[0]).toMatchObject({
      "--workspace": "workspace-tabs",
      "--surface": "surface-tabs",
    })
  } finally {
    await harness.close()
  }
})

test.serial("falls back to another session's tab in the same project across worktrees", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-server", CMUX_SURFACE_ID: "surface-server" },
    beforeStart: async ({ root }) => {
      const workspace = path.join(root, "workspace")
      const run = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: workspace, stdout: "pipe", stderr: "pipe" })
        if (result.exitCode !== 0) throw new Error(result.stderr.toString())
      }
      run("init", "-q", ".")
      run("config", "user.email", "e2e@example.com")
      run("config", "user.name", "e2e")
      await writeFile(path.join(workspace, "README.md"), "e2e\n")
      run("add", "README.md")
      run("commit", "-qm", "init")
      run("worktree", "add", "-q", path.join(root, "worktree"), "-b", "feature")
    },
  })
  const worktree = path.join(harness.e2e.root, "worktree")
  try {
    await clearNotifications(harness.log)
    const main = await createSession(harness.e2e, "Cmux-Sibling-Main")
    const sibling = await createSessionAt(harness.e2e, worktree, "Cmux-Sibling-Worktree")
    await waitForRpc(harness.e2e)
    // Touching the worktree Session loads that location's plugin instance.
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SIBLING_PRIME", sequenceIndex: 0 },
      response: { content: "PRIME_OK" },
    })
    await prompt(harness.e2e, sibling, "E2E_CMUX_SIBLING_PRIME")
    // `cmux current` maps the notified session elsewhere; the same-project tab must win.
    await writeMapping(harness, {
      [main]: { workspace: "workspace-current", surface: "surface-current" },
    })
    const registered = await rpcAt<{ registered: boolean }>(
      harness.e2e,
      "register",
      {
        sessionID: sibling,
        workspace: "workspace-sibling",
        surface: "surface-sibling",
        pid: process.pid,
        current: true,
      },
      worktree,
    )
    expect(registered.registered).toBe(true)

    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SIBLING", sequenceIndex: 0 },
      response: { content: "SIBLING_OK" },
    })
    await prompt(harness.e2e, main, "E2E_CMUX_SIBLING")
    await waitForNotification(harness.log, "Cmux-Sibling-Main", "the sibling-worktree notification was not posted")
    expect((await notificationsFor(harness.log, "Cmux-Sibling-Main"))[0]).toMatchObject({
      "--workspace": "workspace-sibling",
      "--surface": "surface-sibling",
    })
  } finally {
    await harness.close()
  }
})

test.serial("clearing a TUI target falls back to cmux current", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
    pluginOptions: { target: "surface" },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-TuiClear-E2E")
    await waitForRpc(harness.e2e)
    await writeMapping(harness, {
      [sessionID]: { workspace: "workspace-current", surface: "surface-current" },
    })
    await rpc(harness.e2e, "register", { sessionID, workspace: "workspace-tui", surface: "surface-tui", pid: process.pid })
    const cleared = await rpc<{ cleared: boolean }>(harness.e2e, "clear", { sessionID })
    expect(cleared.cleared).toBe(true)
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_TUI_CLEAR", sequenceIndex: 0 },
      response: { content: "TUI_CLEAR_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_TUI_CLEAR")
    await waitForNotification(harness.log, "Cmux-TuiClear-E2E", "fallback notification was not posted")
    const notification = (await notificationsFor(harness.log, "Cmux-TuiClear-E2E"))[0]
    expect(notification?.["--workspace"]).toBe("workspace-current")
    expect(notification?.["--surface"]).toBe("surface-current")
  } finally {
    await harness.close()
  }
})

test.serial("rejects a TUI target for a session outside the plugin directory", async () => {
  const harness = await createHarness({
    env: { CMUX_WORKSPACE_ID: "workspace-first", CMUX_SURFACE_ID: "surface-first" },
  })
  const foreignDirectory = await mkdtemp(path.join(os.tmpdir(), "cmux-notify-foreign-"))
  try {
    await waitForRpc(harness.e2e)
    const foreign = await api<{ data: { id: string } }>(harness.e2e, "/api/session", {
      title: "Cmux-Foreign-E2E",
      agent: "cmux-child",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: foreignDirectory },
    })
    await expect(
      rpc(harness.e2e, "register", {
        sessionID: foreign.data.id,
        workspace: "workspace-foreign",
        surface: "surface-foreign",
        pid: process.pid,
      }),
    ).rejects.toThrow(/not in this directory/)
    const status = await rpc<{ targets: Array<{ sessionID: string }> }>(harness.e2e, "status", {})
    expect(status.targets.map((entry) => entry.sessionID)).not.toContain(foreign.data.id)
  } finally {
    await rm(foreignDirectory, { recursive: true, force: true })
    await harness.close()
  }
})

test.serial("does not post outside cmux when no target is known", async () => {
  const harness = await createHarness()
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Outside-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_OUTSIDE", sequenceIndex: 0 },
      response: { content: "OUTSIDE_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_OUTSIDE")
    await waitFor(() => settled(harness.e2e, sessionID), "outside turn did not settle")
    expect(await readNotifications(harness.log)).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("does not notify for a session muted in metadata", async () => {
  const harness = lease(shared)
  const created = await api<{ data: { id: string } }>(harness.e2e, "/api/session", {
    title: "Cmux-Muted-E2E",
    agent: "compaction-e2e",
    model: { providerID: "openai", id: "gpt-5.6-luna" },
    location: { directory: harness.e2e.workspace },
    metadata: { cmuxNotify: "muted" },
  })
  const sessionID = created.data.id
  harness.e2e.proxy.mock.prependFixture({
    match: { userMessage: "E2E_CMUX_MUTED", sequenceIndex: 0 },
    response: { content: "MUTED_OK" },
  })
  await prompt(harness.e2e, sessionID, "E2E_CMUX_MUTED")
  await waitFor(() => settled(harness.e2e, sessionID), "muted turn did not settle")
  const entries = (await readNotifications(harness.log)).filter((entry) => entry["--subtitle"] === "Cmux-Muted-E2E")
  expect(entries).toHaveLength(0)
})
