import { afterEach, beforeEach, expect, test } from "bun:test"
import { setupCmuxNotify } from "../src/index.js"

const previous = { workspace: process.env.CMUX_WORKSPACE_ID, surface: process.env.CMUX_SURFACE_ID }

beforeEach(() => {
  delete process.env.CMUX_WORKSPACE_ID
  delete process.env.CMUX_SURFACE_ID
})

afterEach(() => {
  if (previous.workspace === undefined) delete process.env.CMUX_WORKSPACE_ID
  else process.env.CMUX_WORKSPACE_ID = previous.workspace
  if (previous.surface === undefined) delete process.env.CMUX_SURFACE_ID
  else process.env.CMUX_SURFACE_ID = previous.surface
})

type Handlers = Record<string, (input: unknown, request: { error: (...args: unknown[]) => never }) => Promise<unknown>>

function fixture(options: { hook?: "ok" | "throw" | "missing"; parentID?: string } = {}) {
  const state = { hooks: 0, rpcDisposed: 0, idleDisposed: 0, promptDisposed: 0 }
  let handlers: Handlers = {}
  const session = {
    id: "ses_1",
    parentID: options.parentID,
    projectID: "project-1",
    location: { directory: "/repo" },
    time: {},
  }
  const context = {
    options: {},
    location: { directory: "/repo" },
    session: {
      hook: async (name: string) => {
        state.hooks++
        if (options.hook === "throw") throw new Error("hooks unavailable")
        if (options.hook === "missing") return undefined
        return {
          dispose: async () => {
            if (name === "experimental.idle") state.idleDisposed++
            else state.promptDisposed++
          },
        }
      },
      get: async () => session,
      list: async () => ({ data: [], cursor: {} }),
    },
    event: { subscribe: async function* () {} },
    rpc: {
      register: async (_definition: unknown, registered: Handlers) => {
        handlers = registered
        return {
          dispose: async () => {
            state.rpcDisposed++
          },
        }
      },
    },
  }
  return {
    state,
    context: context as never,
    register: async (input: Record<string, unknown>) => {
      const handler = handlers.register
      if (!handler) throw new Error("register handler was not installed")
      return handler(input, {
        error: () => {
          throw new Error("unexpected rpc error")
        },
      })
    },
    status: async () => {
      const handler = handlers.status
      if (!handler) throw new Error("status handler was not installed")
      return handler({}, {
        error: () => {
          throw new Error("unexpected rpc error")
        },
      })
    },
  }
}

test("takes no runtime action until a TUI registers when cmux is absent", async () => {
  const fx = fixture()
  const cleanup = await setupCmuxNotify(fx.context)
  expect(fx.state.hooks).toBe(0)
  expect(fx.state.rpcDisposed).toBe(0)

  const result = await fx.register({ sessionID: "ses_1", workspace: "workspace-tui", surface: "surface-tui", pid: process.pid })
  expect(result).toEqual({ registered: true })
  expect(fx.state.hooks).toBe(2)

  await cleanup()
  expect(fx.state).toMatchObject({ idleDisposed: 1, promptDisposed: 1, rpcDisposed: 1 })
})

test("does not register a subagent session", async () => {
  const fx = fixture({ parentID: "ses_parent" })
  const cleanup = await setupCmuxNotify(fx.context)

  const result = await fx.register({
    sessionID: "ses_1",
    workspace: "workspace-tui",
    surface: "surface-tui",
    pid: process.pid,
  })
  expect(result).toEqual({ registered: false })
  expect(fx.state.hooks).toBe(0)
  expect(await fx.status()).toEqual({ targets: [] })

  await cleanup()
})

test("installs hooks immediately when the server has a cmux environment", async () => {
  process.env.CMUX_WORKSPACE_ID = "workspace-server"
  const fx = fixture()
  const cleanup = await setupCmuxNotify(fx.context)
  expect(fx.state.hooks).toBe(2)
  await cleanup()
  expect(fx.state).toMatchObject({ idleDisposed: 1, promptDisposed: 1, rpcDisposed: 1 })
})

test("keeps the RPC registration when installing a hook throws", async () => {
  process.env.CMUX_WORKSPACE_ID = "workspace-server"
  const fx = fixture({ hook: "throw" })
  const cleanup = await setupCmuxNotify(fx.context)
  expect(fx.state.hooks).toBe(1)
  expect(fx.state.rpcDisposed).toBe(0)
  await cleanup()
  expect(fx.state.rpcDisposed).toBe(1)
})

test("keeps the RPC registration when a hook is missing", async () => {
  process.env.CMUX_WORKSPACE_ID = "workspace-server"
  const fx = fixture({ hook: "missing" })
  const cleanup = await setupCmuxNotify(fx.context)
  expect(fx.state.hooks).toBe(2)
  expect(fx.state.rpcDisposed).toBe(0)
  await cleanup()
  expect(fx.state.rpcDisposed).toBe(1)
})
