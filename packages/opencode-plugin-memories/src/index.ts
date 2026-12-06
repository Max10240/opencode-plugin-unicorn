import fs from "node:fs/promises"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { openDB, resolveDBPath, type DB } from "./db.js"
import { agentDetail, countMemoryBlocks, instructionNeedsRebuild, renderTurn, userDetail } from "./format.js"
import { cleanupTempImages, recoverImage, sessionImageTempDir } from "./images.js"
import { buildSnapshot, readAgentReply, readUserMessage } from "./reader.js"
import { MemoriesRpc } from "./rpc.js"
import {
  readState,
  removeState,
  storageKey,
  writeState,
  type MemoryEntry,
  type MemoryState,
} from "./store.js"
import {
  AGENT_REPLY_TOOL,
  DEFAULT_MAX_CHARS,
  IMAGE_TOOL,
  USER_MESSAGE_TOOL,
} from "./types.js"

export { MemoriesRpc } from "./rpc.js"
export { readState, writeState, storageKey } from "./store.js"

const INSTRUCTION_KEY = "memories.important"
const RECALL_INSTRUCTION_KEY = "recall.messages"

type Options = {
  enabled?: boolean
  dbPath?: string
  maxChars?: number
}
type RPCInput = {
  sessionID: string
  directory: string
  seqs?: number[]
  id?: string
  query?: string
}
type Rendered = { text: string; at: number; chars: number }
type Usage = {
  memory: { count: number; chars: number }
  recall: { turns: number; chars: number }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function ownSession(context: Context, sessionID: string, directory: string): Promise<boolean> {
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

const locks = new Map<string, Promise<void>>()

async function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const chain = previous.then(() => gate)
  locks.set(key, chain)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (locks.get(key) === chain) locks.delete(key)
  }
}

export async function setupMemories(context: Context) {
  const options = context.options as Options
  if (options.enabled === false) return async () => {}
  // Older hosts and test doubles may lack one of these APIs; stay inert instead of breaking them.
  if (
    typeof context.rpc?.register !== "function" ||
    typeof context.storage?.get !== "function" ||
    typeof context.tool?.transform !== "function" ||
    typeof context.event?.subscribe !== "function" ||
    typeof context.session?.instructions?.entry?.put !== "function" ||
    typeof context.session?.hook !== "function"
  ) return async () => {}

  let db: DB | undefined = await openDB(resolveDBPath(options))
  let dbFailure = db === undefined
  const database = async () => {
    if (db) return db
    db = await openDB(resolveDBPath(options))
    dbFailure = db === undefined
    return db
  }
  const maxChars = Math.max(1024, Math.floor(options.maxChars ?? DEFAULT_MAX_CHARS))
  const rendered = new Map<string, Rendered>()
  void cleanupTempImages(options)

  const headerFor = (mode: "text" | "reference") => [
    "## Important memories (curated by user)",
    "",
    ...(mode === "reference"
      ? [`Agent replies are referenced by A<seq>; read one with ${AGENT_REPLY_TOOL}({ ids: ["A12"] }).`]
      : []),
    `Image placeholders can be recovered with ${IMAGE_TOOL}({ ids: ["U12.0"] }).`,
    "",
  ].join("\n") + "\n"

  const instruction = async (sessionID: string, directory: string, state: MemoryState) => {
    const key = storageKey(directory, sessionID)
    if (state.entries.length === 0) {
      rendered.delete(key)
      await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
      return
    }
    const connection = await database()
    if (!connection) return
    const snapshot = buildSnapshot(connection, sessionID)
    const build = (mode: "text" | "reference") => {
      const blocks: string[] = []
      for (const entry of state.entries) {
        const turn = snapshot.turns.find((item) => item.seq === entry.seqs[0])
        if (!turn) continue
        blocks.push(`### Memory ${entry.id}\n${renderTurn(turn, { agent: mode })}`)
      }
      const text = `${headerFor(mode)}${blocks.join("\n\n---\n\n")}\n`
      return { blocks, text, chars: text.length }
    }
    let mode: "text" | "reference" = "text"
    let chosen = build(mode)
    if (chosen.chars > maxChars) {
      // Manual memories are never dropped. When the full agent text does not fit,
      // omit every agent reply and keep only stable A<seq> references.
      mode = "reference"
      chosen = build(mode)
    }
    if (chosen.blocks.length === 0) {
      rendered.delete(key)
      await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
      return
    }
    await context.session.instructions.entry.put({ sessionID, key: INSTRUCTION_KEY, value: chosen.text })
    rendered.set(key, {
      text: chosen.text,
      at: Date.now(),
      chars: chosen.chars,
    })
  }

  const instructionText = async (sessionID: string, key: string): Promise<string> => {
    if (typeof context.session.instructions.entry.list !== "function") return ""
    try {
      const entries = await context.session.instructions.entry.list({ sessionID }) as readonly { key: string; value: unknown }[]
      const value = entries.find((entry) => entry.key === key)?.value
      return typeof value === "string" ? value : ""
    } catch {
      return ""
    }
  }

  const usageOf = async (sessionID: string): Promise<Usage> => {
    const memoryText = await instructionText(sessionID, INSTRUCTION_KEY)
    const recallText = await instructionText(sessionID, RECALL_INSTRUCTION_KEY)
    const recallHeader = /^## Earlier conversation \((\d+) of \d+ user turns\)$/m.exec(recallText)
    return {
      memory: {
        count: countMemoryBlocks(memoryText),
        chars: memoryText.length,
      },
      recall: {
        // Old recall formats have no counted header; count rendered turn lines until they migrate.
        turns: recallHeader
          ? Number(recallHeader[1])
          : (recallText.match(/^--- \[U\d+\] \d{4}-\d{2}-\d{2}T/gm) ?? []).length,
        chars: recallText.length,
      },
    }
  }

  const rpc = await context.rpc.register(MemoriesRpc, {
    list: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      return { entries: (await readState(context, input.directory, input.sessionID)).entries }
    },
    messages: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      const connection = await database()
      if (!connection) return fail(request, "Session database unavailable")
      const snapshot = buildSnapshot(connection, input.sessionID)
      const query = input.query?.trim().toLowerCase() ?? ""
      const turns = snapshot.turns
        .filter((turn) => !query || turn.userText.toLowerCase().includes(query))
        .map((turn) => ({
          seq: turn.seq,
          createdAt: turn.createdAt,
          text: turn.userText,
          imageIDs: turn.images.map((image) => image.id),
          agent: turn.events.flatMap((event) => event.type === "text" ? [event.text] : []).join("\n\n").slice(0, 400),
          tools: turn.events.flatMap((event) => event.type === "tools" ? event.calls.map((call) => call.name) : []),
        }))
      return { turns }
    },
    add: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      const seqs = [...new Set(input.seqs ?? [])].filter((seq) => Number.isFinite(seq)).sort((a, b) => a - b)
      if (seqs.length === 0) return fail(request, "Select at least one user message")
      return withLock(storageKey(input.directory, input.sessionID), async () => {
      const state = await readState(context, input.directory, input.sessionID)
      const now = Date.now()
      const entries: MemoryEntry[] = seqs.map((seq) => ({
        id: crypto.randomUUID(),
        seqs: [seq],
        createdAt: now,
        updatedAt: now,
      }))
      state.entries.push(...entries)
      await writeState(context, input.directory, input.sessionID, state)
      await instruction(input.sessionID, input.directory, state)
      return { entries }
      })
    },
    remove: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      return withLock(storageKey(input.directory, input.sessionID), async () => {
      const state = await readState(context, input.directory, input.sessionID)
      state.entries = state.entries.filter((entry) => entry.id !== input.id!)
      await writeState(context, input.directory, input.sessionID, state)
      await instruction(input.sessionID, input.directory, state)
      return { ok: true }
      })
    },
    clear: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      return withLock(storageKey(input.directory, input.sessionID), async () => {
      await writeState(context, input.directory, input.sessionID, { entries: [] })
      rendered.delete(storageKey(input.directory, input.sessionID))
      await context.session.instructions.entry.remove({ sessionID: input.sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
      return { ok: true }
      })
    },
    usage: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      return await usageOf(input.sessionID)
    },
    preview: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      const key = storageKey(input.directory, input.sessionID)
      await instruction(input.sessionID, input.directory, await readState(context, input.directory, input.sessionID))
      const state = rendered.get(key)
      const usage = await usageOf(input.sessionID)
      const text = `${state?.text ?? "No memories are currently injected."}${dbFailure ? "\n[Database unavailable: check OPENCODE_DB or database schema]" : ""}`
      return {
        preview: {
          text,
          chars: state?.chars ?? usage.memory.chars,
          count: usage.memory.count,
          updatedAt: state?.at ?? 0,
          recall: usage.recall,
        },
      }
    },
  })

  const tools = await context.tool.list()
  const hasTool = (name: string) => tools.some((tool) => tool.name === name)
  const toolRegistration = await context.tool.transform((editor) => {
    if (!hasTool(IMAGE_TOOL)) editor.add({
      name: IMAGE_TOOL,
      options: { codemode: false },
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
      options: { codemode: false },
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
      options: { codemode: false },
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

  const contextHook = await context.session.hook("context", async (input) => {
    try {
      const directory = context.location.directory
      const state = await readState(context, directory, input.sessionID)
      let stale = false
      if (typeof context.session.instructions.entry.list === "function") {
        try {
          const entries = await context.session.instructions.entry.list({ sessionID: input.sessionID }) as readonly { key: string; value: unknown }[]
          const value = entries.find((entry) => entry.key === INSTRUCTION_KEY)?.value
          // An old-format instruction, a missing entry with live state, or an entry without state is fixed once.
          stale = state.entries.length === 0
            ? value !== undefined
            : instructionNeedsRebuild(value)
        } catch {
          // A failed read is handled as stale and rebuilt below.
          stale = true
        }
      }
      if (stale) await instruction(input.sessionID, directory, state)
    } catch {
      // Refresh is best-effort.
    }
  })

  const abort = new AbortController()
  const watcher = (async () => {
    while (!abort.signal.aborted) {
      try {
        for await (const event of context.event.subscribe({ signal: abort.signal, types: ["session.deleted", "session.revert.committed", "session.forked"] })) {
          const sessionID = (event.data as { sessionID?: string }).sessionID
          if (!sessionID) continue
          try {
            const eventDirectory = (event as { location?: { directory?: string } }).location?.directory
            const directory = event.type === "session.deleted"
              ? (eventDirectory ?? context.location.directory)
              : (await context.session.get({ sessionID }))?.location?.directory
            if (typeof directory !== "string" || directory !== context.location.directory) continue
            if (event.type === "session.revert.committed") {
              await fs.rm(sessionImageTempDir(sessionID, options), { recursive: true, force: true }).catch(() => undefined)
              const state = await readState(context, directory, sessionID)
              const connection = await database()
              if (connection) {
                const alive = new Set(buildSnapshot(connection, sessionID).turns.map((turn) => turn.seq))
                const kept = state.entries.filter((entry) => alive.has(entry.seqs[0]))
                if (kept.length !== state.entries.length) {
                  state.entries = kept
                  await writeState(context, directory, sessionID, state)
                }
              }
              await instruction(sessionID, directory, state)
              continue
            }
            if (event.type === "session.forked") {
              // A fork inherits instruction entries; curated memories belong to the parent only.
              await fs.rm(sessionImageTempDir(sessionID, options), { recursive: true, force: true }).catch(() => undefined)
              await removeState(context, directory, sessionID)
              rendered.delete(storageKey(directory, sessionID))
              await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
              continue
            }
            await fs.rm(sessionImageTempDir(sessionID, options), { recursive: true, force: true }).catch(() => undefined)
            await removeState(context, directory, sessionID)
            rendered.delete(storageKey(directory, sessionID))
            // The session row is already gone when the event is delivered; its instruction entry
            // is removed by the session foreign-key cascade. Calling entry.remove would fail the
            // session ownership check and block the cleanup that follows.
            continue
          } catch {
            // Session may already be gone.
          }
        }
      } catch (error) {
        if (abort.signal.aborted) break
        void error
        await sleep(500)
      }
    }
  })()

  return async () => {
    abort.abort()
    contextHook.dispose()
    rpc.dispose()
    toolRegistration?.dispose()
    void watcher
    db?.close()
  }
}

export default Plugin.define({ id: "max10240.memories", setup: setupMemories })
