export const INSTRUCTION_KEY = "recall.messages"
export const RECALL_FORMAT = 2
export const DEFAULT_LIMIT = 50
/** @deprecated Injection is size-driven; this is kept for old configs and paging. */
export const DEFAULT_INJECT_LIMIT = 100
export const MAX_LIMIT = 1_000
export const DEFAULT_MAX_TURNS = 5_000
export const DEFAULT_MAX_INJECT_TURNS = 500
export const DEFAULT_MAX_CHARS = 50_000
export const DEFAULT_ARG_CHARS = 120
export const DEFAULT_MAX_TEXT_CHARS = 4_000
export const DEFAULT_MAX_USER_CHARS = 16_000
export const DEFAULT_MAX_DETAIL_CHARS = 64_000
export const DEFAULT_REFRESH_MS = 300_000
export const DEFAULT_TEMP_TTL_MS = 86_400_000
export const MAX_IMAGE_IDS = 20

/** Tool names are intentionally explicit: the model must not use them for unrelated messages. */
export const AGENT_REPLY_TOOL = "read_agent_reply_for_recall_message_only"
export const USER_MESSAGE_TOOL = "read_user_message_for_recall_message_only"
export const IMAGE_TOOL = "recover_image_for_recall_message_only"

export type AgentMode = "reference" | "digest" | "full"
export const DEFAULT_AGENT_MODE: AgentMode = "reference"

/** A user turn and the agent reply to it share the same database seq. */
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

export type InjectionStrategy = "recent" | "important"

export type RecallOptions = {
  readonly enabled?: boolean
  readonly dbPath?: string
  readonly limit?: number
  /** @deprecated Injection is size-driven; use maxInjectTurns/maxChars. */
  readonly injectLimit?: number
  readonly maxInjectTurns?: number
  readonly strategy?: InjectionStrategy
  readonly maxTurns?: number
  readonly maxChars?: number
  readonly maxUserChars?: number
  readonly maxDetailChars?: number
  readonly agentMode?: AgentMode
  readonly agentDigestChars?: number
  readonly maxArgChars?: number
  readonly maxTextChars?: number
  /** @deprecated Ignored: updates happen only on compaction/revert/fork. */
  readonly refreshMs?: number
  readonly tempTTLms?: number
  readonly exposeRecallTool?: boolean
  readonly tempDir?: string
}

export type RecallStatus = {
  readonly sessionID: string
  readonly updatedAt: number
  /** Instruction format; old statuses without this field are migrated on the next primary request. */
  readonly format?: number
  readonly compactionSeq: number
  readonly text?: string
  readonly turns: number
  readonly chars: number
  readonly estimatedTokens: number
  readonly images: number
  readonly strategy: InjectionStrategy
}
