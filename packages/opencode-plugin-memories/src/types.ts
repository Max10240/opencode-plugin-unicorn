export const INSTRUCTION_KEY = "memories.important"
/** Entire injected instruction, characters. */
export const DEFAULT_MAX_CHARS = 64 * 1024
export const MAX_IMAGE_IDS = 20
export const DEFAULT_TEMP_TTL_MS = 86_400_000

/** Shared with recall: IDs use the same U/A design, but each instruction owns explicit tool names. */
export const AGENT_REPLY_TOOL = "read_agent_reply_for_important_memory_only"
export const USER_MESSAGE_TOOL = "read_user_message_for_important_memory_only"
export const IMAGE_TOOL = "recover_image_for_important_memory_only"

export function userID(seq: number): string {
  return `U${seq}`
}
export function agentID(seq: number): string {
  return `A${seq}`
}
export function parseUserID(value: string): number | undefined {
  const match = /^U(\d+)$/.exec(value)
  if (!match) return undefined
  const seq = Number(match[1])
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined
}
export function parseAgentID(value: string): number | undefined {
  const match = /^A(\d+)$/.exec(value)
  if (!match) return undefined
  const seq = Number(match[1])
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined
}

export type ImageRef = {
  readonly id: string
  readonly seq: number
  readonly index: number
  readonly mime: string
  readonly name?: string
  readonly data?: string
  readonly uri?: string
}

/** Raw tool call detail: `state` keeps the original input/content/status/time. */
export type ToolCallDetail = {
  readonly id?: string
  readonly name: string
  readonly state?: Record<string, unknown>
}

export type TurnEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tools"; readonly calls: readonly ToolCallDetail[] }

export type Turn = {
  readonly seq: number
  readonly createdAt: number
  readonly userText: string
  readonly images: readonly ImageRef[]
  readonly events: readonly TurnEvent[]
}

export type Snapshot = {
  readonly sessionID: string
  readonly turns: readonly Turn[]
  readonly total: number
}

export type DBMessage = {
  readonly id: string
  readonly seq: number
  readonly type: string
  readonly createdAt: number
  readonly data: Record<string, unknown>
  readonly parts: readonly Record<string, unknown>[]
}

export type RecallOptions = {
  readonly enabled?: boolean
  readonly dbPath?: string
  readonly maxChars?: number
  readonly tempDir?: string
  /** Overrides the content-addressed blob directory used for media:<hash> references. */
  readonly blobDir?: string
}
