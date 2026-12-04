export const INSTRUCTION_KEY = "memories.important"
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200
export const DEFAULT_MAX_TURNS = 200
export const DEFAULT_MAX_CHARS = 50_000
export const DEFAULT_ARG_CHARS = 120
export const DEFAULT_MAX_TEXT_CHARS = 4_000
export const DEFAULT_MAX_USER_CHARS = 16_000
export const DEFAULT_MAX_DETAIL_CHARS = 64_000
export const MAX_IMAGE_IDS = 20
export const DEFAULT_TEMP_TTL_MS = 86_400_000

/** Shared with recall: IDs use the same U/A design, but each instruction owns explicit tool names. */
export const AGENT_REPLY_TOOL = "read_agent_reply_for_important_memory_only"
export const USER_MESSAGE_TOOL = "read_user_message_for_important_memory_only"
export const IMAGE_TOOL = "recover_image_for_important_memory_only"

export type AgentMode = "reference" | "digest" | "full"
export const DEFAULT_AGENT_MODE: AgentMode = "reference"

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

export type ToolCallSummary = {
  readonly name: string
  readonly args: string
  readonly status?: "ok" | "error" | "pending"
}

export type Turn = {
  readonly seq: number
  readonly createdAt: number
  readonly userText: string
  readonly images: readonly ImageRef[]
  readonly assistantText: readonly string[]
  readonly calls: readonly ToolCallSummary[]
  readonly counts: { readonly commands: number; readonly edits: number; readonly reads: number }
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
  readonly limit?: number
  readonly maxTurns?: number
  readonly maxChars?: number
  readonly maxUserChars?: number
  readonly maxDetailChars?: number
  readonly agentMode?: AgentMode
  readonly maxArgChars?: number
  readonly tempTTLms?: number
  readonly exposeRecallTool?: boolean
  readonly tempDir?: string
}
