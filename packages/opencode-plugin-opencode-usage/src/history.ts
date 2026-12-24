import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { responseIdFromNative } from "./capture.js"
import type { CostMessage } from "./session-cost.js"

export interface HistoryRow {
  readonly id: string
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly timeCreated: number
  readonly completedAt?: number
}

/** Lightweight diagnostics used by regressions to assert incremental query counts. */
export const historyReadStats = { rowsQueries: 0, rowsReturned: 0, modelQueries: 0 }

/** Resets diagnostic counters without changing data. */
export function resetHistoryReadStats() {
  historyReadStats.rowsQueries = 0
  historyReadStats.rowsReturned = 0
  historyReadStats.modelQueries = 0
}

const channels = ["latest", "dev", "beta", "next", "prod"]

/** Resolves the server SQLite database path the same way the memories plugin does. */
export function resolveHistoryDBPath(explicit?: string): string {
  if (typeof explicit === "string" && explicit.length > 0) return path.resolve(explicit)
  if (process.env.OPENCODE_DB) return path.resolve(process.env.OPENCODE_DB)
  const data = process.env.XDG_DATA_HOME
    ? path.join(process.env.XDG_DATA_HOME, "opencode")
    : path.join(os.homedir(), ".local", "share", "opencode")
  const channel = process.env.OPENCODE_CHANNEL ?? "latest"
  const disabled = process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" || process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
  const name = channels.includes(channel) || disabled ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`
  return path.join(data, name)
}

export type DBLike = { query(sql: string, ...params: unknown[]): Record<string, unknown>[]; close(): void }

export async function openReadonly(filePath: string): Promise<DBLike | undefined> {
  if (!fs.existsSync(filePath)) return undefined
  try {
    const sqlite = (await import("bun:sqlite")) as unknown as {
      Database: new (filename: string, options: Record<string, unknown>) => {
        query(sql: string): { all(...params: unknown[]): Record<string, unknown>[] }
        close(): void
      }
    }
    const db = new sqlite.Database(filePath, { readonly: true, strict: false })
    return { query: (sql, ...params) => db.query(sql).all(...params), close: () => db.close() }
  } catch {
    // Node runtimes use node:sqlite; fall through.
  }
  try {
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (filename: string, options: Record<string, unknown>) => {
        prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] }
        close(): void
      }
    }
    const db = new sqlite.DatabaseSync(filePath, { readonly: true })
    return { query: (sql, ...params) => db.prepare(sql).all(...params as never[]), close: () => db.close() }
  } catch {
    return undefined
  }
}

function parseData(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

export interface TerminalStepIdentity {
  readonly id: string
  readonly responseId?: string
}

export interface HistoryReader {
  rows(sessionID: string, afterSeq?: number): Promise<HistoryRow[]>
  /** Recovers the model ref of a just-finished assistant when a server restart missed its step.started event. */
  model(sessionID: string, messageID: string): Promise<{ providerID: string; id: string } | undefined>
  /** Recovers terminal step response identity for persisted raw captures after a restart. */
  terminalResponseIds(sessionID: string): Promise<TerminalStepIdentity[]>
  close(): void
}

/** Opens one reusable read-only connection; callers close it on cleanup. */
export async function openHistoryReader(dbPath: string): Promise<HistoryReader | undefined> {
  const db = await openReadonly(dbPath)
  if (!db) return undefined
  return {
    rows: async (sessionID, afterSeq) => {
      historyReadStats.rowsQueries++
      try {
        // Only terminal billable rows are read, and only the fields the
        // estimate needs are extracted in SQL: full row payloads (tool
        // output, content parts) never enter the JS heap. Running rows are
        // excluded so a later in-place completion at the same seq is still
        // picked up by seq > watermark.
        const select =
          "SELECT id, seq, type, time_created, " +
          "json_extract(data, '$.model.providerID') AS provider_id, " +
          "json_extract(data, '$.model.id') AS model_id, " +
          "json_extract(data, '$.cost') AS msg_cost, " +
          "json_extract(data, '$.status') AS msg_status, " +
          "json_extract(data, '$.time.completed') AS msg_completed_at, " +
          "json_extract(data, '$.tokens.input') AS tok_input, " +
          "json_extract(data, '$.tokens.output') AS tok_output, " +
          "json_extract(data, '$.tokens.reasoning') AS tok_reasoning, " +
          "json_extract(data, '$.tokens.cache.read') AS tok_cache_read, " +
          "json_extract(data, '$.tokens.cache.write') AS tok_cache_write " +
          "FROM session_message WHERE session_id = ? AND (" +
          "(type = 'assistant' AND json_extract(data, '$.time.completed') IS NOT NULL) OR " +
          "(type = 'compaction' AND json_extract(data, '$.status') = 'completed'))"
        const rows =
          afterSeq !== undefined && afterSeq > 0
            ? db.query(select + " AND seq > ? ORDER BY seq ASC", sessionID, afterSeq)
            : db.query(select + " ORDER BY seq ASC", sessionID)
        historyReadStats.rowsReturned += rows.length
        return rows.map((row) => ({
          id: String(row.id),
          seq: Number(row.seq ?? 0),
          type: String(row.type),
          data: {
            model: { providerID: row.provider_id ?? undefined, id: row.model_id ?? undefined },
            cost: typeof row.msg_cost === "number" ? row.msg_cost : undefined,
            status: typeof row.msg_status === "string" ? row.msg_status : undefined,
            tokens: {
              input: typeof row.tok_input === "number" ? row.tok_input : undefined,
              output: typeof row.tok_output === "number" ? row.tok_output : undefined,
              reasoning: typeof row.tok_reasoning === "number" ? row.tok_reasoning : undefined,
              cache: {
                read: typeof row.tok_cache_read === "number" ? row.tok_cache_read : undefined,
                write: typeof row.tok_cache_write === "number" ? row.tok_cache_write : undefined,
              },
            },
          },
          timeCreated: Number(row.time_created ?? 0),
          ...(typeof row.msg_completed_at === "number" ? { completedAt: row.msg_completed_at } : {}),
        }))
      } catch (error) {
        throw error
      }
    },
    model: async (sessionID, messageID) => {
      historyReadStats.modelQueries++
      try {
        const row = db.query(
          "SELECT json_extract(data, '$.model.providerID') AS provider_id, " +
            "json_extract(data, '$.model.id') AS model_id " +
            "FROM session_message WHERE session_id = ? AND id = ? LIMIT 1",
          sessionID,
          messageID,
        )[0]
        if (typeof row?.provider_id !== "string" || typeof row?.model_id !== "string") return undefined
        return { providerID: row.provider_id, id: row.model_id }
      } catch {
        return undefined
      }
    },
    terminalResponseIds: async (sessionID) => {
      try {
        const rows = db.query(
          "SELECT id, json_extract(data, '$.native') AS native " +
            "FROM session_message WHERE session_id = ? AND type = 'assistant' " +
            "AND json_extract(data, '$.time.completed') IS NOT NULL",
          sessionID,
        )
        return rows.map((row) => {
          let native: unknown = row.native
          if (typeof native === "string") {
            try {
              native = JSON.parse(native)
            } catch {
              native = undefined
            }
          }
          const responseId = responseIdFromNative(native)
          return { id: String(row.id), ...(responseId ? { responseId } : {}) }
        })
      } catch {
        return []
      }
    },
    close: () => db.close(),
  }
}

/**
 * Reads complete stored session history rows (optionally only rows after a
 * seq high-water mark) from the server database. This is the authoritative
 * message source: unlike the TUI client store, it never depends on which
 * transcript pages happen to be loaded. Returns [] when no database exists.
 */
export async function readSessionRows(dbPath: string, sessionID: string, afterSeq?: number): Promise<HistoryRow[]> {
  const reader = await openHistoryReader(dbPath)
  if (!reader) return []
  try {
    return await reader.rows(sessionID, afterSeq)
  } finally {
    reader.close()
  }
}

/** Converts a stored history row into the cost-estimation message shape. */
export function rowToCostMessage(row: HistoryRow): CostMessage {
  const data = row.data
  const tokens = data.tokens as CostMessage["tokens"]
  const model = data.model as CostMessage["model"]
  return {
    id: row.id,
    type: row.type,
    status: typeof data.status === "string" ? data.status : undefined,
    model,
    cost: typeof data.cost === "number" ? data.cost : undefined,
    tokens,
    time: { created: row.timeCreated, ...(row.completedAt === undefined ? {} : { completed: row.completedAt }) },
  }
}
