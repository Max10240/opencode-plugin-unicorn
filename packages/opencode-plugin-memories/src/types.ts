export const INSTRUCTION_KEY = "memories.important"
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200
export const DEFAULT_MAX_TURNS = 200
export const DEFAULT_MAX_CHARS = 50_000
export const DEFAULT_ARG_CHARS = 120
export const DEFAULT_MAX_TEXT_CHARS = 4_000
export const MAX_IMAGE_IDS = 20
export const DEFAULT_TEMP_TTL_MS = 86_400_000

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
  readonly maxArgChars?: number
  readonly tempTTLms?: number
  readonly exposeRecallTool?: boolean
  readonly tempDir?: string
}
