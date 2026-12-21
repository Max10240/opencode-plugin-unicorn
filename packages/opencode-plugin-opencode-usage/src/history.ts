import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { CostMessage } from "./session-cost.js"

export interface HistoryRow {
  readonly id: string
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly timeCreated: number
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

type DBLike = { query(sql: string, ...params: unknown[]): Record<string, unknown>[]; close(): void }

async function openReadonly(filePath: string): Promise<DBLike | undefined> {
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

export interface HistoryReader {
  rows(sessionID: string, afterSeq?: number): Promise<HistoryRow[]>
  close(): void
}

/** Opens one reusable read-only connection; callers close it on cleanup. */
export async function openHistoryReader(dbPath: string): Promise<HistoryReader | undefined> {
  const db = await openReadonly(dbPath)
  if (!db) return undefined
  return {
    rows: async (sessionID, afterSeq) => {
      try {
        // Only billable message types are read, and only the fields the
        // estimate needs are extracted in SQL: full row payloads (tool
        // output, content parts) never enter the JS heap, so even very long
        // sessions stay cheap to scan. JSON parsing stays in SQLite.
        const select =
          "SELECT id, seq, type, time_created, " +
          "json_extract(data, '$.model.providerID') AS provider_id, " +
          "json_extract(data, '$.model.id') AS model_id, " +
          "json_extract(data, '$.cost') AS msg_cost, " +
          "json_extract(data, '$.status') AS msg_status, " +
          "json_extract(data, '$.tokens.input') AS tok_input, " +
          "json_extract(data, '$.tokens.output') AS tok_output, " +
          "json_extract(data, '$.tokens.reasoning') AS tok_reasoning, " +
          "json_extract(data, '$.tokens.cache.read') AS tok_cache_read, " +
          "json_extract(data, '$.tokens.cache.write') AS tok_cache_write " +
          "FROM session_message WHERE session_id = ? AND type IN ('assistant', 'compaction')"
        const rows =
          afterSeq !== undefined && afterSeq > 0
            ? db.query(select + " AND seq > ? ORDER BY seq ASC", sessionID, afterSeq)
            : db.query(select + " ORDER BY seq ASC", sessionID)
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
        }))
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
    time: { created: row.timeCreated },
  }
}
