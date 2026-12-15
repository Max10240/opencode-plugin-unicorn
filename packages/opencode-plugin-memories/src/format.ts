import {
  AGENT_REPLY_TOOL,
  IMAGE_TOOL,
  MAX_IMAGE_IDS,
  agentID,
  userID,
  type ImageRef,
  type Turn,
} from "./types.js"

export type TurnRenderOptions = {
  /** `reference` omits the agent text and keeps only the stable A<seq> ID. */
  readonly agent?: "text" | "reference"
}

export function renderTurn(turn: Turn, options: TurnRenderOptions = {}): string {
  const lines: string[] = []
  const date = new Date(turn.createdAt).toISOString()
  lines.push(`--- [${userID(turn.seq)}] ${date} ---`)
  lines.push("USER:")
  lines.push(turn.userText.trim() || "(empty)")
  if (turn.images.length > 0) {
    const ids = turn.images.map((image) => image.id)
    const shown = ids.slice(0, MAX_IMAGE_IDS)
    const extra = ids.length - shown.length
    lines.push(`Image IDs: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`)
  }
  lines.push(`AGENT: ${agentID(turn.seq)}`)
  if (options.agent === "reference") return lines.join("\n")
  for (const event of turn.events) {
    if (event.type === "tools") {
      lines.push(`[${event.calls.length} tool call${event.calls.length === 1 ? "" : "s"}]`)
      continue
    }
    const text = event.text.trim()
    if (text) lines.push(text)
  }
  return lines.join("\n")
}

/** Full agent detail for the model: text and raw tool-call state, no truncation or aggregation. */
export function agentDetail(turn: Turn): Record<string, unknown> {
  return { seq: turn.seq, createdAt: turn.createdAt, events: turn.events }
}

/** Counts rendered memory blocks; a `### Memory` line inside user text is not a block. */
export function countMemoryBlocks(text: string): number {
  return (text.match(/^### Memory [^\n]*\n--- \[U\d+\] /gm) ?? []).length
}

/** Detects instructions written by an older release; the caller rebuilds them once. */
export function instructionNeedsRebuild(value: unknown): boolean {
  if (typeof value !== "string") return true
  return !value.includes("Image placeholders can be recovered with") ||
    value.includes(`with ${AGENT_REPLY_TOOL}({`) ||
    value.includes(`with ${IMAGE_TOOL}({`) ||
    value.includes("User messages are verbatim.") ||
    value.includes("A truncated user message can be read with") ||
    value.includes("Read full details with") ||
    value.includes("Agent replies keep their text; tool calls are collapsed to counts.")
}

/** Full user detail for the model: text and file/image metadata, no truncation. */
export function userDetail(turn: Turn): Record<string, unknown> {
  return {
    seq: turn.seq,
    createdAt: turn.createdAt,
    text: turn.userText,
    files: turn.images.map((image: ImageRef) => ({
      id: image.id,
      mime: image.mime,
      ...(image.name ? { name: image.name } : {}),
      ...(image.uri ? { uri: image.uri } : {}),
    })),
  }
}
