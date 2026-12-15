/** The fields of a session message that TTFT measurement reads. Client session messages satisfy it as they are. */
export interface TtftMessage {
  readonly id?: string
  readonly type: string
  readonly time?: {
    readonly created?: number
    readonly firstToken?: number
  }
}

/**
 * Official TTFT for the latest turn in `messages`: milliseconds from the dispatch of the turn's first
 * token-producing step (`time.created`, set at step start) to its first streamed output token
 * (`time.firstToken`), or undefined until a step in that turn records one. Steps recorded before
 * `time.firstToken` existed leave it unset and cannot report a wait.
 *
 * The latest turn is the segment ending at the last assistant message: it starts after the nearest
 * preceding user/synthetic input (or after the previous idle marker in sessions with idle markers),
 * and a trailing fragment after an idle marker forms its own segment. When `revertMessageID` is set,
 * messages at and after it are excluded, matching the staged revert the TUI shows.
 */
export function latestTimeToFirstToken(messages: readonly TtftMessage[], revertMessageID?: string): number | undefined {
  let end = messages.length
  if (revertMessageID !== undefined) {
    const revert = messages.findIndex((message) => message.id === revertMessageID)
    if (revert >= 0) end = revert
  }
  const visible = end === messages.length ? messages : messages.slice(0, end)
  let anchor = -1
  for (let index = visible.length - 1; index >= 0; index--) {
    if (visible[index]!.type === "assistant") {
      anchor = index
      break
    }
  }
  if (anchor < 0) return
  const endOfTurn = anchor + 1
  const start = turnStart(visible, endOfTurn, !visible.some((message) => message.type === "idle"))
  const step = visible.slice(start, endOfTurn).find((message) =>
    message.type === "assistant" && message.time?.firstToken !== undefined && message.time.created !== undefined,
  )
  const time = step?.time
  if (time?.firstToken === undefined || time.created === undefined) return
  return Math.max(0, time.firstToken - time.created)
}

/** Index where the turn ending at `end` begins, mirroring the core turn boundary rules. */
function turnStart(messages: readonly TtftMessage[], end: number, legacy: boolean): number {
  let input = -1
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.type === "idle") return input >= 0 ? input + 1 : index + 1
    if (message.type !== "user" && message.type !== "synthetic") continue
    if (legacy) return index + 1
    input = index
  }
  return input >= 0 ? input + 1 : 0
}

/** Compact duration for a TTFT value: whole milliseconds under a second, otherwise seconds. */
export function formatTimeToFirstToken(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms"
  if (ms < 1_000) return `${Math.round(ms)}ms`
  let seconds = (ms / 1_000).toFixed(2)
  while (seconds.endsWith("0")) seconds = seconds.slice(0, -1)
  if (seconds.endsWith(".")) seconds = seconds.slice(0, -1)
  return `${seconds}s`
}
