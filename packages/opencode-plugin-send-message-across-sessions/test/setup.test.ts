import { waitUntil, yieldTask } from "../../../test/support/wait.js"
import { beforeEach, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { registerSendMessageSenderResolver } from "../src/protocol.js"
import { MESSAGE_PREFIX, MESSAGE_SUFFIX, REPLY_REQUEST, SEND_TOOL_DESCRIPTION, setupSendMessageAcrossSessions } from "../src/setup.js"
import { acquireSessionDirectory, listOnlineSessions, listOnlineSessionsAcrossContexts, resetSessionDirectoryForTests } from "../src/session-directory.js"

beforeEach(() => resetSessionDirectoryForTests())

const TARGET_ID = "ses_target"
const SENDER_ID = "ses_sender"

const targetRecord = {
  id: TARGET_ID,
  title: "target",
  directory: "/tmp/target",
  status: "idle" as const,
  createdAt: 1,
  updatedAt: 2,
}

async function setup(
  prompt: (input: Record<string, unknown>) => Promise<void>,
  scan?: () => Promise<any>,
  list?: () => Promise<any>,
  options?: Readonly<Record<string, unknown>>,
) {
  const registered = new Map<string, Info>()
  const removed: string[] = []
  const context = {
    options: options ?? {},
    event: { subscribe: async function* () {} },
    session: { prompt, ...(list === undefined ? {} : { list }) },
    storage: {
      scan: scan ?? (async () => ({ entries: [{ key: `online-sessions/${TARGET_ID}`, value: targetRecord }] })),
      set: async () => {},
      remove: async () => {},
    },
    tool: {
      transform: async (callback: (editor: ToolEditor) => void) => {
        callback({
          add: (tool: Info) => registered.set(tool.name, tool),
          remove: (id: string) => removed.push(id),
        } as unknown as ToolEditor)
        return { dispose: async () => {} }
      },
    },
  } as unknown as Parameters<typeof setupSendMessageAcrossSessions>[0]
  const cleanup = await setupSendMessageAcrossSessions(context)
  return { registered, removed, cleanup }
}

function send(registered: Map<string, Info>, input: Record<string, unknown>) {
  const tool = registered.get("send_message_across_sessions")!
  return tool.execute(input, { sessionID: SENDER_ID, progress: async () => {} } as unknown as ToolContext) as Promise<any>
}

test("removes overlapping official cross-session tools by default", async () => {
  const { registered, removed, cleanup } = await setup(async () => {})
  try {
    expect(removed).toEqual(["opencode_session_create", "opencode_session_prompt"])
    expect([...registered.keys()]).toEqual(["send_message_across_sessions", "list_online_sessions"])
  } finally { await cleanup() }
})

test("official cross-session removal can be disabled and additional tools can be targeted safely", async () => {
  const kept = await setup(async () => {}, undefined, undefined, { disableOfficialCrossSessionTools: false })
  try {
    expect(kept.removed).toEqual([])
  } finally { await kept.cleanup() }

  const custom = await setup(async () => {}, undefined, undefined, {
    disabledTools: ["mcp_session_search", "other.plugin.tool", "send_message_across_sessions", "list_online_sessions", "  ", 42],
  })
  try {
    expect(custom.removed).toEqual([
      "opencode_session_create",
      "opencode_session_prompt",
      "mcp_session_search",
      "other_plugin_tool",
    ])
  } finally { await custom.cleanup() }
})

test("uses steer delivery by default and supports an explicit queue", async () => {
  const prompts: Array<Record<string, unknown>> = []
  const { registered, cleanup } = await setup(async (input) => {
    prompts.push(input)
  })
  try {
    const sendTool = registered.get("send_message_across_sessions")!
    expect(sendTool.description).toBe(SEND_TOOL_DESCRIPTION)
    expect(sendTool.description).toContain("cross-session")
    expect(sendTool.description).toContain("subagents")
    expect(sendTool.description).toContain("reply request")

    const schema = sendTool.input as any
    expect(schema.properties.delivery).toMatchObject({ type: "string", enum: ["steer", "queue"] })
    expect(schema.properties.delivery.description).toContain('"steer" (default)')
    expect(schema.properties.target_session_id.description).toContain("omit")
    expect(schema.properties.need_reply).toMatchObject({ type: "boolean", description: "Whether the target session should reply." })
    expect(Object.keys(schema.properties).sort()).toEqual(["delivery", "message", "need_reply", "target_session_id"])
    expect(schema.required).toEqual(["message", "need_reply"])
    expect(schema.additionalProperties).toBe(false)

    const defaultResult = await send(registered, { target_session_id: TARGET_ID, message: "default", need_reply: false })
    expect(prompts[0]).toMatchObject({ sessionID: TARGET_ID, delivery: "steer" })
    expect(prompts[0]?.text).toBe(`${MESSAGE_PREFIX} <${SENDER_ID}>${MESSAGE_SUFFIX}: default`)
    expect(defaultResult.metadata).toMatchObject({ sent: true, delivery: "steer" })

    await send(registered, { target_session_id: TARGET_ID, message: "queued", need_reply: true, delivery: "queue" })
    expect(prompts[1]).toMatchObject({ sessionID: TARGET_ID, delivery: "queue" })
    expect(prompts[1]?.text).toBe(`${MESSAGE_PREFIX} <${SENDER_ID}>${MESSAGE_SUFFIX}: queued${REPLY_REQUEST}`)
    expect(prompts[1]?.text).toContain("\n\n---\n")
    expect(prompts[1]?.text).toContain("send_message_across_sessions")
    expect(prompts[1]?.text).toContain("target_session_id")
    expect(prompts[1]?.text).toContain("need_reply")
  } finally {
    await cleanup()
  }
})

test("reports a failed send without claiming the message was delivered", async () => {
  const { registered, cleanup } = await setup(async () => {
    throw new Error("target offline")
  })
  try {
    const result = await send(registered, { target_session_id: TARGET_ID, message: "hello", need_reply: false })
    expect(result.content).toContain("Message delivery failed")
    expect(result.metadata).toMatchObject({ sent: false, error: "target offline" })
  } finally {
    await cleanup()
  }
})

test("a registered sender mapping applies only to the actual caller and ignores model input", async () => {
  const prompts: Array<Record<string, unknown>> = []
  const { registered, cleanup } = await setup(async (input) => {
    prompts.push(input)
  })
  const unregister = registerSendMessageSenderResolver((sessionID) =>
    sessionID === SENDER_ID ? { status: "resolved", senderSessionID: "ses_brain" } : undefined
  )
  try {
    const result = await send(registered, {
      target_session_id: TARGET_ID,
      message: "from body",
      need_reply: true,
      sender: "ses_forged",
    })
    expect(prompts[0]).toMatchObject({ sessionID: TARGET_ID, delivery: "steer" })
    expect(prompts[0]?.text).toBe(`${MESSAGE_PREFIX} <ses_brain>${MESSAGE_SUFFIX}: from body${REPLY_REQUEST}`)
    expect(result.metadata).toMatchObject({ sent: true, target_session_id: TARGET_ID, delivery: "steer" })
    expect(result.metadata.text).toContain("<ses_brain>")
    expect(result.metadata.text).not.toContain("ses_forged")

    // An ordinary caller keeps its own identity and also keeps actual-caller target validation.
    const tool = registered.get("send_message_across_sessions")!
    const ordinary = await tool.execute(
      { target_session_id: TARGET_ID, message: "ordinary", need_reply: false, sender: "ses_brain" },
      { sessionID: "ses_other", progress: async () => {} } as unknown as ToolContext,
    ) as any
    expect(prompts[1]?.text).toBe(`${MESSAGE_PREFIX} <ses_other>${MESSAGE_SUFFIX}: ordinary`)
    expect(ordinary.metadata.text).toContain("<ses_other>")
    expect(ordinary.metadata.text).not.toContain("ses_brain")

    const self = await send(registered, { target_session_id: SENDER_ID, message: "self", need_reply: false })
    expect(self.metadata.sent).toBe(false)
    expect(prompts).toHaveLength(2)
  } finally {
    unregister()
    await cleanup()
  }
})

test("resolved senders keep failure results with the actual caller and fall back after unregister", async () => {
  const prompts: Array<Record<string, unknown>> = []
  let shouldFail = true
  const { registered, cleanup } = await setup(async (input) => {
    if (shouldFail) throw new Error("target offline")
    prompts.push(input)
  })
  const unregister = registerSendMessageSenderResolver((sessionID) =>
    sessionID === SENDER_ID ? { status: "resolved", senderSessionID: "ses_brain" } : undefined
  )
  try {
    const failed = await send(registered, { target_session_id: TARGET_ID, message: "hello", need_reply: false })
    expect(failed.content).toContain("Message delivery failed")
    expect(failed.metadata).toMatchObject({ sent: false, error: "target offline" })

    shouldFail = false
    unregister()
    unregister()
    const fallback = await send(registered, { target_session_id: TARGET_ID, message: "fallback", need_reply: false })
    expect(prompts[0]?.text).toBe(`${MESSAGE_PREFIX} <${SENDER_ID}>${MESSAGE_SUFFIX}: fallback`)
    expect(fallback.metadata.sent).toBe(true)
  } finally {
    unregister()
    await cleanup()
  }
})

test("blocked bindings fail closed while unrelated resolver errors do not affect other callers", async () => {
  const prompts: Array<Record<string, unknown>> = []
  const { registered, cleanup } = await setup(async (input) => {
    prompts.push(input)
  })
  const unregisterThrowing = registerSendMessageSenderResolver(() => {
    throw new Error("unrelated resolver failure")
  })
  const unregisterBlocked = registerSendMessageSenderResolver((sessionID) =>
    sessionID === SENDER_ID ? { status: "blocked" } : undefined
  )
  try {
    const blocked = await send(registered, { target_session_id: TARGET_ID, message: "blocked", need_reply: false })
    expect(blocked.metadata).toEqual({ sent: false })
    expect(blocked.content).toContain("not sent")
    expect(JSON.stringify(blocked)).not.toContain(SENDER_ID)
    expect(prompts).toHaveLength(0)

    const tool = registered.get("send_message_across_sessions")!
    const ordinary = await tool.execute(
      { target_session_id: TARGET_ID, message: "ordinary", need_reply: false },
      { sessionID: "ses_other", progress: async () => {} } as unknown as ToolContext,
    ) as any
    expect(ordinary.metadata.sent).toBe(true)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.text).toBe(`${MESSAGE_PREFIX} <ses_other>${MESSAGE_SUFFIX}: ordinary`)
  } finally {
    unregisterBlocked()
    unregisterThrowing()
    await cleanup()
  }
})

test("unregistering during validation blocks instead of falling back to the Body identity", async () => {
  const prompts: Array<Record<string, unknown>> = []
  const { registered, cleanup } = await setup(async (input) => {
    prompts.push(input)
  })
  let release!: () => void
  let resolveStarted!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { resolveStarted = resolve })
  const unregister = registerSendMessageSenderResolver(async (sessionID) => {
    if (sessionID !== SENDER_ID) return undefined
    resolveStarted()
    await gate
    return { status: "resolved", senderSessionID: "ses_brain" }
  })
  try {
    const pending = send(registered, { target_session_id: TARGET_ID, message: "racing", need_reply: false })
    await started
    unregister()
    release()
    const result = await pending
    expect(result.metadata).toEqual({ sent: false })
    expect(JSON.stringify(result)).not.toContain(SENDER_ID)
    expect(prompts).toHaveLength(0)
  } finally {
    unregister()
    release()
    await cleanup()
  }
})

test("rejects sending to the current session", async () => {
  const prompts: Array<Record<string, unknown>> = []
  const { registered, cleanup } = await setup(async (input) => {
    prompts.push(input)
  })
  try {
    const result = await send(registered, { target_session_id: SENDER_ID, message: "hello", need_reply: false })
    expect(result.metadata).toMatchObject({ sent: false })
    expect(prompts).toHaveLength(0)
  } finally {
    await cleanup()
  }
})

test("lists only root peer sessions without changing explicit send delivery", async () => {
  const prompts: Array<Record<string, unknown>> = []
  const entries = [
    { key: `online-sessions/${TARGET_ID}`, value: { ...targetRecord, updatedAt: 2 } },
    { key: "online-sessions/ses_child", value: { ...targetRecord, id: "ses_child", parentID: TARGET_ID, title: "child agent", updatedAt: 3 } },
  ]
  const { registered, cleanup } = await setup(async (input) => { prompts.push(input) }, async () => ({ entries }))
  try {
    const list = registered.get("list_online_sessions")!
    const listed = await list.execute({}, { sessionID: SENDER_ID } as ToolContext) as any
    expect(listed.metadata.sessions.map((session: any) => session.id)).toEqual([TARGET_ID])
    expect(listed.metadata.total).toBe(1)
    expect(listed.content).not.toContain("child agent")

    // Explicit target delivery keeps its original contract: the root-only directory only changes listings.
    const child = await send(registered, { target_session_id: "ses_child", message: "hello child", need_reply: false })
    expect(child.metadata.sent).toBe(true)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.sessionID).toBe("ses_child")

    const root = await send(registered, { target_session_id: TARGET_ID, message: "hello peer", need_reply: false })
    expect(root.metadata.sent).toBe(true)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.sessionID).toBe(TARGET_ID)
  } finally { await cleanup() }
})

test("paginates the listed sessions and reports the total", async () => {
  const entries = Array.from({ length: 60 }, (_, index) => ({
    key: `online-sessions/ses_${index}`,
    value: { ...targetRecord, id: `ses_${index}`, title: `session ${index}`, updatedAt: index },
  }))
  const { registered, cleanup } = await setup(async () => {}, async () => ({ entries }))
  try {
    const list = registered.get("list_online_sessions")!
    const first = await list.execute({}, { sessionID: SENDER_ID } as ToolContext) as any
    expect(first.metadata.total).toBe(60)
    expect(first.metadata.offset).toBe(0)
    expect(first.metadata.next).toBe(20)
    expect(first.metadata.sessions).toHaveLength(20)
    expect(first.content).toContain("Showing 1-20 of 60.")
    expect(first.content).toContain("offset=20")

    const second = await list.execute({ offset: 50 }, { sessionID: SENDER_ID } as ToolContext) as any
    expect(second.metadata.total).toBe(60)
    expect(second.metadata.offset).toBe(50)
    expect(second.metadata.next).toBeNull()
    expect(second.metadata.sessions).toHaveLength(10)
    expect(second.content).toContain("Showing 51-60 of 60.")
  } finally {
    await cleanup()
  }
})

test("does not hang when storage scan stalls or repeats pagination", async () => {
  const stalled = {
    storage: { scan: () => new Promise(() => {}) },
  }
  const started = Date.now()
  const empty = await listOnlineSessionsAcrossContexts(stalled as never, undefined, 30)
  expect(Date.now() - started).toBeLessThan(1_000)
  expect(Array.isArray(empty)).toBe(true)

  resetSessionDirectoryForTests()
  let calls = 0
  const repeated = {
    storage: {
      scan: async () => {
        calls++
        return { entries: [{ key: "online-sessions/repeated", value: targetRecord }], next: "same" }
      },
    },
  }
  const listed = await listOnlineSessionsAcrossContexts(repeated as never, undefined, 100)
  expect(calls).toBeLessThanOrEqual(2)
  expect(listed.map((session) => session.id)).toContain(TARGET_ID)
})

test("uses session.list as the authoritative source and prunes stale storage", async () => {
  const live = {
    id: "ses_live",
    title: "Live",
    location: { directory: "/live" },
    time: { created: 1, updated: 10, busy: 9, idle: 8 },
  }
  const liveRecord = {
    id: "ses_live",
    title: "Live",
    directory: "/live",
    status: "idle" as const,
    createdAt: 1,
    updatedAt: 10,
  }
  const deadRecord = { ...targetRecord, id: "ses_dead", title: "Dead" }
  const removed: string[] = []
  const context = {
    session: { list: async () => ({ data: [live], cursor: {} }) },
    storage: {
      scan: async () => ({
        entries: [
          { key: "online-sessions/ses_live", value: liveRecord },
          { key: "online-sessions/ses_dead", value: deadRecord },
        ],
      }),
      remove: async (key: string) => { removed.push(key) },
    },
  }
  const listed = await listOnlineSessionsAcrossContexts(context as never, undefined, 100)
  expect(listed.map((session) => session.id)).toEqual(["ses_live"])
  expect(listed[0]?.status).toBe("running")
  await waitUntil(() => removed.includes("online-sessions/ses_dead"), "stale session was not pruned")
  expect(removed).toContain("online-sessions/ses_dead")
})

test("the list tool reads the event directory without querying session.list during execute", async () => {
  let listCalls = 0
  const list = async () => {
    listCalls++
    throw new Error("session database unavailable")
  }
  const { registered, cleanup } = await setup(async () => {}, undefined, list)
  try {
    await yieldTask()
    const before = listCalls
    const tool = registered.get("list_online_sessions")!
    const result = await tool.execute({}, { sessionID: SENDER_ID } as ToolContext) as any
    expect(result.metadata.sessions.map((session: any) => session.id)).toContain(TARGET_ID)
    expect(listCalls).toBe(before)
  } finally {
    await cleanup()
  }
})

test("a stalled session.list cannot block the list tool", async () => {
  const list = () => new Promise<never>(() => {})
  const { registered, cleanup } = await setup(async () => {}, undefined, list)
  try {
    const started = Date.now()
    const tool = registered.get("list_online_sessions")!
    const result = await tool.execute({}, { sessionID: SENDER_ID } as ToolContext) as any
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(result.metadata.sessions.map((session: any) => session.id)).toContain(TARGET_ID)
  } finally {
    await cleanup()
  }
})

test("a deletion in one location is not resurrected by another location's seed", async () => {
  const channel = () => {
    const queue: any[] = []
    let wake: (() => void) | undefined
    return {
      push(event: any) {
        queue.push(event)
        wake?.()
      },
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        while (!signal.aborted) {
          if (queue.length > 0) {
            yield queue.shift()
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      },
    }
  }
  const make = (directory: string, sessionID: string) => {
    const events = channel()
    return {
      events,
      context: {
        location: { directory },
        event: { subscribe: events.subscribe },
        storage: {
          scan: async () => ({ entries: [] }),
          set: async () => {},
          remove: async () => {},
        },
      },
    }
  }
  const a = make("/a", "ses_a")
  const b = make("/b", "ses_b")
  const releaseA = acquireSessionDirectory(a.context as never)
  const releaseB = acquireSessionDirectory(b.context as never)
  a.events.push({ type: "session.created", created: 10, data: { sessionID: "ses_a", location: { directory: "/a" } } })
  b.events.push({ type: "session.created", created: 10, data: { sessionID: "ses_b", location: { directory: "/b" } } })
  await waitUntil(() => listOnlineSessions().length === 2, "both locations were not listed")

  b.events.push({ type: "session.deleted", created: 20, data: { sessionID: "ses_b" } })
  await waitUntil(() => !listOnlineSessions().some((session) => session.id === "ses_b"), "deleted location B session stayed visible")
  expect(listOnlineSessions().map((session) => session.id)).toEqual(["ses_a"])
  releaseA()
  releaseB()
})

test("each location keeps its own watcher and teardown leaves the others live", async () => {
  const context = (directory: string, sessionID: string) => ({
    location: { directory },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        yield {
          type: "session.created",
          created: 10,
          data: { sessionID, title: sessionID, location: { directory } },
        }
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      },
    },
    storage: {
      scan: async () => ({ entries: [] }),
      set: async () => {},
      remove: async () => {},
    },
  })

  const releaseA = acquireSessionDirectory(context("/a", "ses_a") as never)
  const releaseB = acquireSessionDirectory(context("/b", "ses_b") as never)
  await waitUntil(() => listOnlineSessions().some((session) => session.id === "ses_a"), "location A session was not recorded")
  await waitUntil(() => listOnlineSessions().some((session) => session.id === "ses_b"), "location B session was not recorded")
  expect(listOnlineSessions().map((session) => session.id).sort()).toEqual(["ses_a", "ses_b"])

  releaseA()
  // Sessions are server-side and remain online after one location unloads; B must stay live.
  await waitUntil(() => listOnlineSessions().some((session) => session.id === "ses_b"), "location B disappeared after A unloaded")
  expect(listOnlineSessions().map((session) => session.id)).toContain("ses_b")

  releaseB()
  expect(listOnlineSessions()).toEqual([])
})

test("compacts long titles and directories and strips control characters", async () => {
  const title = "first\u0000line\n" + "x".repeat(500)
  const directory = "/tmp/" + "y".repeat(300)
  const scan = async () => ({
    entries: [{
      key: "online-sessions/ses_long",
      value: { ...targetRecord, id: "ses_long", title, directory, updatedAt: 9 },
    }],
  })
  const { registered, cleanup } = await setup(async () => {}, scan)
  try {
    const tool = registered.get("list_online_sessions")!
    const result = await tool.execute({}, { sessionID: SENDER_ID } as ToolContext) as any
    const item = result.metadata.sessions.find((session: any) => session.id === "ses_long")
    expect(item.title.length).toBeLessThanOrEqual(80)
    expect(item.directory.length).toBeLessThanOrEqual(120)
    expect(item.title).not.toContain("\n")
    expect(item.title).not.toContain("\u0000")
    expect(result.content.length).toBeLessThan(20_000)
    expect(result.content).not.toContain("x".repeat(200))
  } finally {
    await cleanup()
  }
})
