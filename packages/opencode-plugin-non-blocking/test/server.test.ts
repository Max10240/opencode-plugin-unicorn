import { expect, test } from "bun:test"
import {
  setupNonBlockingServer,
  withExecuteTimeout,
  type NonBlockingServerContext,
} from "../src/server.js"
import { SLEEP_BLOCK_MESSAGE } from "../src/sleep-guard.js"

type Handler = (event: { tool: string; input: unknown; sessionID?: string }) => void

async function fixture(
  options: Record<string, unknown>,
  mode: "ok" | "missing" | "throws" = "ok",
  events?: ReturnType<typeof eventStream>,
) {
  let handler: Handler | undefined
  let registered: string | undefined
  let disposed = false
  const tool =
    mode === "missing"
      ? undefined
      : {
          hook: async (name: string, callback: Handler) => {
            if (mode === "throws") throw new Error("no hooks")
            registered = name
            handler = callback
            return {
              dispose: async () => {
                disposed = true
              },
            }
          },
        }
  const context = {
    options,
    tool,
    ...(events === undefined ? {} : { event: { subscribe: events.subscribe } }),
  } as unknown as NonBlockingServerContext
  const cleanup = await setupNonBlockingServer(context)
  return {
    cleanup,
    handler: () => handler,
    registered: () => registered,
    disposed: () => disposed,
    events,
    run: (event: { tool: string; input: unknown; sessionID?: string }) => handler?.(event),
  }
}

test("caps an execute timeout at the threshold and preserves a shorter model timeout", async () => {
  const { handler, registered, run } = await fixture({ thresholdMs: 1_500 })
  expect(registered()).toBe("execute.before")
  expect(handler()).toBeDefined()

  const absent: { tool: string; input: Record<string, unknown> } = { tool: "execute", input: { code: "x" } }
  run(absent)
  expect(absent.input).toEqual({ code: "x", timeout: 1_500 })

  const shorter = { tool: "execute", input: { code: "x", timeout: 800 } }
  run(shorter)
  expect(shorter.input).toEqual({ code: "x", timeout: 800 })

  const longer = { tool: "execute", input: { code: "x", timeout: 60_000 } }
  run(longer)
  expect(longer.input).toEqual({ code: "x", timeout: 1_500 })
})

test("leaves background:true and non-execute calls untouched", async () => {
  const { run } = await fixture({ thresholdMs: 1_500 })
  const backgrounded = { tool: "execute", input: { code: "x", background: true } }
  run(backgrounded)
  expect(backgrounded.input).toEqual({ code: "x", background: true })

  const shell: { tool: string; input: Record<string, unknown> } = { tool: "execute", input: { code: "x", background: false } }
  run(shell)
  expect(shell.input).toEqual({ code: "x", background: false, timeout: 1_500 })

  const other = { tool: "shell", input: { command: "sleep 1" } }
  const before = other.input
  run(other)
  expect(other.input).toBe(before)
})

test("sanitizes invalid timeouts and thresholds", async () => {
  const { run } = await fixture({ thresholdMs: 0 })
  for (const timeout of [0, -5, "5000", Number.NaN]) {
    const event = { tool: "execute", input: { code: "x", timeout } }
    run(event)
    expect(event.input).toEqual({ code: "x", timeout: 1 })
  }
  const fractional = { tool: "execute", input: { code: "x", timeout: 1_500.9 } }
  run(fractional)
  expect(fractional.input).toEqual({ code: "x", timeout: 1 })

  const fallback = await fixture({ thresholdMs: "bad" })
  const event: { tool: string; input: Record<string, unknown> } = { tool: "execute", input: { code: "x" } }
  fallback.run(event)
  expect(event.input).toEqual({ code: "x", timeout: 10_000 })
})

test("passes non-record execute inputs through unchanged", async () => {
  const { run } = await fixture({ thresholdMs: 1_500 })
  for (const input of ["return 1", null, ["x"]]) {
    const event = { tool: "execute", input }
    run(event)
    expect(event.input).toBe(input)
  }
  expect(withExecuteTimeout({ code: "x" }, Number.NaN)).toEqual({ code: "x", timeout: 10_000 })
})

test("does not register when disabled and disposes the registration", async () => {
  for (const options of [{ enabled: false }, { features: { nonBlocking: false } }]) {
    const disabled = await fixture(options)
    expect(disabled.handler()).toBeUndefined()
    await disabled.cleanup()
  }

  const active = await fixture({ thresholdMs: 1_500 })
  expect(active.handler()).toBeDefined()
  await active.cleanup()
  expect(active.disposed()).toBe(true)
})

test("clamps an unsafe threshold to a schema-valid timeout", () => {
  expect(withExecuteTimeout({ code: "x" }, 1e20)).toEqual({ code: "x", timeout: Number.MAX_SAFE_INTEGER })
  expect(withExecuteTimeout({ code: "x", timeout: 1e20 }, 1_000)).toEqual({ code: "x", timeout: 1_000 })
})

test("never rejects a call when reading the input fails", async () => {
  const { run } = await fixture({ thresholdMs: 1_500 })
  const input: Record<string, unknown> = { code: "x" }
  Object.defineProperty(input, "timeout", {
    enumerable: true,
    get() {
      throw new Error("boom")
    },
  })
  const event = { tool: "execute", input }
  expect(() => run(event)).not.toThrow()
  expect(event.input).toBe(input)
})

test("degrades to a no-op when the host has no tool hook", async () => {
  const missing = await fixture({}, "missing")
  expect(missing.handler()).toBeUndefined()
  await missing.cleanup()

  const throwing = await fixture({}, "throws")
  expect(throwing.handler()).toBeUndefined()
  await throwing.cleanup()
})

function eventStream() {
  const queue: Array<{ event: { type: string; data: { sessionID?: unknown } }; acknowledge: () => void }> = []
  let wake: (() => void) | undefined
  let options: { signal?: AbortSignal; types?: readonly string[] } | undefined
  const subscribe = (input: { signal?: AbortSignal; types?: readonly string[] }) => {
    options = input
    return (async function* () {
      while (!input.signal?.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
            input.signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        }
        if (input.signal?.aborted) return
        const item = queue.shift()
        if (!item) continue
        yield item.event
        item.acknowledge()
      }
    })()
  }
  return {
    subscribe,
    push: (event: { type: string; data: { sessionID?: unknown } }) =>
      new Promise<void>((acknowledge) => {
        queue.push({ event, acknowledge })
        const resolve = wake
        wake = undefined
        resolve?.()
      }),
    options: () => options,
  }
}

test("rejects a consecutive sleep command before execution with the exact message", async () => {
  const { run, cleanup } = await fixture({ thresholdMs: 1_500 })
  const first = { tool: "shell", input: { command: "  sleep 1" }, sessionID: "s" }
  expect(() => run(first)).not.toThrow()
  expect(() => run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "s" }))
    .toThrow(SLEEP_BLOCK_MESSAGE)
  expect(() => run({ tool: "bash", input: { command: "sleepy" }, sessionID: "s" })).not.toThrow()
  expect(() => run({ tool: "bash", input: { command: "sleep 2" }, sessionID: "s" })).not.toThrow()
  expect(() => run({ tool: "shell", input: { command: "sleep 3" }, sessionID: "s" }))
    .toThrow(SLEEP_BLOCK_MESSAGE)
  await cleanup()
})

test("sleep tracking is isolated per session and ignores non-Bash tools", async () => {
  const { run } = await fixture({ thresholdMs: 1_500 })
  run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "a" })
  expect(() => run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "a" }))
    .toThrow(SLEEP_BLOCK_MESSAGE)
  expect(() => run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "b" })).not.toThrow()
  expect(() => run({ tool: "read", input: { path: "x" }, sessionID: "a" })).not.toThrow()
  expect(() => run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "a" }))
    .toThrow(SLEEP_BLOCK_MESSAGE)
  expect(() => run({ tool: "shell", input: { command: "true" }, sessionID: "a" })).not.toThrow()
  expect(() => run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "a" })).not.toThrow()
})

test("session deletion and revert clear sleep tracking", async () => {
  const events = eventStream()
  const fx = await fixture({ thresholdMs: 1_500 }, "ok", events)
  expect(fx.handler()).toBeDefined()
  expect(events.options()?.types).toEqual(["session.deleted", "session.revert.committed"])
  fx.run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "s" })
  expect(() => fx.run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "s" }))
    .toThrow(SLEEP_BLOCK_MESSAGE)

  await events.push({ type: "session.deleted", data: { sessionID: "s" } })
  expect(() => fx.run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "s" })).not.toThrow()
  expect(() => fx.run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "s" }))
    .toThrow(SLEEP_BLOCK_MESSAGE)

  await events.push({ type: "session.revert.committed", data: { sessionID: "s" } })
  expect(() => fx.run({ tool: "shell", input: { command: "sleep 1" }, sessionID: "s" })).not.toThrow()

  await fx.cleanup()
  expect(fx.disposed()).toBe(true)
})
