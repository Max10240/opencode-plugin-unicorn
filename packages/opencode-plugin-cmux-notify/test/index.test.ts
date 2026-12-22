import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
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

function fixture(options: {
  hook?: "ok" | "throw" | "missing"
  parentID?: string
  pluginOptions?: Record<string, unknown>
} = {}) {
  const state = {
    hooks: 0,
    rpcDisposed: 0,
    idleDisposed: 0,
    promptDisposed: 0,
    emitted: [] as Array<{ name: string; payload: unknown }>,
  }
  let handlers: Handlers = {}
  const queue: Record<string, unknown>[] = []
  let wake: (() => void) | undefined
  const session = {
    id: "ses_1",
    parentID: options.parentID,
    projectID: "project-1",
    location: { directory: "/repo" },
    time: {},
  }
  const context = {
    options: options.pluginOptions ?? {},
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
    event: {
      subscribe: async function* ({ signal }: { signal?: AbortSignal } = {}) {
        while (!signal?.aborted) {
          const next = queue.shift()
          if (next !== undefined) {
            yield next
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      },
    },
    rpc: {
      register: async (_definition: unknown, registered: Handlers) => {
        handlers = registered
        return {
          dispose: async () => {
            state.rpcDisposed++
          },
          events: {
            emit: async (name: string, payload: unknown) => {
              state.emitted.push({ name, payload })
            },
          },
        }
      },
    },
  }
  return {
    state,
    context: context as never,
    pushEvent: (event: Record<string, unknown>) => {
      queue.push(event)
      wake?.()
      wake = undefined
    },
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

test("notifies once for each question form and ignores other forms", async () => {
  process.env.CMUX_WORKSPACE_ID = "workspace-server"
  const directory = await mkdtemp(path.join(os.tmpdir(), "cmux-notify-index-"))
  const log = path.join(directory, "notifications.log")
  const binary = path.join(directory, "cmux")
  await writeFile(
    binary,
    `#!/bin/sh\nif [ "$1" = "list-windows" ]; then printf '[]'; exit 0; fi\nprintf '%s\\0' "$@" '' >> '${log.replaceAll("'", "'\\''")}'\n`,
    "utf8",
  )
  await chmod(binary, 0o755)
  const fx = fixture({ pluginOptions: { binary, title: "OpenCode" } })
  const cleanup = await setupCmuxNotify(fx.context)
  try {
    const form = (id: string, metadata?: Record<string, unknown>) => ({
      type: "form.created",
      data: { form: { id, sessionID: "ses_1", title: "Form", ...(metadata === undefined ? {} : { metadata }), fields: [] } },
    })
    fx.pushEvent(form("form-other", { kind: "elicitation" }))
    fx.pushEvent(form("form-no-kind"))
    fx.pushEvent(form("form-1", { kind: "question" }))
    fx.pushEvent(form("form-1", { kind: "question" }))
    fx.pushEvent({ type: "form.replied", data: { id: "form-1", sessionID: "ses_1", answer: { q0: "Option A" } } })
    fx.pushEvent(form("form-2", { kind: "question" }))
    const records = async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\0\0")
        .filter(Boolean)
        .map((record) => record.split("\0").filter(Boolean))
        .filter((args) => args[0] === "notify")
    const deadline = Date.now() + 5_000
    while (((await records()).length < 2 || fx.state.emitted.length < 2) && Date.now() < deadline) await Bun.sleep(10)
    const notifications = await records()
    expect(notifications).toHaveLength(2)
    expect(notifications.map((args) => args[args.indexOf("--body") + 1])).toEqual([
      "Waiting for your answer",
      "Waiting for your answer",
    ])
    expect(notifications.map((args) => args[args.indexOf("--workspace") + 1])).toEqual([
      "workspace-server",
      "workspace-server",
    ])
    expect(fx.state.emitted).toEqual([
      { name: "notified", payload: { sessionID: "ses_1", workspace: "workspace-server" } },
      { name: "notified", payload: { sessionID: "ses_1", workspace: "workspace-server" } },
    ])
  } finally {
    await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})
