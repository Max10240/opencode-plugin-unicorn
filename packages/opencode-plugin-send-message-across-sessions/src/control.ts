import type { Context } from "@opencode/plugin/promise/plugin"
import { SendMessageAcrossRpc, describeRpcError, type ActionResult, type DirectorySession, type ModelRefInput } from "./rpc.js"
import {
  forgetSessionRecord,
  listRootSessionsSnapshot,
  rememberCreatedSession,
  renameSessionRecord,
  type RootSessionSnapshot,
} from "./session-directory.js"

const MAX_DIALOG_ID = 200

type ControlContext = Pick<Context, "event" | "session" | "storage" | "rpc">

type CreateInput = {
  readonly dialog: string
  readonly title: string
  readonly directory: string
  readonly workspaceID?: string
  readonly model?: ModelRefInput
}

type SessionActionInput = { readonly dialog: string; readonly sessionID: string }
type RenameInput = SessionActionInput & { readonly title: string }
function failure(error: unknown, fallback: string): ActionResult {
  return { ok: false, error: describeRpcError(error, fallback) }
}

function validDialogID(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_DIALOG_ID
}

function cleanTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const title = value.trim()
  return title || undefined
}

function snapshotFromRecord(session: RootSessionSnapshot): DirectorySession {
  return {
    id: session.id,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.directory === undefined ? {} : { directory: session.directory }),
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.workspaceID === undefined ? {} : { workspaceID: session.workspaceID }),
  }
}

/**
 * Server side of the TUI command. Ownership is deliberately ephemeral: it exists only for one
 * open dialog instance and is never persisted or reused after that dialog closes.
 */
export async function registerSendMessageControl(context: ControlContext) {
  if (!context.rpc) return undefined
  const owned = new Map<string, Set<string>>()

  const ownedBy = (dialog: string) => {
    if (!validDialogID(dialog)) return undefined
    return owned.get(dialog)
  }

  const registration = await context.rpc.register(SendMessageAcrossRpc, {
    snapshot: async (raw) => {
      try {
        const input = raw as { exclude?: string }
        const sessions = await listRootSessionsSnapshot(context, typeof input?.exclude === "string" ? input.exclude : undefined)
        return { sessions: sessions.map(snapshotFromRecord) }
      } catch {
        return { sessions: [] }
      }
    },

    createSession: async (raw) => {
      try {
        const input = raw as CreateInput
        if (!validDialogID(input?.dialog)) return failure("Invalid dialog session", "Could not create the session")
        const title = cleanTitle(input.title)
        if (!title) return failure("Title is required", "Could not create the session")
        const directory = typeof input.directory === "string" ? input.directory.trim() : ""
        if (!directory) return failure("Working directory is required", "Could not create the session")
        const model = input.model
        if (model !== undefined) {
          if (
            typeof model.providerID !== "string" || !model.providerID.trim() ||
            typeof model.modelID !== "string" || !model.modelID.trim() ||
            (model.variant !== undefined && typeof model.variant !== "string")
          ) {
            return failure("Invalid model selection", "Could not create the session")
          }
        }
        const location: Record<string, string> = { directory }
        if (typeof input.workspaceID === "string" && input.workspaceID) location.workspaceID = input.workspaceID
        const payload: Record<string, unknown> = { title, location }
        if (model) {
          payload.model = {
            providerID: model.providerID,
            id: model.modelID,
            ...(model.variant ? { variant: model.variant } : {}),
          }
        }
        const info = await (context.session as any).create(payload)
        if (!info || typeof info.id !== "string") return failure("The server returned no session", "Could not create the session")
        const now = Date.now()
        const record = rememberCreatedSession({
          id: info.id,
          title: typeof info.title === "string" ? info.title : title,
          directory: typeof info.location?.directory === "string" ? info.location.directory : directory,
          ...(typeof info.location?.workspaceID === "string" ? { workspaceID: info.location.workspaceID } : {}),
          status: "idle",
          createdAt: Number.isFinite(Number(info.time?.created)) ? Number(info.time.created) : now,
          updatedAt: Number.isFinite(Number(info.time?.updated)) ? Number(info.time.updated) : now,
        })
        let entries = owned.get(input.dialog)
        if (!entries) {
          entries = new Set()
          owned.set(input.dialog, entries)
        }
        entries.add(record.id)
        return { ok: true, session: snapshotFromRecord(record) }
      } catch (error) {
        return failure(error, "Could not create the session")
      }
    },

    renameSession: async (raw) => {
      try {
        const input = raw as RenameInput
        const entries = ownedBy(input?.dialog)
        if (!entries?.has(input.sessionID)) {
          return failure("Only new sessions created in this dialog can be renamed", "This session can no longer be renamed")
        }
        const title = cleanTitle(input.title)
        if (!title) return failure("Title is required", "This session could not be renamed")
        await (context.session as any).update({ sessionID: input.sessionID, title })
        renameSessionRecord(input.sessionID, title)
        return { ok: true, title }
      } catch (error) {
        return failure(error, "This session could not be renamed")
      }
    },

    removeSession: async (raw) => {
      try {
        const input = raw as SessionActionInput
        const entries = ownedBy(input?.dialog)
        if (!entries?.has(input.sessionID)) return failure("Only new sessions created in this dialog can be deleted", "This session cannot be deleted here")
        await (context.session as any).remove({ sessionID: input.sessionID })
        entries.delete(input.sessionID)
        forgetSessionRecord(input.sessionID)
        return { ok: true }
      } catch (error) {
        return failure(error, "This session could not be deleted")
      }
    },

    releaseDialog: async (raw) => {
      const input = raw as { dialog?: string }
      if (typeof input?.dialog === "string") owned.delete(input.dialog)
      return { ok: true }
    },
  })

  return {
    registration,
    dispose: async () => {
      owned.clear()
      await registration.dispose()
    },
  }
}
