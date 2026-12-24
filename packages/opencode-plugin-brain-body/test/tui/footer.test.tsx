/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender } from "@opentui/solid"
import { Show, createComponent, createSignal, onMount, type JSX } from "solid-js"
import { SPINNER_FRAMES, SPINNER_INTERVAL_MS, ACTIVITY_GLYPHS, textColumns } from "../../src/footer-state.js"
import { setupBrainBodyTui } from "../../src/tui.js"

type SlotClaim = { append: string; render: (input: { sessionID: string }) => JSX.Element }
const THEME = {
  surface: () => ({ text: { muted: "#aaaaaa" } }),
  text: { muted: "#aaaaaa", feedback: { warning: { base: "#ffaa00" }, error: { base: "#ff0000" }, info: { base: "#00aaff" } } },
  hue: { accent: { 500: "#00aaff" } },
}
const MODEL = { providerID: "openai", modelID: "gpt-5.6-luna" }
const MODELS = [
  { id: "gpt-5.6-luna", providerID: "openai", name: "GPT-5.6 Luna" },
  { id: "gpt-5.6-sol", providerID: "openai", name: "GPT-5.6 Sol", variants: [{ id: "low" }, { id: "high" }] },
  { id: "deepseek-cn", providerID: "openai", name: "深寻超长模型名称 Flash 1214", variants: [{ id: "low" }, { id: "high" }] },
]
const DEFAULT_MODEL_STATE = { choice: null, lastChoice: null, bodyModel: { providerID: "openai", modelID: "gpt-5.6-luna" }, defaultModel: MODEL, staleRecoveredAt: null }

function viewFor(role: "brain" | "body" | "none", overrides: Record<string, any> = {}) {
  if (role === "none") return { role, brainSessionID: null, bodySessionID: null, hasBody: false, modelState: null, ...overrides }
  if (role === "body") return { role, brainSessionID: "brain-1", bodySessionID: "body-1", hasBody: true, modelState: null, ...overrides }
  return {
    role,
    brainSessionID: "brain-1",
    bodySessionID: "body-1",
    hasBody: true,
    modelState: { ...DEFAULT_MODEL_STATE, bodyModel: { providerID: "openai", modelID: "gpt-5.6-luna" } },
    ...overrides,
  }
}
function unboundBrain(brainID = "brain-1", modelState: any = DEFAULT_MODEL_STATE) {
  return { role: "brain", brainSessionID: brainID, bodySessionID: null, hasBody: false, modelState: { ...modelState, bodyModel: null } }
}

async function createFooterHarness(options: {
  width?: number
  height?: number
  initialSession?: string
  views?: Record<string, any>
  sessions?: Record<string, any>
  tabsEnabled?: boolean
  autoView?: boolean
  eventMode?: "listen" | "on" | "on-partial-fail"
  failViews?: number
} = {}) {
  const [sessionID, setSessionID] = createSignal(options.initialSession ?? "brain-1")
  const [slot, setSlot] = createSignal<SlotClaim>()
  const [shown, setShown] = createSignal(true)
  const [sessions, setSessions] = createSignal<Record<string, any>>(
    options.sessions ?? {
      "brain-1": { id: "brain-1", agent: "brain", location: { directory: "/repo" }, outcome: "succeeded" },
      "body-1": { id: "body-1", agent: "build", location: { directory: "/repo" }, outcome: "succeeded" },
      "plain-1": { id: "plain-1", agent: "build", location: { directory: "/repo" }, outcome: "succeeded" },
    },
  )
  const [statuses, setStatuses] = createSignal<Record<string, "idle" | "running">>({})
  const [permissions, setPermissions] = createSignal<Record<string, any[]>>({})
  const [forms, setForms] = createSignal<Record<string, any[]>>({})
  const [pendings, setPendings] = createSignal<Record<string, any[]>>({})
  const [messages, setMessages] = createSignal<Record<string, any[]>>({})
  const [tabsEnabled, setTabsEnabled] = createSignal(options.tabsEnabled ?? true)
  const views: Record<string, any> = options.views ?? {
    "brain-1": viewFor("brain"),
    "body-1": viewFor("body"),
    "plain-1": viewFor("none"),
  }
  let autoView = options.autoView ?? true
  let failViews = options.failViews ?? 0
  let failModelState = 0
  let failSetModel = 0
  let holdModelState = false
  const rpcCalls: any[] = []
  const viewCalls: any[] = []
  const pendingViews: Array<{ input: any; resolve: (value: any) => void; reject: (reason: unknown) => void }> = []
  const pendingModelStates: Array<{ input: any; resolve: (value: any) => void; reject: (reason: unknown) => void }> = []
  const modelCalls: any[] = []
  const syncCalls: Record<string, number> = {}
  const syncFailures = new Set<string>()
  const syncEffects = new Map<string, () => void>()
  const toasts: any[] = []
  const dialogCalls: any[] = []
  const focusCalls: string[] = []
  const navigateCalls: any[] = []
  const listenHandlers = new Set<(entry: { details: any }) => void>()
  const onHandlers = new Map<string, Set<(event: any) => void>>()
  let onDisposed = 0
  let partialOnFailed = false
  let modelChoice = "openai/gpt-5.6-sol"
  let variantChoice: string | undefined = "high"
  let cleanup: (() => void) | undefined
  const clone = (value: any) => (value ? JSON.parse(JSON.stringify(value)) : value)
  const eventMode = options.eventMode ?? "listen"

  const mutateList = (setter: any) => (id: string, update: (items: any[]) => any[]) =>
    setter((previous: Record<string, any[]>) => ({ ...previous, [id]: update(previous[id] ?? []) }))
  const setPermission = mutateList(setPermissions)
  const setForm = mutateList(setForms)
  const setPending = mutateList(setPendings)

  const sync = (kind: string, id: string) => {
    const key = kind + ":" + id
    syncCalls[key] = (syncCalls[key] ?? 0) + 1
    if (syncFailures.has(key)) return Promise.reject(new Error(kind + " sync failed"))
    return Promise.resolve().then(() => {
      syncEffects.get(key)?.()
    })
  }

  const rpc = {
    async getSessionView(input: any, requestOptions?: unknown) {
      rpcCalls.push({ method: "getSessionView", input, requestOptions })
      viewCalls.push({ input, requestOptions })
      if (failViews > 0) {
        failViews -= 1
        throw new Error("view rpc failed")
      }
      if (autoView) return clone(views[input.sessionID] ?? viewFor("none"))
      return await new Promise((resolve, reject) => pendingViews.push({ input, resolve, reject }))
    },
    async getBodyModelState(input: any, requestOptions?: unknown) {
      rpcCalls.push({ method: "getBodyModelState", input, requestOptions })
      if (failModelState > 0) {
        failModelState -= 1
        throw new Error("model state failed")
      }
      const result = clone(views[input.sessionID]?.modelState ?? DEFAULT_MODEL_STATE)
      if (holdModelState) return await new Promise((resolve, reject) => pendingModelStates.push({ input, resolve: () => resolve(result), reject }))
      return result
    },
    async setBodyModel(input: any, requestOptions?: unknown) {
      rpcCalls.push({ method: "setBodyModel", input, requestOptions })
      modelCalls.push({ input, requestOptions })
      if (failSetModel > 0) {
        failSetModel -= 1
        throw new Error("set model failed")
      }
      const choice = { providerID: input.providerID, modelID: input.modelID, ...(input.variant ? { variant: input.variant } : {}) }
      for (const [id, entry] of Object.entries(views)) {
        if (entry?.role === "brain" && entry.brainSessionID === input.sessionID && entry.modelState) {
          entry.modelState.choice = choice
          entry.modelState.bodyModel = choice
          views[id] = entry
        }
      }
      return { choice }
    },
  }

  const data = {
    ...(eventMode === "listen"
      ? {
          listen(handler: (entry: { details: any }) => void) {
            listenHandlers.add(handler)
            return () => listenHandlers.delete(handler)
          },
        }
      : {
          on(type: string, handler: (event: any) => void) {
            if (eventMode === "on-partial-fail" && !partialOnFailed && type === "session.deleted") {
              partialOnFailed = true
              throw new Error("partial on registration failed")
            }
            let handlers = onHandlers.get(type)
            if (!handlers) {
              handlers = new Set()
              onHandlers.set(type, handlers)
            }
            handlers.add(handler)
            return () => {
              if (handlers!.delete(handler)) onDisposed += 1
            }
          },
        }),
    session: {
      get: (id: string) => sessions()[id],
      status: (id: string) => statuses()[id] ?? "idle",
      sync: (id: string) => sync("session", id),
      pending: { list: (id: string) => pendings()[id] ?? [], sync: (id: string) => sync("pending", id) },
      permission: { list: (id: string) => permissions()[id] ?? [], sync: (id: string) => sync("permission", id) },
      form: { list: (id: string) => forms()[id] ?? [], sync: (id: string) => sync("form", id) },
      message: { list: (id: string) => messages()[id] ?? [], sync: (id: string) => sync("message", id) },
    },
    location: {
      model: { list: () => MODELS },
      provider: { list: () => [{ id: "openai", name: "OpenAI" }] },
      sync: async () => undefined,
    },
  }

  const context = {
    options: {},
    theme: THEME,
    location: { directory: "/repo" },
    client: { rpc: () => rpc },
    data,
    ui: {
      router: { current: () => ({ type: "session", sessionID: sessionID() }), navigate: (target: any) => navigateCalls.push(target) },
      slot: (claim: SlotClaim) => {
        expect(claim.append).toBe("prompt.footer.status")
        setSlot(claim)
        return () => setSlot(undefined)
      },
      tabs: {
        enabled: () => tabsEnabled(),
        focus: (id: string) => {
          focusCalls.push(id)
          return tabsEnabled()
        },
      },
      dialog: {
        select: async (dialogOptions: any) => {
          dialogCalls.push(dialogOptions)
          return String(dialogOptions.title).startsWith("Body variant") ? variantChoice : modelChoice
        },
      },
      toast: { show: (value: any) => toasts.push(value) },
    },
  } as unknown as Context

  const app = await testRender(
    () => {
      onMount(() => {
        cleanup = setupBrainBodyTui(context)
      })
      return (
        <box width="100%" height="100%" flexDirection="column">
          <Show when={shown() && slot()} keyed>
            {(claim) => createComponent(claim.render, { get sessionID() { return sessionID() } } as any)}
          </Show>
        </box>
      )
    },
    { width: options.width ?? 100, height: options.height ?? 6 },
  )

  const flush = async () => {
    for (let index = 0; index < 4; index += 1) {
      await app.flush()
      await Promise.resolve()
    }
  }
  const footerLine = () => app.captureCharFrame().split("\n").map((line) => line.trimEnd()).find((line) => line.trim().length > 0)?.trim() ?? ""
  const waitFor = async (check: () => boolean, message: string, timeout = 5_000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      await flush()
      if (check()) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error(message + "\n" + app.captureCharFrame())
  }
  const activeListeners = () => listenHandlers.size + [...onHandlers.values()].reduce((sum, set) => sum + set.size, 0)

  const emit = async (event: any) => {
    const type = event?.type
    const data = event?.data ?? {}
    const id = data.sessionID
    if (type === "session.deleted" && typeof id === "string") {
      setSessions((previous) => {
        const next = { ...previous }
        delete next[id]
        return next
      })
      setStatuses((previous) => {
        const next = { ...previous }
        delete next[id]
        return next
      })
    }
    if (type === "session.agent.selected" && typeof id === "string") {
      setSessions((previous) => (previous[id] ? { ...previous, [id]: { ...previous[id], agent: data.agent } } : previous))
    }
    if (type === "session.execution.started" && typeof id === "string") {
      setStatuses((previous) => ({ ...previous, [id]: "running" }))
      setSessions((previous) => (previous[id] ? { ...previous, [id]: { ...previous[id], outcome: undefined } } : previous))
    }
    if ((type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") && typeof id === "string") {
      setStatuses((previous) => ({ ...previous, [id]: "idle" }))
      const outcome = type === "session.execution.succeeded" ? "succeeded" : type === "session.execution.failed" ? "failed" : "interrupted"
      setSessions((previous) => (previous[id] ? { ...previous, [id]: { ...previous[id], outcome } } : previous))
    }
    if (type === "permission.asked" && typeof id === "string") setPermission(id, (items) => [...items, { id: data.id }])
    if (type === "permission.replied" && typeof id === "string") setPermission(id, (items) => items.filter((item) => item.id !== data.requestID))
    if (type === "form.created" && typeof data.form?.sessionID === "string") setForm(data.form.sessionID, (items) => [...items, data.form])
    if ((type === "form.replied" || type === "form.cancelled") && typeof id === "string") setForm(id, (items) => items.filter((item) => item.id !== data.id))
    if (type === "session.inbox.enqueued" && typeof id === "string") setPending(id, (items) => [...items, { id: data.inboxID, type: data.item?.type }])
    if ((type === "session.inbox.delivered" || type === "session.inbox.cancelled") && typeof id === "string") setPending(id, (items) => items.filter((item) => item.id !== data.inboxID))
    for (const handler of [...listenHandlers]) handler({ details: event })
    for (const handler of [...(onHandlers.get(type) ?? [])]) handler(event)
    await flush()
  }
  const clickText = async (text: string) => {
    await flush()
    const lines = app.captureCharFrame().split("\n")
    for (let row = 0; row < lines.length; row += 1) {
      const column = lines[row]!.indexOf(text)
      if (column < 0) continue
      await app.mockMouse.click(textColumns(lines[row]!.slice(0, column)) + 1, row)
      await flush()
      return
    }
    throw new Error("clickable text not found: " + text + "\n" + app.captureCharFrame())
  }
  const close = async () => {
    cleanup?.()
    await flush()
    app.renderer.destroy()
  }

  return {
    app, context, views, rpc, emit, flush, footerLine, waitFor, clickText, close,
    setSessionID, setShown, setTabsEnabled, setStatuses, setPermissions, setForms, setPendings, setMessages, setSessions,
    setSyncFailure: (kind: string, id: string, fail: boolean) => { const key = kind + ":" + id; if (fail) syncFailures.add(key); else syncFailures.delete(key) },
    setSyncEffect: (kind: string, id: string, fn: () => void) => { const key = kind + ":" + id; if (fn) syncEffects.set(key, fn); else syncEffects.delete(key) },
    setAutoView: (value: boolean) => { autoView = value },
    setHoldModelState: (value: boolean) => { holdModelState = value },
    resolveNextModelState: async () => { const entry = pendingModelStates.shift(); entry?.resolve(undefined); await flush() },
    failNextViews: (count = 1) => { failViews = count },
    failNextSetModel: (count = 1) => { failSetModel = count },
    setModelChoices: (model: string, variant: string | undefined) => { modelChoice = model; variantChoice = variant },
    pendingViews: () => pendingViews,
    pendingModelStates: () => pendingModelStates,
    viewCalls: () => viewCalls,
    modelCalls: () => modelCalls,
    syncCalls: () => syncCalls,
    toasts: () => toasts,
    focusCalls: () => focusCalls,
    navigateCalls: () => navigateCalls,
    activeListeners,
    onDisposed: () => onDisposed,
    frame: () => app.captureCharFrame(),
  }
}

test("Brain footer is concise, shows only peer Body/model, and navigates independently from model picker", async () => {
  const view = await createFooterHarness({ width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "concise Brain footer")
    expect(view.frame()).not.toContain("🤖")
    expect(view.frame()).not.toContain("🧠")
    expect(view.frame()).not.toContain("⇄")
    await view.clickText("○ Body")
    expect(view.focusCalls()).toEqual(["body-1"])
    expect(view.navigateCalls()).toEqual([])

    await view.clickText("GPT-5.6 Luna")
    await view.waitFor(() => view.modelCalls().length === 1, "model picker did not reach server")
    expect(view.modelCalls()[0].input).toEqual({ sessionID: "brain-1", providerID: "openai", modelID: "gpt-5.6-sol", variant: "high" })
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Sol (high)", "concise model/variant did not update")
    expect(view.focusCalls()).toEqual(["body-1"])
  } finally {
    await view.close()
  }
})

test("model picker RPC failure keeps previous model and recovers on retry", async () => {
  const view = await createFooterHarness({ width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "initial footer")
    view.failNextSetModel(1)
    await view.clickText("GPT-5.6 Luna")
    await view.waitFor(() => view.toasts().some((toast) => toast.message === "Could not set Body model"), "failure toast missing")
    expect(view.footerLine()).toBe("○ Body · GPT-5.6 Luna")
    await view.clickText("GPT-5.6 Luna")
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Sol (high)", "retry did not apply")
    expect(view.modelCalls().length).toBe(2)
  } finally {
    await view.close()
  }
})

test("Body footer shows only confirmed peer Brain; ordinary and uncreated views are concise and safe", async () => {
  const view = await createFooterHarness({ initialSession: "body-1", width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Brain", "concise Body footer")
    expect(view.frame()).not.toContain("GPT-5.6")
    await view.clickText("○ Brain")
    expect(view.focusCalls()).toEqual(["brain-1"])

    view.views["brain-1"] = unboundBrain()
    view.setSessionID("brain-1")
    await view.waitFor(() => view.footerLine() === "– Body · GPT-5.6 Luna", "uncreated Brain footer")
    const focusBefore = view.focusCalls().length
    const modelBefore = view.modelCalls().length
    await view.clickText("– Body")
    expect(view.focusCalls().length).toBe(focusBefore)
    expect(view.navigateCalls()).toEqual([])
    expect(view.modelCalls().length).toBe(modelBefore)

    view.setSessionID("plain-1")
    await view.waitFor(() => view.footerLine() === "", "ordinary session leaked footer")
  } finally {
    await view.close()
  }
})

test("tabs disabled falls back to same-TUI router navigation", async () => {
  const view = await createFooterHarness({ tabsEnabled: false, width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "footer")
    await view.clickText("○ Body")
    expect(view.focusCalls()).toEqual(["body-1"])
    expect(view.navigateCalls()).toEqual([{ type: "session", sessionID: "body-1" }])
  } finally {
    await view.close()
  }
})

test("background Body status precedence works on the concise Brain footer", async () => {
  const view = await createFooterHarness({ width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "initial footer")
    await view.emit({ type: "session.execution.started", data: { sessionID: "body-1" } })
    await view.waitFor(() => SPINNER_FRAMES.some((frame) => view.footerLine().startsWith(frame + " Body")), "spinner missing")
    await view.emit({ type: "session.execution.failed", data: { sessionID: "body-1", error: { message: "boom" } } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.error + " Body"), "error missing")
    await view.emit({ type: "session.status", data: { sessionID: "body-1", status: { type: "retry", attempt: 2, message: "again", next: Date.now() + 60_000 } } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.retry + " Body"), "retry did not replace old failure")
    await view.emit({ type: "permission.asked", data: { id: "perm-1", sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.permission + " Body"), "permission did not outrank retry")
    await view.emit({ type: "form.created", data: { form: { id: "form-1", sessionID: "body-1" } } })
    expect(view.footerLine().startsWith(ACTIVITY_GLYPHS.permission + " Body")).toBe(true)
    await view.emit({ type: "permission.replied", data: { requestID: "perm-1", sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.question + " Body"), "form did not surface after permission")
    await view.emit({ type: "form.cancelled", data: { id: "form-1", sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.retry + " Body"), "retry did not return")
    await view.emit({ type: "session.status", data: { sessionID: "body-1", status: { type: "busy" } } })
    await view.waitFor(() => SPINNER_FRAMES.some((frame) => view.footerLine().startsWith(frame + " Body")), "busy did not clear retry")
    await view.emit({ type: "session.execution.succeeded", data: { sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.idle + " Body"), "idle did not return")
    await view.emit({ type: "session.inbox.enqueued", data: { sessionID: "body-1", inboxID: "inbox-1", item: { type: "user" } } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.queued + " Body"), "queued missing")
    await view.emit({ type: "session.inbox.enqueued", data: { sessionID: "body-1", inboxID: "synthetic-1", item: { type: "synthetic" } } })
    expect(view.footerLine().startsWith(ACTIVITY_GLYPHS.queued + " Body")).toBe(true)
    await view.emit({ type: "session.inbox.delivered", data: { sessionID: "body-1", inboxID: "inbox-1" } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.idle + " Body"), "queued did not clear")
  } finally {
    await view.close()
  }
})

test("failed sync keeps unknown instead of idle and recovering sync restores it", async () => {
  const sessions = { "brain-1": { id: "brain-1", agent: "brain", location: { directory: "/repo" }, outcome: "succeeded" } }
  const view = await createFooterHarness({ width: 100, sessions })
  view.setSyncFailure("session", "body-1", true)
  try {
    await view.waitFor(() => view.footerLine() === "? Body · GPT-5.6 Luna", "failed peer sync must be unknown")
    expect(view.footerLine().startsWith(ACTIVITY_GLYPHS.idle)).toBe(false)
    view.setSyncFailure("session", "body-1", false)
    view.setSessions((previous) => ({ ...previous, "body-1": { id: "body-1", agent: "build", location: { directory: "/repo" }, outcome: "succeeded" } }))
    await view.emit({ type: "server.connected", data: {} })
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "sync recovery did not restore idle")
  } finally {
    await view.close()
  }
})

test("initial RPC failure shows unknown then recovers with bounded backoff; exhausted retries wait for a manual trigger", async () => {
  const view = await createFooterHarness({ width: 100, failViews: 1 })
  try {
    await view.waitFor(() => view.footerLine() === "? Body", "initial failure must show unknown peer")
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "automatic backoff retry did not recover")
    expect(view.viewCalls().length).toBe(2)
  } finally {
    await view.close()
  }

  const exhausted = await createFooterHarness({ width: 100, failViews: 999 })
  try {
    await exhausted.waitFor(() => exhausted.viewCalls().length === 4, "three bounded retries should run")
    await Bun.sleep(1_050)
    expect(exhausted.viewCalls().length).toBe(4)
    expect(exhausted.footerLine()).toBe("? Body")
    exhausted.failNextViews(0)
    await exhausted.emit({ type: "server.connected", data: {} })
    await exhausted.waitFor(() => exhausted.footerLine() === "○ Body · GPT-5.6 Luna", "manual reconnect did not recover")
    expect(exhausted.viewCalls().length).toBe(5)
  } finally {
    await exhausted.close()
  }
}, 10_000)

test("retry due time auto-calibrates and fresh snapshot clears stale live state", async () => {
  const view = await createFooterHarness({ width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "initial footer")
    view.setSyncEffect("session", "body-1", () => {
      view.setStatuses((previous) => ({ ...previous, "body-1": "idle" }))
      view.setSessions((previous) => ({ ...previous, "body-1": { ...previous["body-1"], outcome: "succeeded" } }))
      view.setMessages((previous) => ({ ...previous, "body-1": [] }))
    })
    const syncBefore = view.syncCalls()["session:body-1"] ?? 0
    await view.emit({ type: "session.status", data: { sessionID: "body-1", status: { type: "retry", attempt: 1, next: Date.now() + 50 } } })
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.retry + " Body"), "retry glyph missing")
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "retry due calibration did not refresh", 3_000)
    expect(view.syncCalls()["session:body-1"] ?? 0).toBeGreaterThan(syncBefore)
    expect(view.syncCalls()["message:body-1"] ?? 0).toBeGreaterThanOrEqual(1)

    // Old live running must be cleared when a later successful snapshot says idle.
    await view.emit({ type: "session.execution.started", data: { sessionID: "body-1" } })
    await view.waitFor(() => SPINNER_FRAMES.some((frame) => view.footerLine().startsWith(frame + " Body")), "running missing")
    await view.emit({ type: "session.moved", data: { sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "old live state permanently overrode new snapshot", 3_000)
  } finally {
    await view.close()
  }
}, 10_000)

test("deletion immediately invalidates pending view/model RPC and stale snapshots cannot revive deleted targets", async () => {
  const view = await createFooterHarness({ width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "initial bound footer")

    // Pending view RPC from before deletion.
    view.setAutoView(false)
    await view.emit({ type: "session.moved", data: { sessionID: "body-1" } })
    await view.waitFor(() => view.pendingViews().length === 1, "debounced refresh RPC did not start")
    const stale = view.pendingViews().shift()!
    await view.emit({ type: "session.deleted", data: { sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine() === "– Body · GPT-5.6 Luna", "deletion did not immediately clear peer")
    stale.resolve(viewFor("brain"))
    await view.flush()
    expect(view.footerLine()).toBe("– Body · GPT-5.6 Luna")
    expect(view.focusCalls()).toEqual([])

    // New Body appears after deletion; a new deferred snapshot can bind it.
    view.views["brain-1"] = viewFor("brain", { bodySessionID: "body-2" })
    view.setSessions((previous) => ({ ...previous, "body-2": { id: "body-2", agent: "build", location: { directory: "/repo" }, outcome: "succeeded" } }))
    await view.waitFor(() => view.pendingViews().length >= 1, "deletion reconciliation RPC missing")
    const fresh = view.pendingViews().shift()!
    fresh.resolve(viewFor("brain", { bodySessionID: "body-2" }))
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "fresh Body did not appear")
    await view.clickText("○ Body")
    expect(view.focusCalls()).toEqual(["body-2"])

    // Model picker in flight is invalidated by target deletion.
    view.setAutoView(true)
    view.setHoldModelState(true)
    await view.clickText("GPT-5.6 Luna")
    await view.waitFor(() => view.pendingModelStates().length === 1, "picker model-state RPC missing")
    await view.emit({ type: "session.deleted", data: { sessionID: "body-2" } })
    await view.waitFor(() => view.footerLine() === "– Body · GPT-5.6 Luna", "picker target deletion did not clear peer")
    await view.resolveNextModelState()
    expect(view.modelCalls()).toEqual([])
    expect(view.toasts().some((toast) => toast.message.includes("Body model set"))).toBe(false)
  } finally {
    await view.close()
  }

  const bodyView = await createFooterHarness({ initialSession: "body-1", width: 100 })
  try {
    await bodyView.waitFor(() => bodyView.footerLine() === "○ Brain", "initial Body footer")
    bodyView.setAutoView(false)
    await bodyView.emit({ type: "server.connected", data: {} })
    await bodyView.waitFor(() => bodyView.pendingViews().length === 1, "refresh pending missing")
    const staleBody = bodyView.pendingViews().shift()!
    await bodyView.emit({ type: "session.deleted", data: { sessionID: "body-1" } })
    await bodyView.waitFor(() => bodyView.footerLine() === "", "current deletion must hide footer")
    staleBody.resolve(viewFor("body"))
    await bodyView.flush()
    expect(bodyView.footerLine()).toBe("")
  } finally {
    await bodyView.close()
  }
}, 10_000)

test("100 session switches release listeners/timers and ignore out-of-order RPC results", async () => {
  const originalSet = globalThis.setInterval
  const originalClear = globalThis.clearInterval
  const activeIntervals = new Set<any>()
  globalThis.setInterval = ((handler: any, timeout?: any, ...args: any[]) => {
    const id = originalSet(handler, timeout, ...args)
    if (timeout === SPINNER_INTERVAL_MS) activeIntervals.add(id)
    return id
  }) as any
  globalThis.clearInterval = ((id: any) => {
    activeIntervals.delete(id)
    return originalClear(id)
  }) as any
  const view = await createFooterHarness({ width: 100, autoView: false })
  try {
    await view.flush()
    expect(view.activeListeners()).toBe(1)
    for (let index = 0; index < 100; index += 1) {
      view.setSessionID(index % 2 === 0 ? "body-1" : "brain-1")
      await Promise.resolve()
      expect(view.activeListeners()).toBe(1)
    }
    expect(view.pendingViews().length).toBeGreaterThanOrEqual(100)
    const latest = view.pendingViews().at(-1)!
    latest.resolve(latest.input.sessionID === "brain-1" ? viewFor("brain") : viewFor("body"))
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "latest view did not apply")
    await view.emit({ type: "session.execution.started", data: { sessionID: "body-1" } })
    await view.waitFor(() => activeIntervals.size > 0, "spinner interval did not start")
    const staleView = viewFor("brain", { modelState: { ...DEFAULT_MODEL_STATE, bodyModel: { providerID: "openai", modelID: "gpt-5.6-sol", variant: "high" }, staleRecoveredAt: 123456 } })
    for (const pending of view.pendingViews().slice(0, -1)) pending.resolve(staleView)
    await view.flush()
    expect(view.footerLine()).toContain("Body · GPT-5.6 Luna")
    expect(view.footerLine()).not.toContain("GPT-5.6 Sol")
    expect(view.toasts().some((toast) => toast.message.includes("Body recreated"))).toBe(false)
    expect(view.activeListeners()).toBe(1)
    await view.close()
    expect(view.activeListeners()).toBe(0)
    expect(activeIntervals.size).toBe(0)
  } finally {
    globalThis.setInterval = originalSet
    globalThis.clearInterval = originalClear
  }
}, 15_000)

test("100 mount/unmount cycles release listeners and running spinner timers", async () => {
  const originalSet = globalThis.setInterval
  const originalClear = globalThis.clearInterval
  const activeIntervals = new Set<any>()
  globalThis.setInterval = ((handler: any, timeout?: any, ...args: any[]) => {
    const id = originalSet(handler, timeout, ...args)
    if (timeout === SPINNER_INTERVAL_MS) activeIntervals.add(id)
    return id
  }) as any
  globalThis.clearInterval = ((id: any) => {
    activeIntervals.delete(id)
    return originalClear(id)
  }) as any
  const view = await createFooterHarness({ width: 100 })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "initial footer")
    await view.emit({ type: "session.execution.started", data: { sessionID: "body-1" } })
    await view.waitFor(() => activeIntervals.size > 0, "spinner initial timer missing")
    for (let index = 0; index < 100; index += 1) {
      view.setShown(false)
      await view.waitFor(() => view.activeListeners() === 0, "listener leak after hide " + index)
      expect(activeIntervals.size).toBe(0)
      view.setShown(true)
      await view.waitFor(() => view.activeListeners() === 1 && activeIntervals.size > 0, "remount missing listener/spinner " + index)
    }
    view.setShown(false)
    await view.waitFor(() => view.activeListeners() === 0, "listener leak after final hide")
    expect(activeIntervals.size).toBe(0)
  } finally {
    await view.close()
    globalThis.setInterval = originalSet
    globalThis.clearInterval = originalClear
  }
}, 30_000)

test("unmount cancels debounce, RPC retry backoff, retry-calibration timers and pending picker responses", async () => {
  const debounce = await createFooterHarness({ initialSession: "brain-1", width: 100, views: { "brain-1": unboundBrain() } })
  try {
    await debounce.waitFor(() => debounce.footerLine() === "– Body · GPT-5.6 Luna", "unbound footer")
    const callsBefore = debounce.viewCalls().length
    await debounce.emit({ type: "session.created", data: { sessionID: "body-new" } })
    await debounce.close()
    await Bun.sleep(220)
    expect(debounce.viewCalls().length).toBe(callsBefore)
  } finally {
    await debounce.close().catch(() => {})
  }

  const backoff = await createFooterHarness({ width: 100, failViews: 999 })
  try {
    await backoff.waitFor(() => backoff.viewCalls().length === 1, "initial failing view call")
    await backoff.close()
    await Bun.sleep(180)
    expect(backoff.viewCalls().length).toBe(1)
  } finally {
    await backoff.close().catch(() => {})
  }

  const retry = await createFooterHarness({ width: 100 })
  try {
    await retry.waitFor(() => retry.footerLine() === "○ Body · GPT-5.6 Luna", "retry footer")
    const syncBefore = retry.syncCalls()["message:body-1"] ?? 0
    await retry.emit({ type: "session.status", data: { sessionID: "body-1", status: { type: "retry", attempt: 1, next: Date.now() + 90 } } })
    await retry.waitFor(() => retry.footerLine().startsWith(ACTIVITY_GLYPHS.retry + " Body"), "retry glyph")
    await retry.close()
    await Bun.sleep(200)
    expect(retry.syncCalls()["message:body-1"] ?? 0).toBe(syncBefore)
  } finally {
    await retry.close().catch(() => {})
  }

  const picker = await createFooterHarness({ width: 100 })
  try {
    await picker.waitFor(() => picker.footerLine() === "○ Body · GPT-5.6 Luna", "picker footer")
    picker.setHoldModelState(true)
    await picker.clickText("GPT-5.6 Luna")
    await picker.waitFor(() => picker.pendingModelStates().length === 1, "pending picker")
    await picker.close()
    await picker.resolveNextModelState()
    expect(picker.modelCalls()).toEqual([])
  } finally {
    await picker.close().catch(() => {})
  }
}, 15_000)

test("first bind, deletion and same-session switch to Brain work without stale title state", async () => {
  const views: Record<string, any> = { "brain-1": unboundBrain(), "body-1": viewFor("body"), "plain-1": viewFor("none") }
  const view = await createFooterHarness({ width: 100, views })
  try {
    await view.waitFor(() => view.footerLine() === "– Body · GPT-5.6 Luna", "unbound Brain")
    views["brain-1"] = viewFor("brain")
    await view.emit({ type: "session.execution.succeeded", data: { sessionID: "brain-1" } })
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "first bind did not display")
    expect(view.modelCalls()).toEqual([])
    views["brain-1"] = unboundBrain()
    await view.emit({ type: "session.deleted", data: { sessionID: "body-1" } })
    await view.waitFor(() => view.footerLine() === "– Body · GPT-5.6 Luna", "deletion did not uncreate")
  } finally {
    await view.close()
  }

  const switched = await createFooterHarness({ initialSession: "plain-1", width: 100 })
  try {
    await switched.waitFor(() => switched.footerLine() === "", "plain should start hidden")
    switched.views["plain-1"] = unboundBrain("plain-1")
    await switched.emit({ type: "session.agent.selected", data: { sessionID: "plain-1", agent: "brain" } })
    await switched.waitFor(() => switched.footerLine() === "– Body · GPT-5.6 Luna", "same-session agent switch to Brain did not show footer")
    switched.views["plain-1"] = viewFor("none")
    await switched.emit({ type: "session.agent.selected", data: { sessionID: "plain-1", agent: "build" } })
    await switched.waitFor(() => switched.footerLine() === "", "switch away from Brain did not hide footer")
  } finally {
    await switched.close()
  }
}, 10_000)

test("data.on fallback rolls back partial registration failures and cleans all disposers", async () => {
  const view = await createFooterHarness({ width: 100, eventMode: "on-partial-fail" })
  try {
    await view.waitFor(() => view.footerLine() === "○ Body · GPT-5.6 Luna", "footer should still render after partial listener failure")
    expect(view.activeListeners()).toBe(0)
    expect(view.onDisposed()).toBe(2)
    await view.close()
    expect(view.activeListeners()).toBe(0)
    expect(view.onDisposed()).toBe(2)
  } finally {
    await view.close().catch(() => {})
  }
})

test("narrow footer uses terminal columns, keeps role/variant, truncates model and isolates sessions", async () => {
  const longModelState = { ...DEFAULT_MODEL_STATE, bodyModel: { providerID: "openai", modelID: "deepseek-cn", variant: "high" } }
  const views: Record<string, any> = {
    "brain-1": viewFor("brain", { modelState: longModelState }),
    "body-1": viewFor("body"),
    "brain-2": viewFor("brain", { brainSessionID: "brain-2", bodySessionID: "body-2" }),
    "body-2": viewFor("body", { brainSessionID: "brain-2", bodySessionID: "body-2" }),
  }
  const sessions = {
    "brain-1": { id: "brain-1", agent: "brain", location: { directory: "/repo" }, outcome: "succeeded" },
    "body-1": { id: "body-1", agent: "build", location: { directory: "/repo" }, outcome: "succeeded" },
    "brain-2": { id: "brain-2", agent: "brain", location: { directory: "/repo" }, outcome: "succeeded" },
    "body-2": { id: "body-2", agent: "build", location: { directory: "/repo" }, outcome: "succeeded" },
  }
  const view = await createFooterHarness({ width: 42, height: 6, views, sessions })
  try {
    await view.waitFor(() => view.footerLine().includes("Body") && view.footerLine().includes("(high)"), "narrow footer missing role/variant")
    const line = view.footerLine()
    expect(line).not.toContain("深寻超长模型名称 Flash 1214")
    expect(line).toContain("…")
    expect(textColumns(line)).toBeLessThanOrEqual(42)
    await view.clickText("(high)")
    await view.waitFor(() => view.modelCalls().length === 1, "narrow variant segment should still open model picker")

    await view.emit({ type: "permission.asked", data: { id: "p2", sessionID: "body-2" } })
    expect(view.footerLine().startsWith(ACTIVITY_GLYPHS.permission)).toBe(false)
    view.setSessionID("brain-2")
    await view.waitFor(() => view.footerLine().startsWith(ACTIVITY_GLYPHS.permission + " Body"), "Brain-2 did not show its own Body permission")
    const focusBefore = view.focusCalls().length
    await view.clickText("! Body")
    expect(view.focusCalls().slice(focusBefore)).toEqual(["body-2"])
  } finally {
    await view.close()
  }
})
