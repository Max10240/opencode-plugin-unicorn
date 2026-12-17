import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { DBMessage, ImageRef, RecallOptions } from "./types.js"

type Row = Record<string, unknown>

export type DB = {
  query(sql: string, ...params: unknown[]): Row[]
  close(): void
}

const channels = ["latest", "dev", "beta", "next", "prod"]

export function resolveDBPath(options: RecallOptions = {}): string {
  if (typeof options.dbPath === "string" && options.dbPath.length > 0) return path.resolve(options.dbPath)
  if (process.env.OPENCODE_DB) return path.resolve(process.env.OPENCODE_DB)
  const data = process.env.XDG_DATA_HOME
    ? path.join(process.env.XDG_DATA_HOME, "opencode")
    : path.join(os.homedir(), ".local", "share", "opencode")
  const channel = process.env.OPENCODE_CHANNEL ?? "latest"
  const disabled = process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" || process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
  const name = channels.includes(channel) || disabled ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`
  return path.join(data, name)
}

/** Opens a second, read-only connection to the same SQLite file the running server uses. */
export async function openDB(filePath: string): Promise<DB | undefined> {
  if (!fs.existsSync(filePath)) return undefined
  try {
    const sqlite = (await import("bun:sqlite")) as unknown as {
      Database: new (filename: string, options: Record<string, unknown>) => {
        query(sql: string): { all(...params: unknown[]): Row[] }
        close(): void
      }
    }
    const db = new sqlite.Database(filePath, { readonly: true, strict: false })
    db.query("PRAGMA busy_timeout = 5000").all()
    return { query: (sql, ...params) => db.query(sql).all(...params), close: () => db.close() }
  } catch {
    // Node runtimes use node:sqlite; fall through.
  }
  try {
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (filename: string, options: Record<string, unknown>) => {
        prepare(sql: string): { all(...params: unknown[]): Row[] }
        close(): void
      }
    }
    const db = new sqlite.DatabaseSync(filePath, { readonly: true })
    db.prepare("PRAGMA busy_timeout = 5000").all()
    return { query: (sql, ...params) => db.prepare(sql).all(...params), close: () => db.close() }
  } catch {
    return undefined
  }
}

function parseJSON(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Raw, uncompacted transcript: session_message is authoritative and has no compaction boundary. */
export function readMessages(db: DB, sessionID: string, afterSeq?: number, beforeSeq?: number): DBMessage[] {
  const filters = ["session_id = ?"]
  const params: unknown[] = [sessionID]
  if (afterSeq !== undefined) {
    filters.push("seq > ?")
    params.push(afterSeq)
  }
  if (beforeSeq !== undefined) {
    filters.push("seq < ?")
    params.push(beforeSeq)
  }
  const rows = db.query(
    `SELECT id, seq, type, data, time_created FROM session_message WHERE ${filters.join(" AND ")} ORDER BY seq ASC`,
    ...params,
  )
  const ids = rows.map((row) => String(row.id))
  const partRows = afterSeq === undefined && beforeSeq === undefined
    ? db.query(
        "SELECT message_id, ordinal, type, call_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal ASC",
        sessionID,
      )
    : ids.length === 0
      ? []
      : db.query(
          `SELECT message_id, ordinal, type, call_id, data FROM session_part WHERE session_id = ? AND message_id IN (${ids.map(() => "?").join(",")}) ORDER BY message_id, ordinal ASC`,
          sessionID,
          ...ids,
        )
  const parts = new Map<string, Record<string, unknown>[]>()
  for (const row of partRows) {
    const messageID = String(row.message_id)
    const list = parts.get(messageID) ?? []
    list.push({ ...parseJSON(row.data), type: String(row.type), call_id: row.call_id })
    parts.set(messageID, list)
  }
  return rows.map((row) => {
    const data = parseJSON(row.data)
    const split = parts.get(String(row.id)) ?? []
    // Imported and legacy rows keep assistant content inline instead of in session_part.
    const inline = Array.isArray(data.content) ? (data.content as Record<string, unknown>[]) : []
    const seen = new Set(split.map((part) => `${String(part.type)}:${String(part.call_id ?? "")}:${String(part.id ?? "")}`))
    const extra = inline.filter((part) => !seen.has(`${String(part.type)}:${String(part.call_id ?? part.id ?? "")}:${String(part.id ?? "")}`))
    return {
      id: String(row.id),
      seq: Number(row.seq),
      type: String(row.type),
      createdAt: Number(row.time_created ?? 0),
      data,
      parts: [...split, ...extra],
    }
  })
}

function filesOf(message: DBMessage): Record<string, unknown>[] {
  const files = message.data.files
  return Array.isArray(files) ? (files as Record<string, unknown>[]) : []
}

export function isImage(file: Record<string, unknown>): boolean {
  return typeof file.mime === "string" && file.mime.startsWith("image/")
}

/** Stable ID: U<db seq>.<image index in that user message>. */
export function imageRefs(message: DBMessage): ImageRef[] {
  const refs: ImageRef[] = []
  let index = 0
  for (const file of filesOf(message)) {
    if (!isImage(file)) continue
    const data = typeof file.data === "string" ? file.data : undefined
    const uri = typeof file.uri === "string" ? file.uri : undefined
    refs.push({
      id: `U${message.seq}.${index}`,
      seq: message.seq,
      index,
      mime: String(file.mime ?? "application/octet-stream"),
      ...(typeof file.name === "string" ? { name: file.name } : {}),
      ...(data ? { data } : {}),
      ...(uri ? { uri } : {}),
    })
    index++
  }
  return refs
}

export function imageBytes(db: DB, ref: ImageRef): { bytes: Uint8Array; mime: string } | undefined {
  if (ref.data) return { bytes: Buffer.from(ref.data, "base64"), mime: ref.mime }
  if (typeof ref.uri === "string" && ref.uri.startsWith("media:")) {
    const hash = ref.uri.slice("media:".length)
    let row: Row | undefined
    try {
      row = db.query("SELECT data, mime FROM blob WHERE hash = ?", hash)[0]
    } catch {
      // Newer databases may only carry blob_v2; the async fallback reads it.
    }
    const data = row?.data
    if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
      return { bytes: new Uint8Array(data), mime: String(row?.mime ?? ref.mime) }
    }
    if (typeof data === "string") return { bytes: Buffer.from(data, "base64"), mime: String(row?.mime ?? ref.mime) }
  }
  return undefined
}

/** Directory holding the content-addressed files of the newer blob_v2 store. */
export function blobDirectory(options: RecallOptions = {}): string {
  if (typeof options.blobDir === "string" && options.blobDir.length > 0) return path.resolve(options.blobDir)
  const data = process.env.XDG_DATA_HOME
    ? path.join(process.env.XDG_DATA_HOME, "opencode")
    : path.join(os.homedir(), ".local", "share", "opencode")
  return path.join(data, "blobs")
}

/**
 * Reads a media:<sha256> reference stored by the newer blob_v2 table, whose bytes live in
 * <data>/blobs/<hash>. Returns undefined on older databases without that table or file.
 */
export async function blobImageBytes(
  db: DB,
  ref: ImageRef,
  options: RecallOptions = {},
): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
  if (typeof ref.uri !== "string" || !ref.uri.startsWith("media:")) return undefined
  const hash = ref.uri.slice("media:".length)
  if (!/^[0-9a-f]{64}$/i.test(hash)) return undefined
  let row: Row | undefined
  try {
    row = db.query("SELECT hash, mime FROM blob_v2 WHERE hash = ? LIMIT 1", hash)[0]
  } catch {
    return undefined
  }
  if (!row || String(row.hash) !== hash) return undefined
  try {
    const bytes = await fs.promises.readFile(path.join(blobDirectory(options), hash))
    return { bytes: new Uint8Array(bytes), mime: typeof row.mime === "string" ? row.mime : ref.mime }
  } catch {
    return undefined
  }
}

export type CompactionBoundary = {
  /** Seq of the newest completed compaction. */
  seq: number
  /** Seq of the first message the compaction kept verbatim; everything before it was only summarized. */
  keepSeq?: number
}

/** The newest completed compaction and the start of the tail it kept beside the summary. */
export function latestCompaction(db: DB, sessionID: string): CompactionBoundary | undefined {
  const row = db.query(
    "SELECT seq, data FROM session_message WHERE session_id = ? AND type = 'compaction' AND json_extract(data, '$.status') = 'completed' ORDER BY seq DESC LIMIT 1",
    sessionID,
  )[0]
  if (!row) return undefined
  const data = parseJSON(row.data)
  const metadata = typeof data.metadata === "object" && data.metadata !== null ? (data.metadata as Record<string, unknown>) : {}
  const keepID = typeof metadata.keepID === "string" ? metadata.keepID : undefined
  if (!keepID) return { seq: Number(row.seq) }
  const kept = db.query("SELECT seq FROM session_message WHERE session_id = ? AND id = ? LIMIT 1", sessionID, keepID)[0]
  return { seq: Number(row.seq), ...(kept ? { keepSeq: Number(kept.seq) } : {}) }
}
