import { matchText, parseQuery, type MatchRange } from "./query.js"

export type Message = {
  id: string
  type: string
  text?: string
  agent?: string
  time?: { created?: number }
  status?: string
  content?: readonly { type: string; text?: string }[]
}
export type Entry = {
  key: string
  messageID: string
  role: "user" | "assistant"
  ordinal?: number
  agent?: string
  text: string
  folded: string
  created: number
}
export type Match = Entry & {
  preview: string
  ranges: readonly MatchRange[]
  matchKind: "message-start" | "part"
  beforeCompaction: boolean
  reverted: boolean
}
export type SearchResult = { matches: Match[]; total: number; error?: string }
export const MAX_QUERY_CHARS = 256

export function queuedMessage(messageID: string, pending: readonly { id: string; type: string }[]) {
  return pending.some((item) => item.type === "user" && item.id === messageID)
}

export function entriesFor(message: Message): Entry[] {
  if (message.type !== "user" && message.type !== "assistant") return []
  const base = { messageID: message.id, created: message.time?.created ?? 0, agent: message.agent }
  if (message.type === "user") {
    const text = message.text ?? ""
    return text.trim() ? [{ ...base, key: `${message.id}:user`, role: "user", text, folded: text.toLowerCase() }] : []
  }
  let ordinal = 0
  return (message.content ?? []).flatMap((part): Entry[] => {
    if (part.type !== "text") return []
    const index = ordinal++
    const text = part.text ?? ""
    return text.trim() ? [{ ...base, key: `${message.id}:text:${index}`, role: "assistant", ordinal: index, text, folded: text.toLowerCase() }] : []
  })
}

export class TranscriptIndex {
  private records = new Map<string, Entry[]>()
  private ordered: Entry[] | undefined
  private count = 0
  compactionTime: number | undefined
  revertID: string | undefined
  revertCreated: number | undefined
  get size() { return this.count }
  clear() { this.records.clear(); this.count = 0; this.ordered = undefined; this.compactionTime = undefined; this.revertID = undefined; this.revertCreated = undefined }
  upsert(message: Message) {
    // A revert boundary is identified by message, not by ID order: forked ids are not lexicographic.
    if (message.id === this.revertID && message.time?.created !== undefined) this.revertCreated = message.time.created
    if (message.type === "compaction" && message.status === "completed") {
      const previous = this.compactionTime
      this.compactionTime = Math.max(this.compactionTime ?? 0, message.time?.created ?? 0)
      return previous !== this.compactionTime
    }
    const previous = this.records.get(message.id)
    const next = entriesFor(message)
    if (!next.length && !previous) return false
    if (previous?.length === next.length && next.every((entry, index) => entry.key === previous[index].key && entry.text === previous[index].text && entry.created === previous[index].created && entry.agent === previous[index].agent)) return false
    this.count += next.length - (previous?.length ?? 0)
    this.records.set(message.id, next)
    this.ordered = undefined
    return true
  }
  entries() {
    return this.ordered ??= [...this.records.values()].flat().sort((a, b) => b.created - a.created || b.messageID.localeCompare(a.messageID) || (a.ordinal ?? 0) - (b.ordinal ?? 0))
  }
  messageText(messageID: string) {
    return (this.records.get(messageID) ?? []).map((entry) => entry.text).join("\n\n")
  }
  async search(
    query: string,
    signal?: AbortSignal,
    limit = 100,
    yieldWork = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    roles?: readonly Entry["role"][],
  ): Promise<SearchResult> {
    signal?.throwIfAborted()
    if (query.length > MAX_QUERY_CHARS) return { matches: [], total: 0, error: `Use at most ${MAX_QUERY_CHARS} query characters` }
    const parsed = parseQuery(query)
    const matches: Match[] = []
    const allowed = roles ? new Set(roles) : undefined
    const entries = this.entries()
    const scoped = allowed ? entries.filter((entry) => allowed.has(entry.role)) : entries
    const hasTerms = parsed.tokens.length > 0
    let total = hasTerms ? 0 : scoped.length
    const candidates = hasTerms ? scoped : scoped.slice(0, limit)
    for (let index = 0; index < candidates.length; index++) {
      signal?.throwIfAborted()
      if (index && index % 256 === 0) { await yieldWork(); signal?.throwIfAborted() }
      const entry = candidates[index]
      const ranges = matchText(entry.text, parsed)
      if (!ranges) continue
      if (hasTerms) total++
      if (matches.length >= limit) continue
      const at = ranges.length ? Math.max(0, ranges[0]!.start - 60) : 0
      const preview = `${at ? "…" : ""}${entry.text.slice(at, at + 180).replace(/[\u0000-\u001f\u007f]/g, " ")}${entry.text.length > at + 180 ? "…" : ""}`
      matches.push({
        ...entry,
        preview,
        ranges: matchText(preview, parsed) ?? [],
        matchKind: entry.role === "user" ? "message-start" : "part",
        beforeCompaction: this.compactionTime !== undefined && entry.created < this.compactionTime,
        reverted: this.revertCreated !== undefined
          ? entry.created >= this.revertCreated
          : this.revertID !== undefined && entry.messageID >= this.revertID,
      })
    }
    return { matches, total }
  }
}
