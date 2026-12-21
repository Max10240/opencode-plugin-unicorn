import { afterEach, beforeEach, expect, test } from "bun:test"
import { setupCmuxNotifyTui, type TuiReactivity } from "../src/tui.js"

type Call = { method: string; input: Record<string, unknown> }

const WORKSPACE = "workspace-tui"
const SURFACE = "surface-tui"

const previous = { workspace: process.env.CMUX_WORKSPACE_ID, surface: process.env.CMUX_SURFACE_ID }

beforeEach(() => {
  process.env.CMUX_WORKSPACE_ID = WORKSPACE
  process.env.CMUX_SURFACE_ID = SURFACE
})

afterEach(() => {
  if (previous.workspace === undefined) delete process.env.CMUX_WORKSPACE_ID
  else process.env.CMUX_WORKSPACE_ID = previous.workspace
  if (previous.surface === undefined) delete process.env.CMUX_SURFACE_ID
  else process.env.CMUX_SURFACE_ID = previous.surface
})

function fixture(
  initial: Record<string, unknown> = { type: "session", sessionID: "s1" },
  options: { failRegister?: boolean } = {},
) {
  const calls: Call[] = []
  const effects: Array<() => void> = []
  const handlers = new Map<string, Array<(event: unknown) => void>>()
  const rpcHandlers = new Map<string, Array<(event: unknown) => void>>()
  const rendererHandlers = new Map<string, Set<() => void>>()
  const keyHandlers = new Map<string, Set<() => void>>()
  const tabFocusCalls: string[] = []
  const navigateCalls: Array<Record<string, unknown>> = []
  let tabsEnabled = true
  let route = initial
  let failRegister = options.failRegister ?? false
  const removeListener = (map: Map<string, Set<() => void>>, name: string, handler: () => void) => {
    const set = map.get(name)
    if (set === undefined) return
    set.delete(handler)
    if (set.size === 0) map.delete(name)
  }
  const context = {
    location: { directory: "/repo" },
    renderer: {
      on: (name: string, handler: () => void) => {
        const set = rendererHandlers.get(name) ?? new Set()
        set.add(handler)
        rendererHandlers.set(name, set)
      },
      off: (name: string, handler: () => void) => removeListener(rendererHandlers, name, handler),
      keyInput: {
        on: (name: string, handler: () => void) => {
          const set = keyHandlers.get(name) ?? new Set()
          set.add(handler)
          keyHandlers.set(name, set)
        },
        off: (name: string, handler: () => void) => removeListener(keyHandlers, name, handler),
      },
    },
    client: {
      rpc: () => ({
        register: async (input: Record<string, unknown>) => {
          calls.push({ method: "register", input })
          if (failRegister) throw new Error("rpc unavailable")
          return { registered: true }
        },
        clear: async (input: Record<string, unknown>) => {
          calls.push({ method: "clear", input })
          return { cleared: true }
        },
        events: {
          on: (name: string, handler: (event: unknown) => void) => {
            const list = rpcHandlers.get(name) ?? []
            list.push(handler)
            rpcHandlers.set(name, list)
            return () => {
              rpcHandlers.set(name, (rpcHandlers.get(name) ?? []).filter((entry) => entry !== handler))
            }
          },
        },
      }),
    },
    data: {
      on: (type: string, handler: (event: unknown) => void) => {
        const list = handlers.get(type) ?? []
        list.push(handler)
        handlers.set(type, list)
        return () => {}
      },
    },
    ui: {
      router: {
        current: () => route,
        navigate: (destination: Record<string, unknown>) => {
          navigateCalls.push(destination)
          route = destination
        },
      },
      tabs: {
        enabled: () => tabsEnabled,
        focus: (sessionID: string) => {
          tabFocusCalls.push(sessionID)
          if (!tabsEnabled) return false
          route = { type: "session", sessionID }
          return true
        },
      },
    },
  }
  const reactivity: TuiReactivity = {
    root: (fn) => fn(() => {}),
    effect: (fn) => {
      effects.push(fn)
      fn()
    },
  }
  return {
    context: context as never,
    reactivity,
    calls,
    tabFocusCalls,
    navigateCalls,
    currentRoute: () => route,
    setRoute(next: Record<string, unknown>) {
      route = next
    },
    runEffects() {
      for (const effect of effects) effect()
    },
    emit(type: string, event: unknown) {
      for (const handler of handlers.get(type) ?? []) handler(event)
    },
    emitRpc(name: string, event: unknown) {
      for (const handler of rpcHandlers.get(name) ?? []) handler(event)
    },
    focusTui() {
      for (const handler of rendererHandlers.get("focus") ?? []) handler()
    },
    blurTui() {
      for (const handler of rendererHandlers.get("blur") ?? []) handler()
    },
    pressKey() {
      for (const handler of keyHandlers.get("keypress") ?? []) handler()
    },
    setTabsEnabled(next: boolean) {
      tabsEnabled = next
    },
    listenerCounts() {
      return {
        focus: rendererHandlers.get("focus")?.size ?? 0,
        blur: rendererHandlers.get("blur")?.size ?? 0,
        keypress: keyHandlers.get("keypress")?.size ?? 0,
        notified: rpcHandlers.get("notified")?.length ?? 0,
      }
    },
    setFailRegister(next: boolean) {
      failRegister = next
    },
  }
}

/** Deterministic microtask drain for the RPC queue; no timers involved. */
async function drain() {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
}

function registered(calls: readonly Call[]) {
  return calls.filter((call) => call.method === "register").map((call) => call.input.sessionID)
}

function cleared(calls: readonly Call[]) {
  return calls.filter((call) => call.method === "clear").map((call) => call.input.sessionID)
}

function flags(calls: readonly Call[]) {
  return calls
    .filter((call) => call.method === "register")
    .map((call) => [call.input.sessionID, call.input.current])
}

test("registers the session this TUI displays", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  expect(registered(fx.calls)).toEqual(["s1"])
  expect(fx.calls[0]?.input).toEqual({
    sessionID: "s1",
    workspace: WORKSPACE,
    surface: SURFACE,
    pid: process.pid,
    current: true,
  })
  cleanup?.()
})

test("keeps every session this TUI showed after switching away", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()

  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()
  expect(registered(fx.calls)).toEqual(["s1", "s1", "s2"])
  expect(flags(fx.calls)).toEqual([
    ["s1", true],
    ["s1", false],
    ["s2", true],
  ])
  expect(cleared(fx.calls)).toEqual([])

  fx.setRoute({ type: "home" })
  fx.runEffects()
  await drain()
  expect(flags(fx.calls)).toEqual([
    ["s1", true],
    ["s1", false],
    ["s2", true],
    ["s1", false],
    ["s2", false],
  ])
  expect(cleared(fx.calls)).toEqual([])
  cleanup?.()
})

test("re-registers every owned session after the server reconnects", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()
  const before = fx.calls.length

  fx.emit("server.connected", { type: "server.connected", data: {} })
  await drain()
  expect(fx.calls.slice(before).filter((call) => call.method === "register").map((call) => call.input.sessionID)).toEqual([
    "s1",
    "s2",
  ])
  cleanup?.()
})

test("re-registers when the server plugin reloads", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  const before = fx.calls.length

  fx.emit("plugin.updated", { type: "plugin.updated", data: {} })
  await drain()
  expect(fx.calls.slice(before)).toEqual([
    { method: "register", input: { sessionID: "s1", workspace: WORKSPACE, surface: SURFACE, pid: process.pid, current: true } },
  ])
  cleanup?.()
})

test("forgets a deleted session and keeps the rest", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()

  fx.emit("session.deleted", { type: "session.deleted", data: { sessionID: "s1" } })
  await drain()
  expect(cleared(fx.calls)).toEqual(["s1"])

  const before = fx.calls.length
  fx.emit("server.connected", { type: "server.connected", data: {} })
  await drain()
  expect(fx.calls.slice(before).filter((call) => call.method === "register").map((call) => call.input.sessionID)).toEqual([
    "s2",
  ])
  cleanup?.()
})

test("forgets a session moved to another directory", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()

  fx.emit("session.moved", {
    type: "session.moved",
    data: { sessionID: "s1", location: { directory: "/elsewhere" } },
  })
  await drain()
  expect(cleared(fx.calls)).toEqual(["s1"])
  cleanup?.()
})

test("clears every owned session when the TUI closes", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()
  cleanup?.()
  expect(cleared(fx.calls)).toEqual(["s1", "s2"])
})

test("recovers on the next event when a registration fails", async () => {
  const fx = fixture(undefined, { failRegister: true })
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  expect(fx.calls.map((call) => call.method)).toEqual(["register"])

  fx.setFailRegister(false)
  fx.emit("server.connected", { type: "server.connected", data: {} })
  await drain()
  expect(registered(fx.calls)).toEqual(["s1", "s1"])
  expect(cleared(fx.calls)).toEqual([])
  cleanup?.()
})

test("stays inert without a cmux environment", async () => {
  delete process.env.CMUX_WORKSPACE_ID
  const fx = fixture()
  expect(setupCmuxNotifyTui(fx.context, fx.reactivity)).toBeUndefined()
  await drain()
  expect(fx.calls).toEqual([])
})

test("stays inert when the host exposes no router", async () => {
  const fx = fixture()
  expect(
    setupCmuxNotifyTui({ ...(fx.context as Record<string, unknown>), ui: {} } as never, fx.reactivity),
  ).toBeUndefined()
  await drain()
  expect(fx.calls).toEqual([])
})

test("the TUI entry honors its feature switch", async () => {
  const fx = fixture()
  expect(
    setupCmuxNotifyTui(
      {
        ...(fx.context as Record<string, unknown>),
        options: { features: { cmuxNotify: false } },
      } as never,
      fx.reactivity,
    ),
  ).toBeUndefined()
  expect(
    setupCmuxNotifyTui(
      {
        ...(fx.context as Record<string, unknown>),
        options: { enabled: false },
      } as never,
      fx.reactivity,
    ),
  ).toBeUndefined()
  await drain()
  expect(fx.calls).toEqual([])
})

function notified(sessionID: string, placement: Record<string, unknown> = {}) {
  return {
    type: "rpc.max10240.cmux-notify.notified",
    data: { sessionID, workspace: WORKSPACE, surface: SURFACE, pid: process.pid, ...placement },
  }
}

async function twoOwnedSessions() {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()
  return { fx, cleanup }
}

test("focuses the completed session's tab when the TUI gains focus after being away", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.blurTui()
  fx.emitRpc("notified", notified("s1"))
  expect(fx.tabFocusCalls).toEqual([])
  expect(fx.currentRoute()).toEqual({ type: "session", sessionID: "s2" })

  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual(["s1"])
  expect(fx.currentRoute()).toEqual({ type: "session", sessionID: "s1" })
  cleanup?.()
})

test("jumps to the latest notified session and ignores notifications for another TUI", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.blurTui()
  fx.emitRpc("notified", notified("s2", { pid: process.pid + 1 }))
  fx.emitRpc("notified", notified("s1", { surface: "another-surface", pid: undefined }))
  fx.emitRpc("notified", notified("s1", { workspace: "another-workspace", pid: undefined, surface: undefined }))
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])

  fx.blurTui()
  fx.emitRpc("notified", notified("s2"))
  fx.emitRpc("notified", notified("s1"))
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual(["s1"])
  expect(fx.currentRoute()).toEqual({ type: "session", sessionID: "s1" })
  cleanup?.()
})

test("workspace-level notifications match this TUI when no pid or surface is present", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.blurTui()
  fx.emitRpc("notified", notified("s1", { pid: undefined, surface: undefined }))
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual(["s1"])
  cleanup?.()
})

test("ignores notifications while focused so a later focus event does not jump", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.focusTui()
  fx.emitRpc("notified", notified("s1"))
  expect(fx.tabFocusCalls).toEqual([])
  fx.blurTui()
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
  expect(fx.currentRoute()).toEqual({ type: "session", sessionID: "s2" })
  cleanup?.()
})

test("treats unknown initial focus as focused until the TUI is actually blurred", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.emitRpc("notified", notified("s1"))
  fx.focusTui()
  fx.blurTui()
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
  cleanup?.()
})

test("keyboard input marks the TUI focused for notification handling", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.blurTui()
  fx.pressKey()
  fx.emitRpc("notified", notified("s1"))
  fx.blurTui()
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
  cleanup?.()
})

test("falls back to router navigation when tabs are disabled", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.setTabsEnabled(false)
  fx.blurTui()
  fx.emitRpc("notified", notified("s1"))
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
  expect(fx.navigateCalls).toEqual([{ type: "session", sessionID: "s1" }])
  expect(fx.currentRoute()).toEqual({ type: "session", sessionID: "s1" })
  cleanup?.()
})

test("does not jump to a session that was deleted or moved away", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  fx.blurTui()
  fx.emitRpc("notified", notified("s1"))
  fx.emit("session.deleted", { type: "session.deleted", data: { sessionID: "s1" } })
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])

  fx.blurTui()
  fx.emitRpc("notified", notified("s2"))
  fx.emit("session.moved", {
    type: "session.moved",
    data: { sessionID: "s2", location: { directory: "/elsewhere" } },
  })
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
  cleanup?.()
})

test("honors jumpOnNotify false while still registering targets", async () => {
  const fx = fixture()
  ;(fx.context as Record<string, unknown>).options = { jumpOnNotify: false }
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  expect(registered(fx.calls)).toEqual(["s1"])
  expect(fx.listenerCounts()).toEqual({ focus: 0, blur: 0, keypress: 0, notified: 0 })
  fx.blurTui()
  fx.emitRpc("notified", notified("s1"))
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
  cleanup?.()
})

test("removes notification and focus listeners on cleanup", async () => {
  const { fx, cleanup } = await twoOwnedSessions()
  expect(fx.listenerCounts()).toEqual({ focus: 1, blur: 1, keypress: 1, notified: 1 })
  cleanup?.()
  expect(fx.listenerCounts()).toEqual({ focus: 0, blur: 0, keypress: 0, notified: 0 })
  fx.blurTui()
  fx.emitRpc("notified", notified("s1"))
  fx.focusTui()
  expect(fx.tabFocusCalls).toEqual([])
})
