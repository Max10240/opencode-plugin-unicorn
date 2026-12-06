import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { GoalStore, GOAL_INSTRUCTION_KEY, goalInstruction } from "./goal.js"
import { NotepadRpc } from "./rpc.js"
import { NoteStore, NotepadError, normalizeDirectory } from "./store.js"
import type { Goal } from "./types.js"

export const STORAGE_KEY = "notes"
export const GOALS_STORAGE_KEY = "goals"

type PluginContext = Pick<Context, "options" | "storage" | "rpc" | "session" | "event">

function message(error: unknown) {
  return error instanceof Error ? error.message : "Unable to update notes"
}

/** Test doubles and older hosts may not expose session reads; only enforce when they do. */
async function sessionInDirectory(
  context: PluginContext,
  sessionID: string,
  directory: string,
): Promise<boolean | undefined> {
  if (typeof context.session?.get !== "function") return undefined
  try {
    const info = await context.session.get({ sessionID: sessionID as never })
    return info?.location?.directory === directory
  } catch {
    return false
  }
}

async function watchSessionLifecycle(
  context: PluginContext,
  store: NoteStore,
  goals: GoalStore,
  removeInstruction: (sessionID: string) => Promise<unknown>,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    try {
      for await (const event of context.event.subscribe({ signal })) {
        const data = event.data as { sessionID?: unknown }
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
        if (sessionID === undefined) continue
        if (event.type === "session.forked") {
          // OpenCode copies instruction entries into a fork. The goal store is per session, so
          // the child must not start with the parent's goal text.
          await removeInstruction(sessionID).catch(() => undefined)
          continue
        }
        if (event.type !== "session.deleted") continue
        try {
          await goals.clear(sessionID)
        } catch {}
        await store.removeSession(sessionID).catch(() => undefined)
        await removeInstruction(sessionID).catch(() => undefined)
      }
    } catch {
      // Reconnect below so deletions during a dropped stream still clear their goals.
    }
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000)
      signal.addEventListener("abort", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    })
  }
}

const SESSION_PAGE_SIZE = 200
const MAX_SESSION_PAGES = 100

async function liveSessionIDs(context: PluginContext): Promise<Set<string> | undefined> {
  if (typeof context.session?.list !== "function") return undefined
  const ids = new Set<string>()
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < MAX_SESSION_PAGES; pageIndex++) {
    const page = await context.session.list({
      limit: SESSION_PAGE_SIZE,
      order: "desc",
      // Omit `archived` so both active and archived sessions count as live.
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (!page || !Array.isArray(page.data)) return undefined
    for (const info of page.data) if (typeof info.id === "string") ids.add(info.id)
    const next = page.cursor?.next
    if (typeof next !== "string" || !next) return ids
    cursor = next
  }
  return ids
}

async function pruneStoredSessions(context: PluginContext, store: NoteStore, goals: GoalStore) {
  try {
    const started = Date.now()
    const live = await liveSessionIDs(context)
    // An empty list can be a startup race. Never wipe every session note/goal on that signal.
    if (live === undefined || live.size === 0) return
    await store.pruneSessions(live, started)
    await goals.pruneSessions(live, started)
  } catch {
    // Pruning is best-effort; deletion events still clean up live sessions.
  }
}

export async function setupNotepad(context: PluginContext) {
  if (context.options.enabled === false || !context.rpc || !context.storage) return async () => {}

  const store = new NoteStore(
    () => context.storage.get(STORAGE_KEY),
    (value) => context.storage.set(STORAGE_KEY, value as never),
    Date.now,
    "notepad.notes",
  )
  const goals = new GoalStore(
    () => context.storage.get(GOALS_STORAGE_KEY),
    (value) => context.storage.set(GOALS_STORAGE_KEY, value as never),
    "notepad.goals",
  )
  const instructions = context.session.instructions.entry

  const putGoalInstruction = (sessionID: string, text: string) =>
    instructions.put({ sessionID, key: GOAL_INSTRUCTION_KEY, value: goalInstruction(text) })
  const removeGoalInstruction = (sessionID: string) =>
    instructions.remove({ sessionID, key: GOAL_INSTRUCTION_KEY })

  const requireSession = async (sessionID: string | undefined, directory: string) => {
    if (sessionID === undefined) return
    if (await sessionInDirectory(context, sessionID, directory) === false) {
      throw new NotepadError("Session not found in this directory")
    }
  }
  const requireNote = async (
    id: string,
    directory: string | undefined,
    sessionID: string | undefined,
  ) => {
    const note = await store.find(id)
    if (!note) throw new NotepadError("Note not found")
    if (note.scope === "folder" && directory !== undefined && note.folder !== normalizeDirectory(directory)) {
      throw new NotepadError("The note is not in the current directory")
    }
    if (note.scope === "session") {
      if (sessionID !== undefined && note.session !== sessionID) {
        throw new NotepadError("The note belongs to another session")
      }
      if (directory !== undefined && note.session !== undefined) {
        await requireSession(note.session, directory)
      }
    }
    return note
  }

  const registration = await context.rpc.register(NotepadRpc, {
    list: async (raw, request) => {
      try {
        const input = raw as { directory: string; session?: string }
        await requireSession(input.session, input.directory)
        const notes = await store.list(input.directory, input.session)
        let goal: Goal | undefined
        if (input.session !== undefined) {
          try {
            goal = await goals.get(input.session)
          } catch {}
        }
        return { notes: [...notes], ...(goal === undefined ? {} : { goal }) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    add: async (raw, request) => {
      try {
        const input = raw as { text: string; scope: "session" | "folder" | "global"; directory: string; session?: string; pinned?: boolean }
        if (input.scope === "session") await requireSession(input.session, input.directory)
        return { note: await store.add({ text: input.text, scope: input.scope, directory: input.directory, session: input.session, pinned: input.pinned }) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    update: async (raw, request) => {
      try {
        const input = raw as { id: string; text: string; directory?: string; session?: string }
        await requireNote(input.id, input.directory, input.session)
        const note = await store.update(input.id, input.text)
        // Goal metadata must never make an ordinary note edit fail.
        let changed: { updated: Array<{ sessionID: string; goal: Goal }>; cleared: string[] } = { updated: [], cleared: [] }
        try {
          changed = await goals.updateNote(note)
        } catch {}
        const cleared = [...changed.cleared]
        for (const entry of changed.updated) {
          try {
            await putGoalInstruction(entry.sessionID, entry.goal.text)
          } catch {
            await goals.clear(entry.sessionID).catch(() => undefined)
            await removeGoalInstruction(entry.sessionID).catch(() => undefined)
            cleared.push(entry.sessionID)
          }
        }
        for (const sessionID of changed.cleared) await removeGoalInstruction(sessionID).catch(() => undefined)
        return { note, ...(cleared.length > 0 ? { goalCleared: true } : {}) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    remove: async (raw, request) => {
      try {
        const input = raw as { id: string; directory?: string; session?: string }
        await requireNote(input.id, input.directory, input.session)
        let referenced: string[] = []
        try {
          referenced = await goals.references(input.id)
        } catch {}
        if (referenced.length > 0) throw new NotepadError("This note is a session goal. Clear the goal before deleting it.")
        await store.remove(input.id)
        try {
          const cleared = await goals.removeNote(input.id)
          for (const sessionID of cleared) await removeGoalInstruction(sessionID).catch(() => undefined)
        } catch {}
        return { removed: true }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    setPinned: async (raw, request) => {
      try {
        const input = raw as { id: string; pinned: boolean; directory?: string; session?: string }
        await requireNote(input.id, input.directory, input.session)
        return { note: await store.setPinned(input.id, input.pinned) }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    setGoal: async (raw, request) => {
      try {
        const input = raw as { sessionID: string; noteID: string; directory: string }
        await requireSession(input.sessionID, input.directory)
        const visible = await store.list(input.directory, input.sessionID)
        const note = visible.find((item) => item.id === input.noteID)
        if (!note) throw new NotepadError("Note not found")
        const previous = await goals.get(input.sessionID)
        const goal = await goals.set(input.sessionID, note, input.directory)
        try {
          await putGoalInstruction(input.sessionID, goal.text)
        } catch (error) {
          if (previous === undefined) await goals.clear(input.sessionID)
          else await goals.restore(input.sessionID, previous)
          throw error
        }
        return { goal }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
    clearGoal: async (raw, request) => {
      try {
        const input = raw as { sessionID: string; directory?: string }
        if (input.directory !== undefined) await requireSession(input.sessionID, input.directory)
        const previous = await goals.clear(input.sessionID)
        try {
          await removeGoalInstruction(input.sessionID)
        } catch (error) {
          if (previous !== undefined) await goals.restore(input.sessionID, previous)
          throw error
        }
        return { cleared: previous !== undefined }
      } catch (error) {
        return request.error("invalid", message(error), {})
      }
    },
  })

  const controller = new AbortController()
  void watchSessionLifecycle(context, store, goals, removeGoalInstruction, controller.signal)
  void pruneStoredSessions(context, store, goals)

  return async () => {
    controller.abort()
    await registration.dispose()
  }
}

export default Plugin.define({
  id: "max10240.notepad",
  setup: setupNotepad,
})
