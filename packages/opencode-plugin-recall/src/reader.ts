import { imageRefs, readMessages, type DB } from "./db.js"
import { parseAgentID, parseUserID, type DBMessage, type ImageRef, type Snapshot, type ToolCallDetail, type Turn } from "./types.js"

type MutableEvent =
  | { type: "text"; text: string }
  | { type: "tools"; calls: ToolCallDetail[] }

type MutableTurn = {
  seq: number
  createdAt: number
  userText: string
  images: ImageRef[]
  events: MutableEvent[]
}

function userContent(message: DBMessage): { text: string; images: ImageRef[] } {
  const text = typeof message.data.text === "string" ? message.data.text : ""
  const images = imageRefs(message)
  const placeholders = images.map((image) => `Image-${image.id}`)
  return { text: placeholders.length > 0 ? `${text}\n${placeholders.join(" ")}`.trim() : text, images }
}

function toolCall(part: Record<string, unknown>): ToolCallDetail | undefined {
  const name = typeof part.name === "string" ? part.name : undefined
  if (!name) return undefined
  const id = typeof part.id === "string" ? part.id : typeof part.call_id === "string" ? part.call_id : undefined
  const state = typeof part.state === "object" && part.state !== null ? (part.state as Record<string, unknown>) : undefined
  return { ...(id ? { id } : {}), name, ...(state ? { state } : {}) }
}

function appendParts(turn: MutableTurn, parts: readonly Record<string, unknown>[]) {
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      turn.events.push({ type: "text", text: part.text })
      continue
    }
    if (part.type !== "tool") continue
    const call = toolCall(part)
    if (!call) continue
    const last = turn.events[turn.events.length - 1]
    if (last?.type === "tools") last.calls.push(call)
    else turn.events.push({ type: "tools", calls: [call] })
  }
}

function toTurn(user: DBMessage, replies: readonly DBMessage[]): Turn {
  const { text, images } = userContent(user)
  const turn: MutableTurn = { seq: user.seq, createdAt: user.createdAt, userText: text, images, events: [] }
  for (const reply of replies) if (reply.type === "assistant") appendParts(turn, reply.parts)
  return turn
}

/** Read one user turn and its agent reply with bounded queries, without loading the transcript. */
export function readTurn(db: DB, sessionID: string, userSeq: number): Turn | undefined {
  const user = readMessages(db, sessionID, userSeq - 1, userSeq + 1).find((message) => message.type === "user" && message.seq === userSeq)
  if (!user) return undefined
  const row = db.query(
    "SELECT seq FROM session_message WHERE session_id = ? AND type = 'user' AND seq > ? ORDER BY seq ASC LIMIT 1",
    sessionID,
    userSeq,
  )[0]
  const before = row ? Number(row.seq) : Number.MAX_SAFE_INTEGER
  return toTurn(user, readMessages(db, sessionID, userSeq, before))
}

export function readAgentReply(db: DB, sessionID: string, value: string): Turn | undefined {
  const seq = parseAgentID(value)
  return seq === undefined ? undefined : readTurn(db, sessionID, seq)
}

export function readUserMessage(db: DB, sessionID: string, value: string): Turn | undefined {
  const seq = parseUserID(value)
  if (seq === undefined) return undefined
  const user = readMessages(db, sessionID, seq - 1, seq + 1).find((message) => message.type === "user" && message.seq === seq)
  return user ? toTurn(user, []) : undefined
}

/** Images from the tail a compaction kept verbatim: the context names them but carries no bytes or IDs. */
export function keptImageRefs(db: DB, sessionID: string, fromSeq: number, beforeSeq: number): ImageRef[] {
  return readMessages(db, sessionID)
    .filter((message) => message.type === "user" && message.seq >= fromSeq && message.seq < beforeSeq)
    .flatMap(imageRefs)
}

/** Turns are returned newest first so offset 0 is always the most recent conversation. */
export function buildSnapshot(db: DB, sessionID: string, beforeSeq?: number): Snapshot {
  const messages = readMessages(db, sessionID).filter((message) => beforeSeq === undefined || message.seq < beforeSeq)
  const mutable: MutableTurn[] = []
  let current: MutableTurn | undefined
  for (const message of messages) {
    if (message.type === "user") {
      if (current) mutable.push(current)
      const { text, images } = userContent(message)
      current = { seq: message.seq, createdAt: message.createdAt, userText: text, images, events: [] }
      continue
    }
    if (message.type !== "assistant" || !current) continue
    appendParts(current, message.parts)
  }
  if (current) mutable.push(current)
  const turns: Turn[] = mutable.reverse()
  return { sessionID, turns, total: mutable.length }
}

/** Map a stored user message ID from the context hook back to its stable seq. */
export function userSeqByMessageID(db: DB, sessionID: string, messageID: string): number | undefined {
  const row = db.query(
    "SELECT seq FROM session_message WHERE session_id = ? AND id = ? AND type = 'user' LIMIT 1",
    sessionID,
    messageID,
  )[0]
  return row ? Number(row.seq) : undefined
}
