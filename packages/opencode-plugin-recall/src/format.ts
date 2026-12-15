import {
  AGENT_REPLY_TOOL,
  DEFAULT_MAX_CHARS,
  IMAGE_TOOL,
  MAX_IMAGE_IDS,
  agentID,
  userID,
  type ImageRef,
  type Snapshot,
  type Turn,
} from "./types.js"

/** Recall keeps the user's own words; agent replies and tool details stay behind A<seq>. */
export function renderTurn(turn: Turn): string {
  const lines: string[] = []
  const date = new Date(turn.createdAt).toISOString()
  lines.push(`--- [${userID(turn.seq)}] ${date} ---`)
  lines.push("USER:")
  const rawUser = turn.userText.trim() || "(empty)"
  lines.push(rawUser)
  if (turn.images.length > 0) {
    const ids = turn.images.map((image) => image.id)
    const shown = ids.slice(0, MAX_IMAGE_IDS)
    const extra = ids.length - shown.length
    lines.push(`Image IDs: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`)
  }
  lines.push(`AGENT: ${agentID(turn.seq)}`)
  return lines.join("\n")
}

/** Full agent detail for the model: text and raw tool-call state, no truncation or aggregation. */
export function agentDetail(turn: Turn): Record<string, unknown> {
  return { seq: turn.seq, createdAt: turn.createdAt, events: turn.events }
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

export type RenderOptions = {
  readonly maxChars?: number
  readonly keptImages?: readonly ImageRef[]
}

export const RECALL_HEADER = "## Earlier conversation"

export function renderRecall(snapshot: Snapshot, options: RenderOptions = {}): string {
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHARS)
  const selected = snapshot.turns
  const kept = options.keptImages?.slice(0, MAX_IMAGE_IDS) ?? []
  const buildHeader = (shown: number) => [
    `${RECALL_HEADER} (${shown} of ${snapshot.total} user turns)`,
    "User messages are authoritative.",
    `Agent replies are referenced by A<seq>; read one with tools.${AGENT_REPLY_TOOL}({ ids: ["A12"] }).`,
    `Image placeholders look like Image-U<seq>.<index>; call tools.${IMAGE_TOOL}({ ids: [...] }) for temporary file paths.`,
    ...(kept.length > 0
      ? [`Images in the retained context are available by ID: ${kept.map((image) => image.id).join(", ")}; call tools.${IMAGE_TOOL}({ ids: [...] }).`]
      : []),
    "",
  ].join("\n")
  const render = (turn: Turn) => `${renderTurn(turn)}\n\n`
  const blocks: string[] = []
  let used = buildHeader(selected.length).length
  for (const turn of selected) {
    const block = render(turn)
    // Whole turns only: the newest turn is always kept, older ones are omitted rather than cut.
    if (used + block.length + 160 > maxChars && blocks.length > 0) break
    blocks.push(block)
    used += block.length
  }
  return `${buildHeader(blocks.length)}${blocks.join("")}`
}
