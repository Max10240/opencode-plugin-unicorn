import { beforeEach, expect, test } from "bun:test"
import { registerSendMessageControl } from "../src/control.js"
import { resetSessionDirectoryForTests, rememberCreatedSession, acquireSessionDirectory, listOnlineSessionsAcrossContexts, listRootSessionsSnapshot } from "../src/session-directory.js"

beforeEach(() => resetSessionDirectoryForTests())

type Recorded = Record<string, (raw: any, request?: any) => Promise<any>>

function makeHarness(options: { sendOk?: boolean; sendThrows?: boolean; createThrows?: boolean; removeThrows?: boolean; updateThrows?: boolean } = {}) {
  let sequence = 0
  let nextTime = 10_000
  const calls = { create: [] as any[], update: [] as any[], remove: [] as any[], tool: [] as any[] }
  const sessions = new Map<string, any>()
  const handlers: Recorded = {}
  const tool = {
    name: "send_message_across_sessions",
    async execute(input: any, toolContext: any) {
      calls.tool.push({ input, toolContext })
      if (options.sendThrows) throw new Error("transport down")
      if (options.sendOk === false) return { content: "Message delivery failed; target session unavailable.", metadata: { sent: false } }
      return { content: "Message sent.", metadata: { sent: true, target_session_id: input.target_session_id, length: String(input.message).length } }
    },
  }
  const context = {
    event: { subscribe: async function* () {} },
    storage: { scan: async () => ({ entries: [] }), set: async () => {}, remove: async () => {} },
    session: {
      async list() { return { data: [...sessions.values()], cursor: { next: undefined } } },
      async create(payload: any) {
        calls.create.push(payload)
        if (options.createThrows) throw new Error("directory missing")
        const id = `ses_new_${++sequence}`
        const now = nextTime++
        const info = { id, title: payload.title, location: payload.location, model: payload.model, time: { created: now, updated: now } }
        sessions.set(id, info)
        return info
      },
      async update(payload: any) {
        calls.update.push(payload)
        if (options.updateThrows) throw new Error("rename rejected")
        const info = sessions.get(payload.sessionID)
        if (!info) throw new Error("not found")
        info.title = payload.title
        info.time.updated = nextTime++
      },
      async remove(payload: any) {
        calls.remove.push(payload)
        if (options.removeThrows) throw new Error("delete rejected")
        if (!sessions.delete(payload.sessionID)) throw new Error("not found")
      },
    },
    tool: { async list() { return [tool] } },
    rpc: {
      async register(_definition: any, registered: Recorded) {
        Object.assign(handlers, registered)
        return { dispose: async () => {} }
      },
    },
  }
  return { context, handlers, calls, sessions, tool }
}

async function setup(options: Parameters<typeof makeHarness>[0] = {}) {
  const harness = makeHarness(options)
  const control = await registerSendMessageControl(harness.context as any)
  return { ...harness, control: control! }
}

test("creates a real titled session with location/model, normalizes the title, and exposes it in the root snapshot", async () => {
  const { handlers, calls, control } = await setup()
  try {
    expect(await handlers.createSession({ dialog: "d1", title: "   ", directory: "/work/api" })).toMatchObject({ ok: false, error: "Title is required" })
    expect(calls.create).toHaveLength(0)

    const created = await handlers.createSession({
      dialog: "d1",
      title: "  Backend handoff  ",
      directory: "/work/api",
      model: { providerID: "anthropic", modelID: "sonnet", variant: "high" },
    })
    expect(created.ok).toBe(true)
    expect(created.session).toMatchObject({ title: "Backend handoff", directory: "/work/api", status: "idle" })
    expect(calls.create[0]).toEqual({
      title: "Backend handoff",
      location: { directory: "/work/api" },
      model: { providerID: "anthropic", id: "sonnet", variant: "high" },
    })

    const snapshot = await handlers.snapshot({})
    expect(snapshot.sessions.map((session: any) => session.id)).toEqual([created.session.id])
  } finally { await control.dispose() }
})

test("preserves long titles instead of silently truncating user input", async () => {
  const { handlers, control } = await setup()
  try {
    const longTitle = "Long — " + "x".repeat(900) + " — end"
    const created = await handlers.createSession({ dialog: "d1", title: longTitle, directory: "/work/api" })
    expect(created.ok).toBe(true)
    expect(created.session.title).toBe(longTitle)
    const renamed = "Rename — " + "y".repeat(900)
    expect(await handlers.renameSession({ dialog: "d1", sessionID: created.session.id, title: renamed })).toEqual({ ok: true, title: renamed })
  } finally { await control.dispose() }
})

test("create failures do not populate the directory", async () => {
  const { handlers, control } = await setup({ createThrows: true })
  try {
    const created = await handlers.createSession({ dialog: "d1", title: "Title", directory: "/missing" })
    expect(created).toMatchObject({ ok: false, error: "directory missing" })
    expect((await handlers.snapshot({})).sessions).toHaveLength(0)
  } finally { await control.dispose() }
})

test("only NEW sessions of the owning dialog can be renamed, and renaming keeps them in the directory", async () => {
  const { handlers, calls, control } = await setup()
  try {
    rememberCreatedSession({ id: "ses_old", title: "Old", directory: "/work/old", status: "idle", createdAt: 1, updatedAt: 1 })
    expect(await handlers.renameSession({ dialog: "d1", sessionID: "ses_old", title: "Nope" })).toMatchObject({ ok: false })
    expect(calls.update).toHaveLength(0)

    const created = await handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    const id = created.session.id
    expect(await handlers.renameSession({ dialog: "other", sessionID: id, title: "Stolen" })).toMatchObject({ ok: false })
    expect((await handlers.renameSession({ dialog: "d1", sessionID: id, title: "   " })).ok).toBe(false)
    expect(calls.update).toHaveLength(0)

    expect(await handlers.renameSession({ dialog: "d1", sessionID: id, title: "  Named API  " })).toEqual({ ok: true, title: "Named API" })
    expect(calls.update).toEqual([{ sessionID: id, title: "Named API" }])
    expect((await handlers.snapshot({})).sessions.find((session: any) => session.id === id)?.title).toBe("Named API")
  } finally { await control.dispose() }
})

test("rename failures leave the session unchanged", async () => {
  const { handlers, control } = await setup({ updateThrows: true })
  try {
    const created = await handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    expect(await handlers.renameSession({ dialog: "d1", sessionID: created.session.id, title: "Changed" })).toMatchObject({ ok: false, error: "rename rejected" })
    expect((await handlers.snapshot({})).sessions[0].title).toBe("Draft")
  } finally { await control.dispose() }
})

test("delete removes only NEW sessions owned by that dialog; failures keep the row", async () => {
  const { handlers, calls, control } = await setup()
  try {
    rememberCreatedSession({ id: "ses_old", title: "Old", directory: "/work/old", status: "idle", createdAt: 1, updatedAt: 1 })
    const created = await handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    const id = created.session.id
    expect((await handlers.removeSession({ dialog: "other", sessionID: id })).ok).toBe(false)
    expect((await handlers.removeSession({ dialog: "d1", sessionID: "ses_old" })).ok).toBe(false)
    expect(calls.remove).toHaveLength(0)
    expect(await handlers.removeSession({ dialog: "d1", sessionID: id })).toEqual({ ok: true })
    expect(calls.remove).toEqual([{ sessionID: id }])
    expect((await handlers.snapshot({})).sessions.map((session: any) => session.id)).toEqual(["ses_old"])
    expect((await handlers.removeSession({ dialog: "d1", sessionID: id })).ok).toBe(false)
  } finally { await control.dispose() }
})

test("delete failure leaves the new session in the directory", async () => {
  const { handlers, control } = await setup({ removeThrows: true })
  try {
    const created = await handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    expect(await handlers.removeSession({ dialog: "d1", sessionID: created.session.id })).toMatchObject({ ok: false, error: "delete rejected" })
    expect((await handlers.snapshot({})).sessions).toHaveLength(1)
  } finally { await control.dispose() }
})

test("send calls the existing registered tool once with steer/no reply and releases the new status only after success", async () => {
  const harness = await setup()
  try {
    const created = await harness.handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    const id = created.session.id
    expect(await harness.handlers.sendMessage({ dialog: "d1", senderID: "ses_origin", targetID: id, message: "hello across" })).toEqual({ ok: true })
    expect(harness.calls.tool).toHaveLength(1)
    expect(harness.calls.tool[0].input).toEqual({ target_session_id: id, message: "hello across", need_reply: false, delivery: "steer" })
    expect(harness.calls.tool[0].toolContext.sessionID).toBe("ses_origin")
    // Sent NEW sessions still exist as ordinary sessions, but can no longer be renamed or deleted from this dialog.
    expect((await harness.handlers.snapshot({})).sessions.map((session: any) => session.id)).toEqual([id])
    expect((await harness.handlers.renameSession({ dialog: "d1", sessionID: id, title: "After send" })).ok).toBe(false)
    expect((await harness.handlers.removeSession({ dialog: "d1", sessionID: id })).ok).toBe(false)
    expect(harness.calls.update).toHaveLength(0)
    expect(harness.calls.remove).toHaveLength(0)
  } finally { await harness.control.dispose() }
})

test("failed send keeps the new session renameable, deletable, and retryable", async () => {
  const harness = await setup({ sendOk: false })
  try {
    const created = await harness.handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    const id = created.session.id
    const result = await harness.handlers.sendMessage({ dialog: "d1", senderID: "ses_origin", targetID: id, message: "hello" })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Message delivery failed")
    expect(await harness.handlers.renameSession({ dialog: "d1", sessionID: id, title: "Still New" })).toEqual({ ok: true, title: "Still New" })
    expect(await harness.handlers.removeSession({ dialog: "d1", sessionID: id })).toEqual({ ok: true })
  } finally { await harness.control.dispose() }
})

test("send failures from thrown errors and empty messages are reported without releasing the session", async () => {
  const thrown = await setup({ sendThrows: true })
  try {
    const created = await thrown.handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    expect(await thrown.handlers.sendMessage({ dialog: "d1", senderID: "ses_origin", targetID: created.session.id, message: "hello" })).toMatchObject({ ok: false, error: "transport down" })
    expect(await thrown.handlers.sendMessage({ dialog: "d1", senderID: "ses_origin", targetID: created.session.id, message: "   " })).toMatchObject({ ok: false })
    expect(thrown.calls.tool).toHaveLength(1)
    expect((await thrown.handlers.renameSession({ dialog: "d1", sessionID: created.session.id, title: "Still renameable" })).ok).toBe(true)
  } finally { await thrown.control.dispose() }
})

test("releasing a dialog clears ownership so stale IDs cannot be managed later", async () => {
  const { handlers, calls, control } = await setup()
  try {
    const created = await handlers.createSession({ dialog: "d1", title: "Draft", directory: "/work/api" })
    expect(await handlers.releaseDialog({ dialog: "d1" })).toEqual({ ok: true })
    expect((await handlers.renameSession({ dialog: "d1", sessionID: created.session.id, title: "Late" })).ok).toBe(false)
    expect((await handlers.removeSession({ dialog: "d1", sessionID: created.session.id })).ok).toBe(false)
    expect(calls.update).toHaveLength(0)
    expect(calls.remove).toHaveLength(0)
    expect((await handlers.snapshot({})).sessions).toHaveLength(1)
  } finally { await control.dispose() }
})

test("root snapshot omits subagent children while the existing peer directory keeps its original contract", async () => {
  const entries = [
    { key: "online-sessions/ses_root", value: { id: "ses_root", title: "Root", directory: "/work/root", status: "idle", createdAt: 1, updatedAt: 10 } },
    { key: "online-sessions/ses_child", value: { id: "ses_child", parentID: "ses_root", title: "Child agent", directory: "/work/root", status: "idle", createdAt: 2, updatedAt: 11 } },
  ]
  const context: any = {
    event: { subscribe: async function* () {} },
    storage: { scan: async () => ({ entries }), set: async () => {}, remove: async () => {} },
  }
  const release = acquireSessionDirectory(context)
  try {
    const all = await listOnlineSessionsAcrossContexts(context)
    expect(all.map((session) => session.id)).toEqual(["ses_child", "ses_root"])
    expect((await listRootSessionsSnapshot(context)).map((session) => session.id)).toEqual(["ses_root"])
  } finally { release() }
})
