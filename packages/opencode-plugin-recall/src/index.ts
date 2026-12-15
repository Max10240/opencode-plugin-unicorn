import fs from "node:fs/promises"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { latestCompaction, openDB, resolveDBPath, type CompactionBoundary, type DB } from "./db.js"
import { RECALL_HEADER, agentDetail, renderRecall, userDetail } from "./format.js"
import { cleanupTempImages, recoverImage, sessionImageTempDir } from "./images.js"
import { buildSnapshot, keptImageRefs, readAgentReply, readUserMessage, userSeqByMessageID } from "./reader.js"
import { RecallRpc } from "./rpc.js"
import {
  AGENT_REPLY_TOOL,
  IMAGE_TOOL,
  INSTRUCTION_KEY,
  RECALL_FORMAT,
  USER_MESSAGE_TOOL,
  type RecallOptions,
  type RecallStatus,
} from "./types.js"

export { buildSnapshot } from "./reader.js"
export { renderRecall } from "./format.js"
export { recoverImage } from "./images.js"
export { resolveDBPath } from "./db.js"

const MEMORIES_INSTRUCTION_KEY = "memories.important"

function owns(context: Context, info: { location?: { directory?: string } } | undefined): boolean {
  const directory = info?.location?.directory
  return typeof directory === "string" && directory === context.location.directory
}

async function ownsSession(context: Context, sessionID: string, directory: string): Promise<boolean> {
  try {
    const info = await context.session.get({ sessionID })
    return info?.location?.directory === directory
  } catch {
    return false
  }
}

function fail(request: { error: (code: "invalid", message: string, metadata: Record<string, unknown>) => unknown }, message: string) {
  return request.error("invalid", message, {})
}

function turnSeqs(text: string): number[] {
  // Match rendered turn headers (anchor immediately followed by USER:), not a user message
  // that happens to contain a similar line.
  return [...new Set([...text.matchAll(/^--- \[U(\d+)\] \d{4}-\d{2}-\d{2}T[^\n]* ---\nUSER:/gm)].map((match) => Number(match[1])))].filter((seq) => Number.isSafeInteger(seq) && seq > 0)
}

function turnCount(text: string): number {
  const header = /^## Earlier conversation \((\d+) of \d+ user turns\)$/m.exec(text)
  return header ? Number(header[1]) : turnSeqs(text).length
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
  const database = async (): Promise<DB | undefined> => {
    if (db) return db
    db = await openDB(resolveDBPath(options))
    return db
  }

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

  const injectedText = async (sessionID: string, boundary: CompactionBoundary): Promise<string | undefined> => {
    const connection = await database()
    if (!connection) return undefined
    // Everything from keepID on is still in the agent context verbatim; only the summarized prefix is missing.
    const snapshot = buildSnapshot(connection, sessionID, boundary.keepSeq ?? boundary.seq)
    const keptImages = boundary.keepSeq !== undefined
      ? keptImageRefs(connection, sessionID, boundary.keepSeq, boundary.seq)
      : []
    if (snapshot.turns.length === 0 && keptImages.length === 0) return undefined
    return renderRecall(snapshot, {
      maxChars: options.maxChars,
      keptImages,
    })
  }

  const recordStatus = async (sessionID: string, text: string, compactionSeq = statuses.get(sessionID)?.compactionSeq ?? 0) => {
    const status: RecallStatus = {
      sessionID,
      updatedAt: Date.now(),
      format: RECALL_FORMAT,
      compactionSeq,
      text,
    }
    statuses.set(sessionID, status)
    try {
      await context.storage?.set(statusKey(sessionID), status as never)
    } catch {
      // Persistence is best-effort; memory still prevents repeats in this process.
    }
  }

  const rpc = typeof context.rpc?.register === "function"
    ? await context.rpc.register(RecallRpc, {
      usage: async (raw, request) => {
        const input = raw as { sessionID: string; directory: string }
        if (!await ownsSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
        const text = await currentInstructionText(input.sessionID) ?? ""
        return { turns: turnCount(text), chars: text.length }
      },
      panel: async (raw, request) => {
        const input = raw as { sessionID: string; directory: string }
        if (!await ownsSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
        const text = await currentInstructionText(input.sessionID) ?? ""
        const connection = await database()
        const turns = turnSeqs(text).map((seq) => {
          const turn = connection ? readUserMessage(connection, input.sessionID, `U${seq}`) : undefined
          return { seq, createdAt: turn?.createdAt ?? 0, text: turn?.userText ?? "" }
        })
        return { text, chars: text.length, turns }
      },
    })
    : undefined

  const tools = await context.tool.list()
  const hasTool = (name: string) => tools.some((tool) => tool.name === name)
  const toolRegistration = await context.tool.transform((editor) => {
    if (!hasTool(IMAGE_TOOL)) editor.add({
      name: IMAGE_TOOL,
      options: { codemode: true },
      description:
        "Recover images by ID from this session. Current session only; returns temporary file paths.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Image ID in the form U<seq>.<index>." },
            description: "Image IDs in the current session.",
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
      options: { codemode: true },
      description:
        "Read agent replies by ID from this session. Current session only; returns full JSON details with assistant text and raw tool call input/output.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Agent reply ID in the form A<seq>." },
            description: "Agent reply IDs in the current session.",
          },
        },
        required: ["ids"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const ids = (rawInput as { ids?: unknown })?.ids
        const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
        const result: Record<string, unknown | null> = {}
        const connection = await database()
        for (const id of list) {
          const turn = connection ? readAgentReply(connection, tool.sessionID, id) : undefined
          result[id] = turn ? agentDetail(turn) : null
        }
        return { content: JSON.stringify(result) }
      },
    })
    if (!hasTool(USER_MESSAGE_TOOL)) editor.add({
      name: USER_MESSAGE_TOOL,
      options: { codemode: true },
      description:
        "Read full user messages by ID from this session. Current session only; returns full JSON text and file metadata.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "User message ID in the form U<seq>." },
            description: "User message IDs in the current session.",
          },
        },
        required: ["ids"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const ids = (rawInput as { ids?: unknown })?.ids
        const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
        const result: Record<string, unknown | null> = {}
        const connection = await database()
        for (const id of list) {
          const turn = connection ? readUserMessage(connection, tool.sessionID, id) : undefined
          result[id] = turn ? userDetail(turn) : null
        }
        return { content: JSON.stringify(result) }
      },
    })
  })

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
              // The session row is already gone when the event is delivered; instruction rows are
              // removed by their session foreign-key cascade. Calling entry.remove here would fail
              // the session ownership check and block the remaining cleanup.
              statuses.delete(sessionID)
              await context.storage?.remove(statusKey(sessionID)).catch(() => undefined)
              await fs.rm(sessionImageTempDir(sessionID, options), { recursive: true, force: true }).catch(() => undefined)
              continue
            }
            if (!owns(context, await context.session.get({ sessionID }))) continue
            if (event.type === "session.revert.committed") {
              // Revert deletes image rows; remove cached files with them.
              await fs.rm(sessionImageTempDir(sessionID, options), { recursive: true, force: true }).catch(() => undefined)
              continue
            }
            if (event.type === "session.forked") {
              // A fork inherits instruction entries; the child must not inherit the parent's recall.
              await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
              // Remove an inherited Important memories entry even when the memories plugin is absent.
              await context.session.instructions.entry.remove({ sessionID, key: MEMORIES_INSTRUCTION_KEY }).catch(() => undefined)
              statuses.delete(sessionID)
              await context.storage?.remove(statusKey(sessionID)).catch(() => undefined)
              await fs.rm(sessionImageTempDir(sessionID, options), { recursive: true, force: true }).catch(() => undefined)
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

  const check = async (input: SessionContext) => {
    const connection = await database()
    if (!connection) return
    let failure: unknown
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
        await fs.rm(sessionImageTempDir(input.sessionID, options), { recursive: true, force: true }).catch(() => undefined)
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
    } catch (error) {
      failure = error
    }
    if (failure !== undefined) throw failure
  }

  const hook = await context.session.hook("context", async (input) => {
    // Transient DB/storage contention must not lose the block for this request: the check
    // only writes idempotent state, so retry it a bounded number of times before giving up.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await check(input)
        break
      } catch (error) {
        if (attempt === 2) {
          // Keep the request working if the check fails.
          console.warn(`Recall context update failed: ${error instanceof Error ? error.message : String(error)}`)
        } else {
          await sleep(100 * (attempt + 1))
        }
      }
    }
    const connection = await database()
    if (!connection) return
    try {
      const mediaMessages = input.messages.filter((message) => {
        if (message.role !== "user" || !Array.isArray(message.content)) return false
        return (message.content as { type?: string }[]).some((part) => part.type === "media")
      })
      // Most requests carry no media: do not read the transcript unless a message needs image IDs.
      if (mediaMessages.length > 0) {
        for (const message of mediaMessages) {
          const id = (message as { id?: string }).id
          if (!id) continue
          const seq = userSeqByMessageID(connection, input.sessionID, id)
          if (seq === undefined) continue
          const turn = readUserMessage(connection, input.sessionID, `U${seq}`)
          if (!turn?.images.length) continue
          const parts = message.content as unknown as { type?: string; text?: string }[]
          const ids = turn.images.map((image) => image.id)
          ;(message as unknown as { content: unknown[] }).content = [
            ...parts,
            { type: "text", text: `Image IDs: ${ids.join(", ")}` },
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
    rpc?.dispose()
    void watcher
    db?.close()
  }
}

export default Plugin.define({ id: "max10240.recall", setup: setupRecall })
