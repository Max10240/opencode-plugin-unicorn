import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import unicorn from "../src/index.js"

test("Unicorn wires Brain / Body through its independent feature gate", async () => {
  for (const enabled of [false, true]) {
    let agents = 0
    let tools = 0
    let hooks = 0
    const context = {
      options: {
        features: {
          recommendedOpencodeConfig: false,
          brainBody: enabled,
          sessionRecord: false,
          sendMessageAcrossSessions: false,
          imageGen: false,
          notepad: false,
          showImg: false,
          opencodeGoUsage: false,
          sensitiveEncrypt: false,
          sensitiveProtection: false,
          infiniteLoop: false,
          delayedQueue: false,
          cmuxNotify: false,
        },
      },
      location: { directory: "/repo" },
      storage: { scan: async () => ({ entries: [] }) },
      agent: {
        transform: async () => {
          agents++
          return { dispose: async () => { agents-- } }
        },
      },
      tool: {
        transform: async () => {
          tools++
          return { dispose: async () => { tools-- } }
        },
      },
      session: {
        hook: async () => {
          hooks++
          return { dispose: async () => { hooks-- } }
        },
      },
      rpc: {
        register: async () => ({ dispose: async () => {} }),
      },
    } as unknown as Context
    const cleanup = await unicorn.setup(context)
    expect(agents).toBe(enabled ? 1 : 0)
    expect(tools).toBe(enabled ? 1 : 0)
    expect(hooks).toBe(enabled ? 3 : 0)
    if (cleanup) await cleanup()
    expect(agents).toBe(0)
    expect(tools).toBe(0)
    expect(hooks).toBe(0)
  }
})
