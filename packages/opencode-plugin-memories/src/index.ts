import fs from "node:fs/promises"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { openDB, readMessages, resolveDBPath, type DB } from "./db.js"
import { fitBlocks } from "./budget.js"
import { buildDetail } from "./detail.js"
import { renderAgentReply, renderTurn, renderUserMessage } from "./format.js"
import { exposedIDs } from "./ids.js"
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
  DEFAULT_AGENT_MODE,
  DEFAULT_MAX_DETAIL_CHARS,
  DEFAULT_MAX_USER_CHARS,
  IMAGE_TOOL,
  USER_MESSAGE_TOOL,
  type AgentMode,
} from "./types.js"

export { MemoriesRpc } from "./rpc.js"
export { readState, writeState, storageKey } from "./store.js"

const INSTRUCTION_KEY = "memories.important"
const DEFAULT_MAX_CHARS = 50_000

type Options = {
  enabled?: boolean
  dbPath?: string
  maxTurns?: number
  maxChars?: number
  maxUserChars?: number
  maxDetailChars?: number
  agentMode?: AgentMode
  maxTextChars?: number
  tempTTLms?: number
}
type RPCInput = {
  sessionID: string
  directory: string
  seqs?: number[]
  id?: string
  note?: string
  tags?: string[]
  ttlMs?: number
  clearExpiry?: boolean
  query?: string
  imageOnly?: boolean
}
type Rendered = { text: string; at: number }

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
  const maxTurns = Math.max(200, Math.floor(options.maxTurns ?? 5_000))
  const maxChars = Math.max(512, Math.floor(options.maxChars ?? DEFAULT_MAX_CHARS))
  const maxUserChars = Math.max(512, Math.floor(options.maxUserChars ?? DEFAULT_MAX_USER_CHARS))
  const maxDetailChars = Math.max(1_000, Math.floor(options.maxDetailChars ?? DEFAULT_MAX_DETAIL_CHARS))
  const agentMode: AgentMode = options.agentMode ?? DEFAULT_AGENT_MODE
  const rendered = new Map<string, Rendered>()
  void cleanupTempImages(options)

  const instruction = async (sessionID: string, directory: string, state: MemoryState) => {
    const key = storageKey(directory, sessionID)
    if (state.entries.length === 0) {
      rendered.delete(key)
      await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
      return
    }
    const connection = await database()
    if (!connection) return
    const snapshot = buildSnapshot(connection, sessionID, maxTurns)
    const build = (entries: readonly MemoryEntry[]) => {
      const blocks: string[] = []
      for (const entry of entries) {
        const selected = snapshot.turns.filter((turn) => entry.seqs.includes(turn.seq)).sort((a, b) => a.seq - b.seq)
        if (selected.length === 0) continue
        const tags = entry.tags?.length ? ` [${entry.tags.join(", ")}]` : ""
        blocks.push(`### Memory ${entry.id}${tags}\n${entry.note ? `${entry.note}\n` : ""}${selected.map((turn) => renderTurn(turn, {
          maxTextChars: options.maxTextChars,
          maxUserChars,
          agentMode,
        })).join("\n\n")}`)
      }
      return blocks
    }
    const header = [
      "## Important memories (curated by user)",
      "",
      `User messages are verbatim. Agent replies are referenced by A<seq>; read one with ${AGENT_REPLY_TOOL}({ ids: ["A12"] }).`,
      `A truncated user message can be read with ${USER_MESSAGE_TOOL}({ ids: ["U12"] }).`,
      `Image placeholders can be recovered with ${IMAGE_TOOL}({ ids: ["U12.0"] }).`,
      "",
    ].join("\n") + "\n"
    const fitted = fitBlocks(build(state.entries), maxChars, header)
    const blocks = fitted.blocks
    const omitted = fitted.omitted
    if (blocks.length === 0) {
      rendered.delete(key)
      await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }).catch(() => undefined)
      return
    }
    const note = omitted > 0 ? `\n[${omitted} older memories omitted to fit the context budget.]\n` : ""
    const text = `${header}${blocks.join("\n\n---\n\n")}${note}\n`
    await context.session.instructions.entry.put({ sessionID, key: INSTRUCTION_KEY, value: text })
    rendered.set(key, { text, at: Date.now() })
  }

  const allowedIDs = async (sessionID: string): Promise<Set<string>> => {
    if (typeof context.session.instructions.entry.list !== "function") return new Set()
    try {
      const entries = await context.session.instructions.entry.list({ sessionID }) as readonly { key: string; value: unknown }[]
      const value = entries.find((entry) => entry.key === INSTRUCTION_KEY)?.value
      return typeof value === "string" ? exposedIDs(value) : new Set()
    } catch {
      return new Set()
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
      const snapshot = buildSnapshot(connection, input.sessionID, maxTurns)
      const query = input.query?.trim().toLowerCase() ?? ""
      const turns = snapshot.turns
        .filter((turn) => !query || turn.userText.toLowerCase().includes(query))
        .filter((turn) => !input.imageOnly || turn.images.length > 0)
        .map((turn) => ({
          seq: turn.seq,
          createdAt: turn.createdAt,
          text: turn.userText,
          imageIDs: turn.images.map((image) => image.id),
          agent: turn.assistantText.join("\n\n").slice(0, 400),
          tools: turn.calls.map((call) => call.name),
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
      const ttl = Number.isFinite(input.ttlMs) && (input.ttlMs ?? 0) > 0 ? input.ttlMs : undefined
      const entry: MemoryEntry = {
        id: crypto.randomUUID(),
        seqs,
        ...(input.note ? { note: input.note } : {}),
        ...(input.tags?.length ? { tags: input.tags.filter((tag) => typeof tag === "string") } : {}),
        ...(ttl ? { expiresAt: now + ttl } : {}),
        createdAt: now,
        updatedAt: now,
      }
      state.entries.push(entry)
      await writeState(context, input.directory, input.sessionID, state)
      await instruction(input.sessionID, input.directory, state)
      return { entry }
      })
    },
    update: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      return withLock(storageKey(input.directory, input.sessionID), async () => {
      const state = await readState(context, input.directory, input.sessionID)
      const entry = state.entries.find((item) => item.id === input.id!)
      if (!entry) return fail(request, "Memory not found")
      if (typeof input.note === "string") entry.note = input.note
      if (Array.isArray(input.tags)) entry.tags = input.tags.filter((tag) => typeof tag === "string")
      const ttl = Number.isFinite(input.ttlMs) && (input.ttlMs ?? 0) > 0 ? input.ttlMs : undefined
      if (ttl) entry.expiresAt = Date.now() + ttl
      else if (input.clearExpiry === true) delete entry.expiresAt
      entry.updatedAt = Date.now()
      await writeState(context, input.directory, input.sessionID, state)
      await instruction(input.sessionID, input.directory, state)
      return { entry }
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
    detail: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      const connection = await database()
      if (!connection) return fail(request, "Session database unavailable")
      const state = await readState(context, input.directory, input.sessionID)
      const entry = state.entries.find((item) => item.id === input.id!)
      if (!entry) return fail(request, "Memory not found")
      const messages = readMessages(connection, input.sessionID)
      const tags = entry.tags?.length ? `[${entry.tags.join(", ")}]\n` : ""
      return { text: `${tags}${buildDetail(messages, entry.seqs, entry.note)}` }
    },
    preview: async (raw, request) => {
      const input = raw as RPCInput
      if (!await ownSession(context, input.sessionID, input.directory)) return fail(request, "Session not in directory")
      const key = storageKey(input.directory, input.sessionID)
      await instruction(input.sessionID, input.directory, await readState(context, input.directory, input.sessionID))
      const state = rendered.get(key)
      const text = `${state?.text ?? "No memories are currently injected."}${dbFailure ? "\n[Database unavailable: check OPENCODE_DB or database schema]" : ""}`
      return {
        preview: {
          text,
          chars: text.length,
          estimatedTokens: Math.ceil(text.length / 4),
          updatedAt: state?.at ?? 0,
          count: (text.match(/### Memory /g) ?? []).length,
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
        "Recover images shown by ID in this session's Important memories instruction. Current session only; returns temporary file paths.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Image ID in the form U<seq>.<index>." },
            description: "Image IDs shown in this session's Important memories instruction.",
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
        const allowed = await allowedIDs(tool.sessionID)
        for (const id of list) {
          const recovered = connection && allowed.has(id)
            ? await recoverImage(connection, tool.sessionID, id, options)
            : undefined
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
        "Read agent replies shown by ID in this session's Important memories instruction. Current session only; returns assistant text and tool call summaries.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "Agent reply ID in the form A<seq>." },
            description: "Agent reply IDs shown in this session's Important memories instruction.",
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
        const allowed = await allowedIDs(tool.sessionID)
        for (const id of list) {
          const turn = connection && allowed.has(id) ? readAgentReply(connection, tool.sessionID, id) : undefined
          result[id] = turn ? renderAgentReply(turn, maxDetailChars) : null
        }
        return { content: JSON.stringify(result) }
      },
    })
    if (!hasTool(USER_MESSAGE_TOOL)) editor.add({
      name: USER_MESSAGE_TOOL,
      options: { codemode: false },
      description:
        "Read full user messages shown by ID in this session's Important memories instruction. Current session only; use when the displayed text was truncated.",
      input: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", description: "User message ID in the form U<seq>." },
            description: "User message IDs shown in this session's Important memories instruction.",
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
        const allowed = await allowedIDs(tool.sessionID)
        for (const id of list) {
          const turn = connection && allowed.has(id) ? readUserMessage(connection, tool.sessionID, id) : undefined
          result[id] = turn ? renderUserMessage(turn, maxDetailChars) : null
        }
        return { content: JSON.stringify(result) }
      },
    })
  })

  // TTL expiry is applied on the next model request even when the panel is closed.
  const contextHook = await context.session.hook("context", async (input) => {
    try {
      const directory = context.location.directory
      const key = storageKey(directory, input.sessionID)
      const raw = await context.storage.get(key)
      const rawCount = typeof raw === "object" && raw !== null && Array.isArray((raw as MemoryState).entries)
        ? (raw as MemoryState).entries.length
        : 0
      const state = await readState(context, directory, input.sessionID)
      let stale = false
      if (typeof context.session.instructions.entry.list === "function") {
        try {
          const entries = await context.session.instructions.entry.list({ sessionID: input.sessionID }) as readonly { key: string; value: unknown }[]
          const value = entries.find((entry) => entry.key === INSTRUCTION_KEY)?.value
          // An old-format instruction, a missing entry with live state, or an entry without state is fixed once.
          stale = state.entries.length === 0
            ? value !== undefined
            : value === undefined || typeof value !== "string" || !value.includes(AGENT_REPLY_TOOL)
        } catch {
          // A failed read is handled as stale and rebuilt below.
          stale = true
        }
      }
      const expired = rawCount !== state.entries.length
      // Persist the TTL-pruned state, otherwise every later request sees the same stale count
      // and rebuilds the whole instruction again.
      if (expired) await writeState(context, directory, input.sessionID, state)
      if (expired || stale) await instruction(input.sessionID, directory, state)
    } catch {
      // TTL refresh is best-effort.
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
                const alive = new Set(buildSnapshot(connection, sessionID, maxTurns).turns.map((turn) => turn.seq))
                let changed = false
                state.entries = state.entries.flatMap((entry) => {
                  const seqs = entry.seqs.filter((seq) => alive.has(seq))
                  if (seqs.length === 0) {
                    changed = true
                    return []
                  }
                  if (seqs.length !== entry.seqs.length) {
                    changed = true
                    return [{ ...entry, seqs }]
                  }
                  return [entry]
                })
                if (changed) await writeState(context, directory, sessionID, state)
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
