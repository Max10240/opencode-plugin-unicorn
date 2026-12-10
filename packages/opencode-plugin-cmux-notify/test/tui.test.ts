import { afterEach, beforeEach, expect, test } from "bun:test"
import { setupCmuxNotifyTui, syncTuiTargets, type TuiReactivity } from "../src/tui.js"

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
  const connections: Array<() => void> = []
  let route = initial
  let failRegister = options.failRegister ?? false
  const context = {
    location: { directory: "/repo" },
    client: {
      rpc: () => ({
        register: async (input: Record<string, unknown>) => {
          calls.push({ method: "register", input })
          if (failRegister) throw new Error("rpc unavailable")
          return { registered: true, expiresAt: 0 }
        },
        clear: async (input: Record<string, unknown>) => {
          calls.push({ method: "clear", input })
          return { cleared: true }
        },
      }),
    },
    data: {
      on: (_type: string, handler: () => void) => {
        connections.push(handler)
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
    reconnect() {
      for (const handler of connections) handler()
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

test("registers the displayed session and follows route changes", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  expect(registered(fx.calls)).toEqual(["s1"])
  expect(fx.calls[0]?.input).toEqual({
    sessionID: "s1",
    workspace: WORKSPACE,
    surface: SURFACE,
    pid: process.pid,
  })

  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()
  expect(registered(fx.calls)).toEqual(["s1", "s2"])
  expect(cleared(fx.calls)).toEqual(["s1"])
  cleanup?.()
})

test("recovers on the next event when a registration fails", async () => {
  const fx = fixture(undefined, { failRegister: true })
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  expect(fx.calls.map((call) => call.method)).toEqual(["register"])

  fx.setFailRegister(false)
  fx.runEffects()
  await drain()
  expect(registered(fx.calls)).toEqual(["s1", "s1"])
  expect(cleared(fx.calls)).toEqual([])
  cleanup?.()
})

test("keeps the last target alive while a dialog covers the session", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  const before = fx.calls.length

  fx.setRoute({ type: "home" })
  fx.runEffects()
  await drain()
  expect(fx.calls.slice(before)).toEqual([
    { method: "register", input: { sessionID: "s1", workspace: WORKSPACE, surface: SURFACE, pid: process.pid } },
  ])
  cleanup?.()
})

test("re-registers after the server reconnects", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  const before = fx.calls.length

  fx.reconnect()
  await drain()
  expect(fx.calls.slice(before)).toEqual([
    { method: "register", input: { sessionID: "s1", workspace: WORKSPACE, surface: SURFACE, pid: process.pid } },
  ])
  cleanup?.()
})

test("clears every registered session when the TUI closes", async () => {
  const fx = fixture()
  const cleanup = setupCmuxNotifyTui(fx.context, fx.reactivity)
  await drain()
  fx.setRoute({ type: "session", sessionID: "s2" })
  fx.runEffects()
  await drain()
  cleanup?.()
  expect(cleared(fx.calls)).toEqual(["s1", "s2"])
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

test("syncs one session at a time and clears the previous one", async () => {
  const calls: Call[] = []
  const context = {
    location: { directory: "/repo" },
    client: {
      rpc: () => ({
        register: async (input: Record<string, unknown>) => {
          calls.push({ method: "register", input })
          return { registered: true, expiresAt: 0 }
        },
        clear: async (input: Record<string, unknown>) => {
          calls.push({ method: "clear", input })
          return { cleared: true }
        },
      }),
    },
  } as never
  const registeredSet = new Set<string>()
  await syncTuiTargets(context, { workspace: "workspace-a", surface: "surface-a", pid: 42 }, "s1", registeredSet)
  await syncTuiTargets(context, { workspace: "workspace-a", surface: "surface-a", pid: 42 }, "s2", registeredSet)
  expect(registered(calls)).toEqual(["s1", "s2"])
  expect(cleared(calls)).toEqual(["s1"])
  expect([...registeredSet]).toEqual(["s2"])
})

test("does nothing without a client RPC", async () => {
  const registeredSet = new Set<string>()
  await syncTuiTargets({ client: {}, location: { directory: "/repo" } } as never, { workspace: "w" }, "s1", registeredSet)
  expect(registeredSet.size).toBe(0)
})
