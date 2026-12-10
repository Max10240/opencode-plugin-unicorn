import { expect, test } from "bun:test"
import { setupCmuxNotify } from "../src/index.js"

function context(hook: () => Promise<unknown>) {
  const state = { disposed: 0, hooks: 0 }
  const value = {
    options: {},
    location: { directory: "/repo" },
    session: {
      hook: async () => {
        state.hooks++
        return hook()
      },
      get: async () => undefined,
      list: async () => ({ data: [], cursor: {} }),
    },
    event: { subscribe: async function* () {} },
    rpc: {
      register: async () => ({
        dispose: async () => {
          state.disposed++
        },
      }),
    },
  }
  return { state, context: value as never }
}

test("disposes the TUI RPC registration when installing a hook throws", async () => {
  const fx = context(async () => {
    throw new Error("hooks unavailable")
  })
  const cleanup = await setupCmuxNotify(fx.context)
  expect(fx.state.hooks).toBe(1)
  expect(fx.state.disposed).toBe(1)
  expect(typeof cleanup).toBe("function")
  await cleanup()
})

test("disposes the TUI RPC registration when a hook is missing", async () => {
  const fx = context(async () => undefined)
  const cleanup = await setupCmuxNotify(fx.context)
  expect(fx.state.hooks).toBe(2)
  expect(fx.state.disposed).toBe(1)
  await cleanup()
})

test("disposes hooks and the TUI RPC registration on cleanup", async () => {
  const state = { idle: 0, prompt: 0, rpc: 0 }
  const context = {
    options: {},
    location: { directory: "/repo" },
    session: {
      hook: async (name: string) => ({
        dispose: async () => {
          if (name === "experimental.idle") state.idle++
          else state.prompt++
        },
      }),
      get: async () => undefined,
      list: async () => ({ data: [], cursor: {} }),
    },
    event: { subscribe: async function* () {} },
    rpc: {
      register: async () => ({
        dispose: async () => {
          state.rpc++
        },
      }),
    },
  }
  const cleanup = await setupCmuxNotify(context as never)
  await cleanup()
  expect(state).toEqual({ idle: 1, prompt: 1, rpc: 1 })
})
