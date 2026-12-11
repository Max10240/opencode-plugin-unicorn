import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { SessionRecordManager } from "./recorder.js"
import { SessionRecordRpc } from "./rpc.js"
import { resolveOptions, resolveRoot, sessionRecordEnabled } from "./options.js"
import type { ListInput, StartInput, StopInput } from "./types.js"

type PluginContext = Pick<Context, "options" | "rpc" | "session" | "event" | "location" | "storage">

function message(error: unknown) {
  return error instanceof Error ? error.message : "Session recording failed"
}

function warn(context: string, error: unknown) {
  console.warn(`Session record ${context}: ${message(error)}`)
}

export default Plugin.define({
  id: "max10240.session-record",
  setup(context) {
    return setupSessionRecord(context)
  },
})

export async function setupSessionRecord(context: PluginContext) {
  if (!sessionRecordEnabled(context.options)) return async () => {}
  if (!context.rpc || typeof context.session?.hook !== "function") return async () => {}

  const options = resolveOptions(context.options)
  const projectDirectory = context.location?.directory ?? process.cwd()
  const root = resolveRoot(options.directory, projectDirectory)
  const manager = new SessionRecordManager(context, options, root)

  const settled = await Promise.allSettled([
    context.session.hook("prompt", (event) => {
      try {
        manager.onPrompt(event)
      } catch (error) {
        warn("prompt hook", error)
      }
    }),
    context.session.hook("context", (event) => {
      try {
        manager.onContext(event)
      } catch (error) {
        warn("context hook", error)
      }
    }),
    context.session.hook("http.request", async (event) => {
      try {
        await manager.onHttpRequest(event)
      } catch (error) {
        warn("request hook", error)
      }
    }),
    context.session.hook("compaction", (event) => {
      try {
        manager.onCompaction(event)
      } catch (error) {
        warn("compaction hook", error)
      }
    }),
  ])
  const registrations = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
  const failed = settled.find((result) => result.status === "rejected")
  if (failed?.status === "rejected") {
    await Promise.allSettled(registrations.map((item) => item.dispose()))
    throw failed.reason
  }

  // WebSocket-transport models never reach http.request on success; their frames
  // arrive here instead. Buffer each frame until the first response frame lands.
  // These hooks are optional: on a host without them, HTTP recording still works.
  const wsSettled = await Promise.allSettled([
    context.session.hook("experimental.ws.handshake", (event) => {
      try {
        manager.onWsHandshake(event)
      } catch (error) {
        warn("ws handshake hook", error)
      }
    }),
    context.session.hook("experimental.ws.send", async (event) => {
      try {
        await manager.onWsSend(event)
      } catch (error) {
        warn("ws send hook", error)
      }
    }),
    context.session.hook("experimental.ws.receive", async (event) => {
      try {
        await manager.onWsReceive(event)
      } catch (error) {
        warn("ws receive hook", error)
      }
    }),
  ])
  for (const result of wsSettled) {
    if (result.status === "fulfilled") registrations.push(result.value)
    else warn("websocket hook registration", result.reason)
  }

  const registration = await context.rpc.register(SessionRecordRpc, {
    start: async (raw, request) => {
      try {
        return { recording: await manager.start(raw as StartInput) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    stop: async (raw, request) => {
      try {
        return { recording: await manager.stop(raw as StopInput) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    list: async (raw, request) => {
      try {
        return { recordings: await manager.list(raw as ListInput) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    get: async (raw, request) => {
      try {
        return { recording: await manager.get((raw as { recordingID: string }).recordingID) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    remove: async (raw, request) => {
      try {
        return { removed: await manager.remove((raw as { recordingID: string }).recordingID) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    status: async (raw, request) => {
      try {
        return await manager.status((raw as { sessionID: string }).sessionID)
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
  }).catch(async (error) => {
    await Promise.allSettled(registrations.map((item) => item.dispose()))
    throw error
  })

  const stopEvents = manager.watchEvents()

  return async () => {
    stopEvents()
    await manager.shutdown()
    await registration.dispose()
    await Promise.all(registrations.map((item) => item.dispose()))
  }
}
