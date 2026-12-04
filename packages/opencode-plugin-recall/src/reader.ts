import { imageRefs, readMessages, type DB } from "./db.js"
import { toolSummary } from "./format.js"
import { DEFAULT_MAX_TURNS, parseAgentID, parseUserID, type DBMessage, type ImageRef, type Snapshot, type ToolCallSummary, type Turn } from "./types.js"

type MutableTurn = {
  seq: number
  createdAt: number
  userText: string
  images: ImageRef[]
  assistantText: string[]
  calls: ToolCallSummary[]
  counts: { commands: number; edits: number; reads: number }
}

function count(name: string, key: "commands" | "edits" | "reads") {
  if (key === "commands") return ["shell", "bash", "execute", "codemode", "task", "subagent"].includes(name)
  if (key === "edits") return ["write", "edit", "apply_patch", "notepad_write", "notepad_edit", "notebook_edit"].includes(name)
  return ["read", "grep", "glob", "list", "view"].includes(name)
}

function userContent(message: DBMessage): { text: string; images: ImageRef[] } {
  const text = typeof message.data.text === "string" ? message.data.text : ""
  const images = imageRefs(message)
  const placeholders = images.map((image) => `Image-${image.id}`)
  return { text: placeholders.length > 0 ? `${text}\n${placeholders.join(" ")}`.trim() : text, images }
}

function appendReply(turn: MutableTurn, message: DBMessage) {
  for (const part of message.parts) {
    if (part.type === "text" && typeof part.text === "string") turn.assistantText.push(part.text)
    else if (part.type === "tool") {
      const summary = toolSummary(part)
      if (summary) {
        turn.calls.push(summary)
        if (count(summary.name, "commands")) turn.counts.commands++
        else if (count(summary.name, "edits")) turn.counts.edits++
        else if (count(summary.name, "reads")) turn.counts.reads++
      }
    }
  }
}

function toTurn(user: DBMessage, replies: readonly DBMessage[]): Turn {
  const { text, images } = userContent(user)
  const turn: MutableTurn = {
    seq: user.seq,
    createdAt: user.createdAt,
    userText: text,
    images,
    assistantText: [],
    calls: [],
    counts: { commands: 0, edits: 0, reads: 0 },
  }
  for (const reply of replies) if (reply.type === "assistant") appendReply(turn, reply)
  return { ...turn }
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
export function buildSnapshot(db: DB, sessionID: string, maxTurns = DEFAULT_MAX_TURNS, beforeSeq?: number): Snapshot {
  // A compaction boundary summarizes everything before its kept tail, so only that range is missing
  // from the agent context. Messages at or after it are either kept verbatim or newer work.
  const messages = readMessages(db, sessionID).filter((message) => beforeSeq === undefined || message.seq < beforeSeq)
  const mutable: MutableTurn[] = []
  let current: MutableTurn | undefined
  for (const message of messages) {
    if (message.type === "user") {
      if (current) mutable.push(current)
      const { text, images } = userContent(message)
      current = { seq: message.seq, createdAt: message.createdAt, userText: text, images, assistantText: [], calls: [], counts: { commands: 0, edits: 0, reads: 0 } }
      continue
    }
    if (message.type !== "assistant" || !current) continue
    for (const part of message.parts) {
      if (part.type === "text" && typeof part.text === "string") current.assistantText.push(part.text)
      else if (part.type === "tool") {
        const summary = toolSummary(part)
        if (summary) {
          current.calls.push(summary)
          if (count(summary.name, "commands")) current.counts.commands++
          else if (count(summary.name, "edits")) current.counts.edits++
          else if (count(summary.name, "reads")) current.counts.reads++
        }
      }
    }
  }
  if (current) mutable.push(current)
  const turns: Turn[] = mutable.reverse().slice(0, maxTurns).map((turn) => ({ ...turn }))
  return { sessionID, turns, total: mutable.length }
}

export function findUserMessage(db: DB, sessionID: string, seq: number): DBMessage | undefined {
  return readMessages(db, sessionID, seq - 1, seq + 1).find((message) => message.type === "user" && message.seq === seq)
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
