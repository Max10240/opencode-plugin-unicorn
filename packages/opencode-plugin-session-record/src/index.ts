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

  const registrations = await Promise.all([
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
