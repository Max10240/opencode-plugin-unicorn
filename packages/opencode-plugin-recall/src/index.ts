import fs from "node:fs/promises"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { latestCompaction, openDB, resolveDBPath, type CompactionBoundary, type DB } from "./db.js"
import { RECALL_HEADER, renderAgentReply, renderRecall, renderUserMessage } from "./format.js"
import { cleanupTempImages, clearImageCache, recoverImage } from "./images.js"
import { buildSnapshot, keptImageRefs, readAgentReply, readUserMessage } from "./reader.js"
import { selectInjectedTurns } from "./strategy.js"
import {
  AGENT_REPLY_TOOL,
  DEFAULT_AGENT_MODE,
  DEFAULT_MAX_DETAIL_CHARS,
  DEFAULT_MAX_INJECT_TURNS,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_USER_CHARS,
  DEFAULT_LIMIT,
  IMAGE_TOOL,
  INSTRUCTION_KEY,
  RECALL_FORMAT,
  MAX_LIMIT,
  USER_MESSAGE_TOOL,
  type AgentMode,
  type InjectionStrategy,
  type RecallOptions,
  type RecallStatus,
} from "./types.js"

export { buildSnapshot } from "./reader.js"
export { renderRecall } from "./format.js"
export { recoverImage } from "./images.js"
export { resolveDBPath } from "./db.js"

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
  const maxInjectTurns = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.maxInjectTurns ?? DEFAULT_MAX_INJECT_TURNS)))
  const strategy: InjectionStrategy = options.strategy ?? "recent"
  const agentMode: AgentMode = options.agentMode ?? DEFAULT_AGENT_MODE
  const maxUserChars = Math.max(512, Math.floor(options.maxUserChars ?? DEFAULT_MAX_USER_CHARS))
  const maxDetailChars = Math.max(1_000, Math.floor(options.maxDetailChars ?? DEFAULT_MAX_DETAIL_CHARS))
  const maxTurns = Math.max(limit, maxInjectTurns, Math.floor(options.maxTurns ?? DEFAULT_MAX_TURNS))
  void cleanupTempImages(options)
  const statuses = new Map<string, RecallStatus>()
  const statusKey = (sessionID: string) => `recall:status:${sessionID}`
  const readStatus = async (sessionID: string): Promise<RecallStatus | undefined> => {
    const cached = statuses.get(sessionID)
    if (cached) return cached
    try {
      const raw = await context.storage?.get(statusKey(sessionID))
      if (typeof raw !== "object" || raw === null) return undefined
      const status = raw as RecallStatus
      if (typeof status.compactionSeq !== "number") return undefined
      statuses.set(sessionID, status)
      return status
    } catch {
      return undefined
    }
  }

  const currentInstructionText = async (sessionID: string): Promise<string | undefined> => {
    if (typeof context.session.instructions.entry.list !== "function") return undefined
    try {
      const entries = await context.session.instructions.entry.list({ sessionID }) as readonly { key: string; value: unknown }[]
      const value = entries.find((entry) => entry.key === INSTRUCTION_KEY)?.value
      return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value)
    } catch {
      return undefined
    }
  }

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
    const boundary = latestCompaction(connection, sessionID)
    const snapshot = buildSnapshot(connection, sessionID, maxTurns, boundary?.keepSeq ?? boundary?.seq)
    const keptImages = boundary?.keepSeq !== undefined
      ? keptImageRefs(connection, sessionID, boundary.keepSeq, boundary.seq)
      : []
    return renderRecall(snapshot, {
      offset,
      limit: Math.min(MAX_LIMIT, count),
      maxChars: options.maxChars,
      maxTextChars: options.maxTextChars,
      maxUserChars,
      agentMode,
      agentDigestChars: options.agentDigestChars,
      recallToolHint: options.exposeRecallTool !== false,
      keptImages,
    })
  }

  const injectedText = async (sessionID: string, boundary: CompactionBoundary): Promise<string | undefined> => {
    const connection = await database()
    if (!connection) return undefined
    // Everything from keepID on is still in the agent context verbatim; only the summarized prefix is missing.
    const snapshot = buildSnapshot(connection, sessionID, maxTurns, boundary.keepSeq ?? boundary.seq)
    const important = await importantSeqs(sessionID)
    const selected = selectInjectedTurns(snapshot, important, strategy, maxInjectTurns)
    const keptImages = boundary.keepSeq !== undefined
      ? keptImageRefs(connection, sessionID, boundary.keepSeq, boundary.seq)
      : []
    if (selected.length === 0 && keptImages.length === 0) return undefined
    return renderRecall(
      { ...snapshot, turns: selected },
      {
        limit: maxInjectTurns,
        maxChars: options.maxChars,
        maxTextChars: options.maxTextChars,
        maxUserChars,
        agentMode,
        agentDigestChars: options.agentDigestChars,
        recallToolHint: options.exposeRecallTool !== false,
        keptImages,
      },
    )
  }

  const recordStatus = async (sessionID: string, text: string, compactionSeq = statuses.get(sessionID)?.compactionSeq ?? 0) => {
    const status: RecallStatus = {
      sessionID,
      updatedAt: Date.now(),
      format: RECALL_FORMAT,
      compactionSeq,
      turns: (text.match(/--- \[U\d+\]/g) ?? []).length,
      chars: text.length,
      estimatedTokens: Math.ceil(text.length / 4),
      images: new Set([...text.matchAll(/(?:Image-)?U(\d+)\.(\d+)/g)].map((match) => `${match[1]}.${match[2]}`)).size,
      strategy,
      text,
    }
    statuses.set(sessionID, status)
    try {
      await context.storage?.set(statusKey(sessionID), status as never)
    } catch {
      // Persistence is best-effort; memory still prevents repeats in this process.
    }
  }

  const tools = await context.tool.list()
  const hasTool = (name: string) => tools.some((tool) => tool.name === name)
  const toolRegistration = await context.tool.transform((editor) => {
    if (!hasTool(IMAGE_TOOL)) editor.add({
      name: IMAGE_TOOL,
      options: { codemode: false },
      description:
        "Recover an image referenced as Image-U<seq>.<index> in this session's recall message. Current session only; returns temporary file paths.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Image ID in the form U<seq>.<index>." },
            description: "Image IDs shown in the current session's recall message.",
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
    if (!hasTool(AGENT_REPLY_TOOL)) editor.add({
      name: AGENT_REPLY_TOOL,
      options: { codemode: false },
      description:
        "Read the agent reply referenced by an A<seq> ID in this session's recall message. Current session only; returns assistant text and tool call summaries.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Agent reply ID in the form A<seq>." },
            description: "A<seq> IDs shown in the current session's recall message.",
          },
        },
        required: ["ids"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const ids = (rawInput as { ids?: unknown })?.ids
        const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
        const result: Record<string, string | null> = {}
        const connection = await database()
        for (const id of list) {
          const turn = connection ? readAgentReply(connection, tool.sessionID, id) : undefined
          result[id] = turn ? renderAgentReply(turn, maxDetailChars) : null
        }
        return { content: JSON.stringify(result) }
      },
    })
    if (!hasTool(USER_MESSAGE_TOOL)) editor.add({
      name: USER_MESSAGE_TOOL,
      options: { codemode: false },
      description:
        "Read the full user message referenced by a U<seq> ID in this session's recall message. Current session only; use when the displayed user text was truncated or omitted.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "User message ID in the form U<seq>." },
            description: "U<seq> IDs shown in the current session's recall message.",
          },
        },
        required: ["ids"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const ids = (rawInput as { ids?: unknown })?.ids
        const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
        const result: Record<string, string | null> = {}
        const connection = await database()
        for (const id of list) {
          const turn = connection ? readUserMessage(connection, tool.sessionID, id) : undefined
          result[id] = turn ? renderUserMessage(turn, maxDetailChars) : null
        }
        return { content: JSON.stringify(result) }
      },
    })
    if (options.exposeRecallTool !== false) {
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
            const status = (await readStatus(sessionID)) ?? {
              sessionID,
              updatedAt: 0,
              compactionSeq: 0,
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
  const watcher = (async () => {
    while (!abort.signal.aborted) {
      try {
        for await (const event of context.event.subscribe({
          signal: abort.signal,
          types: ["session.forked", "session.deleted", "session.revert.committed"],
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
              await context.storage?.remove(statusKey(sessionID)).catch(() => undefined)
              clearImageCache(sessionID)
              const root = options.tempDir ?? path.join(requireTemp(), "opencode-recall-images")
              await fs.rm(path.join(root, sessionID.replace(/[^a-zA-Z0-9._-]/g, "_")), { recursive: true, force: true }).catch(() => undefined)
              continue
            }
            if (!owns(context, await context.session.get({ sessionID }))) continue
            if (event.type === "session.revert.committed") {
              // Revert deletes image rows; never serve them from the short-lived image cache.
              clearImageCache(sessionID)
              continue
            }
            if (event.type === "session.forked") {
              // A fork inherits instruction entries; the child must not inherit the parent's recall.
              await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
              statuses.delete(sessionID)
              await context.storage?.remove(statusKey(sessionID)).catch(() => undefined)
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
    // A newer completed compaction writes the instruction; a revert that removes it clears the stale block.
    // Background precompute uses the compaction hook, and this runs before the first primary request.
    try {
      const boundary = latestCompaction(connection, input.sessionID)
      const seq = boundary?.seq ?? 0
      const previous = await readStatus(input.sessionID)
      const parts = input.system as { type: "text"; text: string; metadata?: Record<string, any> }[]
      const escapedKey = INSTRUCTION_KEY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const block = new RegExp(`<context key="[^"]*${escapedKey}">[\\s\\S]*?</context>`)
      const marker = RECALL_HEADER
      const keyed = (part: { metadata?: Record<string, any> }) => {
        const key = part.metadata?.experimental?.instructions?.key
        return key === INSTRUCTION_KEY || (typeof key === "string" && key.endsWith(`/${INSTRUCTION_KEY}`))
      }
      const strip = (text: string) => {
        let result = text.replace(new RegExp(block.source, "g"), "")
        const start = result.indexOf(marker)
        if (start >= 0) result = result.slice(0, start)
        return result.trimEnd()
      }
      const hasBlock = (part: { text: string }) => typeof part.text === "string" && (block.test(part.text) || part.text.includes(marker))
      const ensureSystem = (text?: string) => {
        if (text === undefined) {
          for (let index = parts.length - 1; index >= 0; index--) {
            const part = parts[index]
            if (keyed(part)) {
              parts.splice(index, 1)
              continue
            }
            if (!hasBlock(part)) continue
            part.text = strip(part.text)
            if (part.text.length === 0) parts.splice(index, 1)
          }
          return
        }
        const existing = parts.find(keyed)
        if (existing) {
          existing.text = text
          if (existing.metadata?.experimental?.instructions) existing.metadata.experimental.instructions.text = text
          return
        }
        // OpenCode renders stored entries as a <context> block inside the base system text, so
        // replace that block instead of appending another copy on every compaction.
        const target = parts.find(hasBlock)
        if (target) {
          const matches = [...target.text.matchAll(new RegExp(block.source, "g"))]
          if (matches.length > 0) {
            const open = matches[0][0].slice(0, matches[0][0].indexOf(">") + 1)
            let result = ""
            let cursor = 0
            for (const [index, match] of matches.entries()) {
              result += target.text.slice(cursor, match.index)
              if (index === 0) result += `${open}\n${text}\n</context>`
              cursor = match.index! + match[0].length
            }
            target.text = result + target.text.slice(cursor)
            return
          }
          const start = target.text.indexOf(marker)
          const prefix = target.text.slice(0, start).trimEnd()
          target.text = prefix ? `${prefix}\n${text}` : text
          return
        }
        parts.push({ type: "text", text })
      }
      if (seq > (previous?.compactionSeq ?? 0) && owns(context, await context.session.get({ sessionID: input.sessionID }))) {
        const text = boundary ? await injectedText(input.sessionID, boundary) : undefined
        if (text) {
          // Plugin storage is namespaced by plugin ID, so an upgrade/reload can miss the status even
          // though the durable instruction entry is current. Compare the entry itself to keep this idempotent.
          if (await currentInstructionText(input.sessionID) !== text) {
            await context.session.instructions.entry.put({ sessionID: input.sessionID, key: INSTRUCTION_KEY, value: text })
          }
          await recordStatus(input.sessionID, text, seq)
          ensureSystem(text)
        } else {
          // The compaction kept everything it covers, so there is nothing the context is missing.
          await context.session.instructions.entry.remove({ sessionID: input.sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
          await recordStatus(input.sessionID, "", seq)
          ensureSystem()
        }
      } else if (
        seq < (previous?.compactionSeq ?? 0) &&
        owns(context, await context.session.get({ sessionID: input.sessionID }))
      ) {
        // A revert deleted the compaction this block came from; its turns are gone from the session.
        await context.session.instructions.entry.remove({ sessionID: input.sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
        statuses.delete(input.sessionID)
        await context.storage?.remove(statusKey(input.sessionID)).catch(() => undefined)
        clearImageCache(input.sessionID)
        ensureSystem()
      } else if (previous && previous.format !== RECALL_FORMAT && owns(context, await context.session.get({ sessionID: input.sessionID }))) {
        // Migrate instructions written by an older release (including old tool names and full agent text).
        const text = boundary ? await injectedText(input.sessionID, boundary) : undefined
        if (text) {
          if (await currentInstructionText(input.sessionID) !== text) {
            await context.session.instructions.entry.put({ sessionID: input.sessionID, key: INSTRUCTION_KEY, value: text })
          }
          await recordStatus(input.sessionID, text, seq)
          ensureSystem(text)
        } else {
          await context.session.instructions.entry.remove({ sessionID: input.sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
          statuses.delete(input.sessionID)
          await context.storage?.remove(statusKey(input.sessionID)).catch(() => undefined)
          ensureSystem()
        }
      } else if (previous?.text) {
        // Repair an entry removed outside the plugin without rewriting it on every request.
        if (await currentInstructionText(input.sessionID) !== previous.text) {
          await context.session.instructions.entry.put({ sessionID: input.sessionID, key: INSTRUCTION_KEY, value: previous.text })
        }
        // The instruction state is cached for the execution; make sure every later step of
        // the same agent turn still carries the block from the completed compaction.
        ensureSystem(previous.text)
      }
    } catch {
      // Keep the request working if the check fails.
    }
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
    clearImageCache()
    void watcher
    db?.close()
  }
}

function requireTemp(): string {
  return process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"
}

export default Plugin.define({ id: "max10240.recall", setup: setupRecall })
