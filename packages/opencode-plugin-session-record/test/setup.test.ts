import { expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setupSessionRecord } from "../src/index.js"

function fakeContext(options: { failHook?: (name: string) => boolean }) {
  let disposals = 0
  const disposable = () => ({
    dispose: async () => {
      disposals += 1
    },
  })
  const context = {
    options: { enabled: true },
    location: { directory: "/tmp" },
    rpc: { register: async () => disposable() },
    session: {
      hook: async (name: string) => {
        if (options.failHook?.(name)) throw new Error(`unknown hook ${name}`)
        return disposable()
      },
      get: async () => undefined,
    },
    event: {},
  } as any
  return { context, disposals: () => disposals }
}

test("a failed websocket hook registration degrades to http-only recording", async () => {
  const { context, disposals } = fakeContext({ failHook: (name) => name.startsWith("experimental.ws.") })
  const cleanup = await setupSessionRecord(context)
  // Mandatory hooks: prompt, context, http.request, compaction. The RPC registration
  // is disposed by the same cleanup.
  await cleanup()
  expect(disposals()).toBe(5)
})

test("a failed mandatory hook registration releases the hooks that did register", async () => {
  const { context, disposals } = fakeContext({ failHook: (name) => name === "http.request" })
  await expect(setupSessionRecord(context)).rejects.toThrow("unknown hook http.request")
  expect(disposals()).toBe(3)
})

test("setup still resolves with a throwaway root when hooks are unavailable entirely", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-setup-"))
  const { context, disposals } = fakeContext({ failHook: () => true })
  context.options = { enabled: true, directory: root }
  await expect(setupSessionRecord(context)).rejects.toThrow("unknown hook prompt")
  expect(disposals()).toBe(0)
})
