export const INSTRUCTION_KEY = "recall.messages"
export const DEFAULT_LIMIT = 50
export const DEFAULT_INJECT_LIMIT = 50
export const MAX_LIMIT = 200
export const DEFAULT_MAX_TURNS = 5_000
export const DEFAULT_MAX_CHARS = 50_000
export const DEFAULT_ARG_CHARS = 120
export const DEFAULT_MAX_TEXT_CHARS = 4_000
export const DEFAULT_REFRESH_MS = 300_000
export const DEFAULT_TEMP_TTL_MS = 86_400_000
export const MAX_IMAGE_IDS = 20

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
  readonly injectLimit?: number
  readonly strategy?: InjectionStrategy
  readonly maxTurns?: number
  readonly maxChars?: number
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
  readonly compactionSeq: number
  readonly text?: string
  readonly turns: number
  readonly chars: number
  readonly estimatedTokens: number
  readonly images: number
  readonly strategy: InjectionStrategy
}
