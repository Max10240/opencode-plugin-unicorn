import {
  AGENT_REPLY_TOOL,
  DEFAULT_ARG_CHARS,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_DETAIL_CHARS,
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_MAX_USER_CHARS,
  DEFAULT_LIMIT,
  IMAGE_TOOL,
  MAX_IMAGE_IDS,
  USER_MESSAGE_TOOL,
  agentID,
  userID,
  type AgentMode,
  type ImageRef,
  type Snapshot,
  type ToolCallSummary,
  type Turn,
} from "./types.js"

const fileTools = new Set(["write", "edit", "apply_patch", "notepad_write", "notepad_edit", "notebook_edit"])

export function truncate(text: string, max = DEFAULT_ARG_CHARS): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  const head = Math.max(1, Math.round(max * 2 / 3))
  const tail = Math.max(0, max - head - 1)
  return `${chars.slice(0, head).join("")}…${tail > 0 ? chars.slice(-tail).join("") : ""}`
}

function pathOf(input: Record<string, unknown>): string | undefined {
  for (const key of ["file_path", "path", "file", "abs_file_path", "notebook_path", "target"]) {
    const value = input[key]
    if (typeof value === "string") return value
  }
  return undefined
}

export function compactArgs(name: string, input: Record<string, unknown>, max = DEFAULT_ARG_CHARS): string {
  if (fileTools.has(name)) {
    const file = pathOf(input)
    if (file) return `path=${truncate(file, max)}`
  }
  if (name === "shell" || name === "bash") {
    return `command=${truncate(String(input.command ?? ""), max)}`
  }
  if (name === "webfetch" || name === "websearch") {
    return `query=${truncate(String(input.url ?? input.query ?? ""), max)}`
  }
  return truncate(JSON.stringify(input ?? {}), max)
}

export function toolSummary(part: Record<string, unknown>): ToolCallSummary | undefined {
  const name = typeof part.name === "string" ? part.name : undefined
  if (!name) return undefined
  const state = typeof part.state === "object" && part.state !== null ? (part.state as Record<string, unknown>) : {}
  const raw = typeof state.status === "string" ? state.status : undefined
  const status = raw === "completed" ? "ok" : raw === "error" ? "error" : raw ? "pending" : undefined
  const input = typeof state.input === "object" && state.input !== null ? (state.input as Record<string, unknown>) : {}
  return { name, args: compactArgs(name, input), ...(status ? { status } : {}) }
}

/** Collapses repeated identical lines into `line xN` to keep summaries compact. */
export function aggregateLines(lines: readonly string[]): string[] {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
  return [...counts].map(([line, count]) => count > 1 ? `${line} x${count}` : line)
}

export type TurnRenderOptions = {
  readonly maxTextChars?: number
  readonly maxUserChars?: number
  readonly agentMode?: AgentMode
  readonly agentDigestChars?: number
}

export function renderTurn(turn: Turn, input: number | TurnRenderOptions = {}): string {
  const options = typeof input === "number" ? { maxTextChars: input } : input
  const mode = options.agentMode ?? "full"
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
  const maxUserChars = options.maxUserChars ?? DEFAULT_MAX_USER_CHARS
  const lines: string[] = []
  const date = new Date(turn.createdAt).toISOString()
  lines.push(`--- [${userID(turn.seq)}] ${date} ---`)
  lines.push("USER:")
  const rawUser = turn.userText.trim() || "(empty)"
  // User text is authoritative in every mode; maxTextChars only caps agent text.
  const userLimit = maxUserChars
  lines.push(truncate(rawUser, userLimit))
  if (Array.from(rawUser).length > userLimit) {
    lines.push(`[user message truncated; full text: ${USER_MESSAGE_TOOL}({ ids: ["${userID(turn.seq)}"] })]`)
  }
  if (turn.images.length > 0) {
    const ids = turn.images.map((image) => image.id)
    const shown = ids.slice(0, MAX_IMAGE_IDS)
    const extra = ids.length - shown.length
    lines.push(`Image IDs: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`)
  }
  if (mode === "reference") {
    lines.push(`AGENT: ${agentID(turn.seq)}`)
    return lines.join("\n")
  }
  const { commands, edits, reads } = turn.counts
  const counts = [`${commands} commands`, `${edits} edits`, `${reads} reads`].filter((part) => !part.startsWith("0 "))
  if (mode === "digest") {
    const text = turn.assistantText.join(" ").trim()
    const digest = text ? ` · ${truncate(text, options.agentDigestChars ?? 160)}` : " · no text reply"
    lines.push(`AGENT: ${agentID(turn.seq)} · ${counts.length > 0 ? counts.join(", ") : "0 tools"}${digest}`)
    return lines.join("\n")
  }
  lines.push(`AGENT: ${agentID(turn.seq)}`)
  lines.push(`+ ${counts.length > 0 ? counts.join(", ") : "0 tools"}`)
  const calls = aggregateLines(turn.calls.map((call) => `  · ${call.name}(${call.args})${call.status && call.status !== "ok" ? ` [${call.status}]` : ""}`))
  lines.push(...calls)
  for (const text of turn.assistantText) {
    if (text.trim()) lines.push(truncate(text.trim(), maxTextChars))
  }
  return lines.join("\n")
}

export function renderAgentReply(turn: Turn, maxChars = DEFAULT_MAX_DETAIL_CHARS): string {
  const lines = [`${agentID(turn.seq)} · ${turn.assistantText.length} text fragment(s) · ${turn.calls.length} tool call(s)`]
  for (const text of turn.assistantText) if (text.trim()) lines.push(text.trim())
  const calls = turn.calls.map((call) => `  · ${call.name}(${call.args})${call.status && call.status !== "ok" ? ` [${call.status}]` : ""}`)
  lines.push(...calls)
  const text = lines.join("\n")
  return text.length > maxChars ? `${truncate(text, maxChars)}\n[truncated]` : text
}

export function renderUserMessage(turn: Turn, maxChars = DEFAULT_MAX_DETAIL_CHARS): string {
  const lines = [`${userID(turn.seq)}`]
  lines.push(turn.userText.trim() || "(empty)")
  if (turn.images.length > 0) lines.push(`Image IDs: ${turn.images.map((image) => image.id).join(", ")}`)
  const text = lines.join("\n")
  return text.length > maxChars ? `${truncate(text, maxChars)}\n[truncated]` : text
}

export type RenderOptions = {
  readonly offset?: number
  readonly limit?: number
  readonly maxChars?: number
  readonly recallToolHint?: boolean
  readonly maxTextChars?: number
  readonly maxUserChars?: number
  readonly agentMode?: AgentMode
  readonly agentDigestChars?: number
  readonly keptImages?: readonly ImageRef[]
}

export const RECALL_HEADER = "## Recalled conversation before compaction"

export function renderRecall(snapshot: Snapshot, options: RenderOptions = {}): string {
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT))
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHARS)
  const selected = snapshot.turns.slice(offset, offset + limit)
  const kept = options.keptImages?.slice(0, MAX_IMAGE_IDS) ?? []
  const buildHeader = (shown: number) => [
    `${RECALL_HEADER} (${shown} of ${snapshot.total} user turns, offset ${offset})`,
    `User messages are verbatim and authoritative. Agent replies are referenced by A<seq>; read one with ${AGENT_REPLY_TOOL}({ ids: ["A12"] }).`,
    `A truncated or omitted user message can be read with ${USER_MESSAGE_TOOL}({ ids: ["U12"] }).`,
    `Image placeholders look like Image-U<seq>.<index>; call ${IMAGE_TOOL}({ ids: [...] }) for temporary file paths.`,
    "Turns also curated into Important memories are the same past events, repeated for context — not new work.",
    ...(kept.length > 0
      ? [`Images kept verbatim by the compaction are available by ID: ${kept.map((image) => image.id).join(", ")}; call ${IMAGE_TOOL}({ ids: [...] }).`]
      : []),
    ...(options.recallToolHint ? ["Older turns are available through recall_last_messages({ offset, limit })."] : []),
    "",
  ].join("\n")
  const render = (turn: Turn) => `${renderTurn(turn, {
    maxTextChars: options.maxTextChars,
    maxUserChars: options.maxUserChars,
    agentMode: options.agentMode,
    agentDigestChars: options.agentDigestChars,
  })}\n\n`
  const blocks: string[] = []
  let used = buildHeader(selected.length).length
  for (const turn of selected) {
    let block = render(turn)
    if (used + block.length + 160 > maxChars) {
      if (blocks.length > 0) break
      const remaining = maxChars - used - 400
      if (remaining < 200) break
      block = `${renderTurn(turn, {
        maxTextChars: options.maxTextChars,
        maxUserChars: remaining,
        agentMode: options.agentMode,
        agentDigestChars: options.agentDigestChars,
      })}\n\n`
      if (used + block.length + 160 > maxChars) break
    }
    blocks.push(block)
    used += block.length
  }
  const shown = blocks.length
  const omitted = selected.length - shown
  const footer = omitted > 0 ? `\n[${omitted} older turns omitted to stay within the context budget; use the tools above to read them.]\n` : ""
  return `${buildHeader(shown)}${blocks.join("")}${footer}`
}
