export type FooterRole = "brain" | "body" | "none"

export type SessionActivity =
  | "error"
  | "permission"
  | "question"
  | "retry"
  | "running"
  | "queued"
  | "idle"
  | "unknown"
  | "uncreated"

export interface LiveRetry {
  readonly attempt?: number
  readonly at?: number
  readonly next?: number
  readonly message?: string
}

export interface LiveSessionState {
  readonly running?: boolean
  readonly error?: string
  readonly retry?: LiveRetry
}

export interface ActivityInput {
  readonly loaded: boolean
  readonly info?: { readonly outcome?: string }
  readonly dataStatus?: "idle" | "running"
  readonly live?: LiveSessionState
  readonly permissions: number
  readonly forms: number
  readonly pending: number
  readonly messageRetry?: LiveRetry
}

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const
export const SPINNER_INTERVAL_MS = 120
export const REFRESH_DEBOUNCE_MS = 160
export const VIEW_RETRY_DELAYS_MS = [100, 300, 900] as const
export const RETRY_CALIBRATION_SLACK_MS = 80

export const ACTIVITY_GLYPHS = {
  error: "✕",
  permission: "!",
  question: "✎",
  retry: "↻",
  queued: "…",
  idle: "○",
  unknown: "?",
  uncreated: "–",
} as const

export function activityGlyph(activity: SessionActivity, spinnerFrame = 0): string {
  if (activity === "running") return SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length]!
  return ACTIVITY_GLYPHS[activity]
}

/** Terminal display columns using Bun's width implementation with a compact fallback. */
export function textColumns(value: string): number {
  if (typeof Bun !== "undefined" && typeof Bun.stringWidth === "function") return Bun.stringWidth(value)
  let width = 0
  for (const char of Array.from(value)) width += charColumns(char)
  return width
}

function charColumns(char: string): number {
  const code = char.codePointAt(0) ?? 0
  if (code === 0) return 0
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0xfe00 && code <= 0xfe0f)) return 0
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) return 2
  return 1
}

/** Truncates to a terminal column budget, appending an ellipsis when needed. */
export function truncateColumns(value: string, maxColumns: number): string {
  if (maxColumns <= 0) return ""
  if (textColumns(value) <= maxColumns) return value
  if (maxColumns === 1) return "…"
  let used = 0
  let result = ""
  for (const char of Array.from(value)) {
    const width = textColumns(char)
    if (used + width > maxColumns - 1) break
    result += char
    used += width
  }
  return result + "…"
}

/** Precedence: current live failure, attention, retry/running/queue, persisted failure, idle, unknown. */
export function resolveActivity(input: ActivityInput): SessionActivity {
  const live = input.live
  const retry = live?.retry ?? (input.loaded ? input.messageRetry : undefined)
  const running = live?.running === true || (live?.running === undefined && input.dataStatus === "running")
  const permission = input.permissions > 0
  const question = input.forms > 0
  const queued = input.pending > 0
  const persistedFailure =
    !live && input.loaded && !running && !retry && !queued && !permission && !question && input.info?.outcome === "failed"
  const failed = Boolean(live?.error) || persistedFailure
  const known =
    input.loaded ||
    live?.running !== undefined ||
    Boolean(live?.error || live?.retry || permission || question || queued)
  if (!known) return "unknown"
  if (failed) return "error"
  if (permission) return "permission"
  if (question) return "question"
  if (retry) return "retry"
  if (running) return "running"
  if (queued) return "queued"
  if (!input.loaded) return "unknown"
  return "idle"
}

export interface FooterTextInput {
  readonly role: "brain" | "body"
  readonly activity: SessionActivity
  readonly spinnerFrame?: number
  readonly width: number
  readonly modelName?: string
  readonly variant?: string
}

export interface FooterParts {
  readonly peer: string
  readonly separator?: string
  readonly model?: string
}

/** Concise one-sided footer: Brain shows Body + model/variant; Body shows Brain. */
export function formatPeerFooterParts(input: FooterTextInput): FooterParts {
  const glyph = activityGlyph(input.activity, input.spinnerFrame ?? 0)
  const role = input.role === "brain" ? "Body" : "Brain"
  const base = `${glyph} ${role}`
  if (input.role !== "brain" || !input.modelName) return { peer: base }
  const variant = input.variant ? ` (${input.variant})` : ""
  const fixed = `${base} · ${variant}`
  const available = input.width - textColumns(fixed)
  if (available <= 0) return variant ? { peer: base, separator: " ", model: variant.trimStart() } : { peer: base }
  const model = truncateColumns(input.modelName, available)
  if (!model) return variant ? { peer: base, separator: " ", model: variant.trimStart() } : { peer: base }
  return { peer: base, separator: " · ", model: model + variant }
}

export function formatPeerFooter(input: FooterTextInput): string {
  const parts = formatPeerFooterParts(input)
  return parts.peer + (parts.separator ?? "") + (parts.model ?? "")
}
