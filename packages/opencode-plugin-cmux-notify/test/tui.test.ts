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
  let route = initial
  let failRegister = options.failRegister ?? false
  const context = {
    location: { directory: "/repo" },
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
    ui: { router: { current: () => route } },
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
    setRoute(next: Record<string, unknown>) {
      route = next
    },
    runEffects() {
      for (const effect of effects) effect()
    },
    emit(type: string, event: unknown) {
      for (const handler of handlers.get(type) ?? []) handler(event)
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
