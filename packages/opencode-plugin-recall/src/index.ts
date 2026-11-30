import fs from "node:fs/promises"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { openDB, resolveDBPath, type DB } from "./db.js"
import { renderRecall } from "./format.js"
import { cleanupTempImages, clearImageCache, recoverImage } from "./images.js"
import { buildSnapshot } from "./reader.js"
import { selectInjectedTurns } from "./strategy.js"
import {
  DEFAULT_INJECT_LIMIT,
  DEFAULT_MAX_TURNS,
  DEFAULT_LIMIT,
  INSTRUCTION_KEY,
  MAX_LIMIT,
  type InjectionStrategy,
  type RecallOptions,
  type RecallStatus,
} from "./types.js"

export { buildSnapshot } from "./reader.js"
export { renderRecall } from "./format.js"
export { recoverImage } from "./images.js"
export { resolveDBPath } from "./db.js"

const IMAGE_TOOL = "recover_image_from_message_by_id"
const RECALL_TOOL = "recall_last_messages"
const MEMORIES_INSTRUCTION_KEY = "memories.important"

function owns(context: Context, info: { location?: { directory?: string } } | undefined): boolean {
  const directory = info?.location?.directory
  return typeof directory === "string" && directory === context.location.directory
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function setupRecall(context: Context) {
  const options = context.options as RecallOptions
  if (options.enabled === false) return async () => {}
  // Older hosts and test doubles may lack one of these APIs; stay inert instead of breaking them.
  if (
    typeof context.tool?.transform !== "function" ||
    typeof context.session?.hook !== "function" ||
    typeof context.event?.subscribe !== "function" ||
    typeof context.session?.instructions?.entry?.put !== "function"
  ) return async () => {}

  const filePath = resolveDBPath(options)
  let db: DB | undefined = await openDB(filePath)
  let dbFailure = db === undefined
  const database = async (): Promise<DB | undefined> => {
    if (db) return db
    db = await openDB(resolveDBPath(options))
    dbFailure = db === undefined
    return db
  }

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT)))
  const injectLimit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.injectLimit ?? DEFAULT_INJECT_LIMIT)))
  const strategy: InjectionStrategy = options.strategy ?? "recent"
  const maxTurns = Math.max(limit, injectLimit, Math.floor(options.maxTurns ?? DEFAULT_MAX_TURNS))
  void cleanupTempImages(options)
  const statuses = new Map<string, RecallStatus>()

  const importantSeqs = async (sessionID: string): Promise<Set<number>> => {
    if (strategy !== "important" || typeof context.session.instructions.entry.list !== "function") return new Set()
    try {
      const entries = await context.session.instructions.entry.list({ sessionID }) as readonly { key: string; value: unknown }[]
      const value = entries.find((entry) => entry.key === MEMORIES_INSTRUCTION_KEY)?.value
      const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
      return new Set([...text.matchAll(/\[U(\d+)\]/g)].map((match) => Number(match[1])))
    } catch {
      return new Set()
    }
  }

  const recall = async (sessionID: string, offset = 0, count = limit) => {
    const connection = await database()
    if (!connection) return undefined
    const snapshot = buildSnapshot(connection, sessionID, maxTurns)
    return renderRecall(snapshot, {
      offset,
      limit: Math.min(MAX_LIMIT, count),
      maxChars: options.maxChars,
      maxTextChars: options.maxTextChars,
      recallToolHint: options.exposeRecallTool === true,
    })
  }

  const injectedText = async (sessionID: string): Promise<string | undefined> => {
    const connection = await database()
    if (!connection) return undefined
    const snapshot = buildSnapshot(connection, sessionID, maxTurns)
    const important = await importantSeqs(sessionID)
    const turns = selectInjectedTurns(snapshot, important, strategy, injectLimit)
    return renderRecall(
      { ...snapshot, turns },
      { limit: injectLimit, maxChars: options.maxChars, maxTextChars: options.maxTextChars, recallToolHint: options.exposeRecallTool === true },
    )
  }

  const recordStatus = (sessionID: string, text: string) => {
    statuses.set(sessionID, {
      sessionID,
      updatedAt: Date.now(),
      turns: (text.match(/--- \[U\d+\]/g) ?? []).length,
      chars: text.length,
      estimatedTokens: Math.ceil(text.length / 4),
      images: new Set(text.match(/Image-U\d+\.\d+/g) ?? []).size,
      strategy,
    })
  }

  const hasImageTool = (await context.tool.list()).some((tool) => tool.name === IMAGE_TOOL)
  const toolRegistration = await context.tool.transform((editor) => {
    if (!hasImageTool) editor.add({
      name: IMAGE_TOOL,
      options: { codemode: false },
      description:
        "Restore images referenced as Image-U<seq>.<index> in the conversation into temporary files. Input is an array of IDs; output is a JSON object mapping each ID to an absolute temporary file path.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Image ID in the form U<seq>.<index>." },
            description: "IDs shown in the conversation as Image-U<seq>.<index>.",
          },
        },
        required: ["ids"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const ids = (rawInput as { ids?: unknown })?.ids
        const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
        const result: Record<string, string | null> = {}
        const details: Record<string, { mime: string; name?: string }> = {}
        const connection = await database()
        for (const id of list) {
          const recovered = connection ? await recoverImage(connection, tool.sessionID, id, options) : undefined
          result[id] = recovered?.path ?? null
          if (recovered) details[id] = { mime: recovered.mime, ...(recovered.name ? { name: recovered.name } : {}) }
        }
        return { content: JSON.stringify(result), metadata: { images: details } }
      },
    })
    if (options.exposeRecallTool === true) {
      editor.add({
        name: RECALL_TOOL,
        options: { codemode: false },
        description: "Return the recent pre-compaction conversation. offset counts user turns from the newest.",
        input: {
          type: "object",
          properties: {
            offset: { type: "number", description: "User turns to skip, starting from the newest." },
            limit: { type: "number", description: "Maximum user turns to return." },
          },
          additionalProperties: false,
        },
        execute: async (rawInput, tool) => {
          const input = rawInput as { offset?: number; limit?: number }
          const text = await recall(tool.sessionID, input.offset ?? 0, input.limit ?? limit)
          return { content: text ?? "No recalled conversation available." }
        },
      })
    }
  })

  const commandRegistration = typeof context.command?.transform === "function"
    ? await context.command.transform((editor) => {
        editor.add({
          name: "recall.status",
          description: "Show recall injection status for this session",
          execute: async ({ sessionID }) => {
            const status = statuses.get(sessionID) ?? {
              sessionID,
              updatedAt: 0,
              turns: 0,
              chars: 0,
              estimatedTokens: 0,
              images: 0,
              strategy,
            }
            const text =
              `Recall status · ${status.strategy}\n` +
              `${status.turns} turns · ${status.chars} chars (~${status.estimatedTokens} tokens) · ${status.images} image refs\n` +
              `Updated ${status.updatedAt === 0 ? "never" : new Date(status.updatedAt).toISOString()}\n` +
              `Database: ${dbFailure ? "unavailable (check OPENCODE_DB or database schema)" : "ok"}`
            if (typeof context.session?.synthetic === "function") {
              await context.session.synthetic({
                sessionID,
                text,
                description: "Recall status",
                metadata: { source: "recall", status },
              })
            }
          },
        })
      })
    : undefined

  const abort = new AbortController()
  // The runner awaits this hook before the compaction model request, so the instruction is
  // guaranteed to be visible to the first continuation after compaction.
  const compactionHook = await context.session.hook("compaction", async (input) => {
    try {
      if (!owns(context, await context.session.get({ sessionID: input.sessionID }))) return
      const text = await injectedText(input.sessionID)
      if (text) {
        await context.session.instructions.entry.put({ sessionID: input.sessionID, key: INSTRUCTION_KEY, value: text })
        recordStatus(input.sessionID, text)
      }
    } catch {
      // The ended event remains a fallback.
    }
  })

  const watcher = (async () => {
    while (!abort.signal.aborted) {
      try {
        for await (const event of context.event.subscribe({
          signal: abort.signal,
          types: ["session.compaction.ended", "session.revert.committed", "session.forked", "session.deleted"],
        })) {
          if (abort.signal.aborted) break
          const data = (event as { data?: { sessionID?: string } }).data
          const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined
          if (!sessionID) continue
          try {
            const eventDirectory = (event as { location?: { directory?: string } }).location?.directory
            if (event.type === "session.deleted") {
              if (eventDirectory && eventDirectory !== context.location.directory) continue
              await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
              statuses.delete(sessionID)
              clearImageCache(sessionID)
              const root = options.tempDir ?? path.join(requireTemp(), "opencode-recall-images")
              await fs.rm(path.join(root, sessionID.replace(/[^a-zA-Z0-9._-]/g, "_")), { recursive: true, force: true }).catch(() => undefined)
              continue
            }
            if (!owns(context, await context.session.get({ sessionID }))) continue
            if (event.type === "session.compaction.ended" || event.type === "session.revert.committed") {
              const text = await injectedText(sessionID)
              if (text) {
                await context.session.instructions.entry.put({ sessionID, key: INSTRUCTION_KEY, value: text })
                recordStatus(sessionID, text)
              }
            } else if (event.type === "session.forked") {
              // A fork inherits instruction entries; the child must not inherit the parent's recall.
              await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
              statuses.delete(sessionID)
              clearImageCache(sessionID)
            }
          } catch {
            // A session may disappear between the event and the read.
          }
        }
      } catch (error) {
        if (abort.signal.aborted) break
        void error
        await sleep(500)
      }
    }
  })()

  const hook = await context.session.hook("context", async (input) => {
    const connection = await database()
    if (!connection) return
    try {
      const snapshot = buildSnapshot(connection, input.sessionID, DEFAULT_MAX_TURNS)
      const byText = new Map<string, (typeof snapshot.turns)[number]>()
      for (const turn of snapshot.turns) byText.set(turn.userText.split("\nImage-U")[0]?.trim() ?? turn.userText, turn)
      for (const message of input.messages) {
        if (message.role !== "user" || !Array.isArray(message.content)) continue
        const parts = message.content as unknown as { type?: string; text?: string }[]
        const hasMedia = parts.some((part) => part.type === "media")
        if (!hasMedia) continue
        const text = parts
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text ?? "")
          .join("\n")
          .trim()
        const turn = byText.get(text)
        if (turn?.images.length) {
          ;(message as unknown as { content: unknown[] }).content = [
            ...parts,
            { type: "text", text: `Image IDs: ${turn.images.map((image) => image.id).join(", ")}` },
          ]
        }
      }
    } catch {
      // Annotation is best-effort; never break a model request.
    }
  })

  return async () => {
    abort.abort()
    hook.dispose()
    toolRegistration.dispose()
    commandRegistration?.dispose()
    compactionHook.dispose()
    clearImageCache()
    void watcher
    db?.close()
  }
}

function requireTemp(): string {
  return process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"
}

export default Plugin.define({ id: "max10240.recall", setup: setupRecall })
