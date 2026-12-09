export const WAIT_KINDS = ["shell", "subagent", "image", "video", "codemode"] as const
export type WaitKind = (typeof WAIT_KINDS)[number]

export const INTERRUPT_REASONS = ["user", "shutdown", "superseded", "inactivity"] as const
export type InterruptReason = (typeof INTERRUPT_REASONS)[number]

export const DEFAULT_RECHECK_MS = 5_000
export const MIN_RECHECK_MS = 500
export const MAX_RECHECK_MS = 10 * 60_000
export const DEFAULT_TIMEOUT_MS = 5_000
export const MIN_TIMEOUT_MS = 500
export const MAX_TIMEOUT_MS = 60_000

export type CmuxNotifyTarget = "workspace" | "surface"

export type CmuxNotifyOptions = {
  readonly enabled: boolean
  readonly notifyOnSuccess: boolean
  readonly notifyOnFailure: boolean
  readonly notifyOnInterrupt: boolean
  /** Interrupt reasons that produce a notification. `shutdown` is a restart and is off by default. */
  readonly interruptReasons: readonly InterruptReason[]
  readonly waitForBackground: boolean
  readonly waitKinds: readonly WaitKind[]
  readonly waitDescendants: boolean
  readonly recheckMs: number
  readonly title: string
  readonly target: CmuxNotifyTarget
  readonly desktop: boolean
  readonly notifySubagents: boolean
  readonly includeError: boolean
  readonly includeSessionTitle: boolean
  readonly workspace?: string
  readonly surface?: string
  readonly binary: string
  readonly timeoutMs: number
}

export function cmuxNotifyEnabled(raw: Readonly<Record<string, unknown>> = {}): boolean {
  if (raw.enabled === false) return false
  const features = raw.features
  return !(isRecord(features) && features.cmuxNotify === false)
}

export function parseCmuxNotifyOptions(raw: Readonly<Record<string, unknown>> = {}): CmuxNotifyOptions {
  const workspace = readOptionalText(raw.workspace, "workspace")
  const surface = readOptionalText(raw.surface, "surface")
  return {
    enabled: cmuxNotifyEnabled(raw),
    notifyOnSuccess: readBoolean(raw.notifyOnSuccess, "notifyOnSuccess", true),
    notifyOnFailure: readBoolean(raw.notifyOnFailure, "notifyOnFailure", true),
    notifyOnInterrupt: readBoolean(raw.notifyOnInterrupt, "notifyOnInterrupt", true),
    interruptReasons: readReasons(raw.interruptReasons),
    waitForBackground: readBoolean(raw.waitForBackground, "waitForBackground", true),
    waitKinds: readKinds(raw.waitKinds),
    waitDescendants: readBoolean(raw.waitDescendants, "waitDescendants", true),
    recheckMs: readInteger(raw.recheckMs, "recheckMs", MIN_RECHECK_MS, MAX_RECHECK_MS, DEFAULT_RECHECK_MS),
    title: readText(raw.title, "title", "OpenCode"),
    target: readTarget(raw.target),
    desktop: readBoolean(raw.desktop, "desktop", true),
    notifySubagents: readBoolean(raw.notifySubagents, "notifySubagents", false),
    includeError: readBoolean(raw.includeError, "includeError", true),
    includeSessionTitle: readBoolean(raw.includeSessionTitle, "includeSessionTitle", true),
    ...(workspace === undefined ? {} : { workspace }),
    ...(surface === undefined ? {} : { surface }),
    binary: readText(raw.binary, "binary", "cmux"),
    timeoutMs: readInteger(raw.timeoutMs, "timeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  }
}

function readBoolean(raw: unknown, name: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== "boolean") throw new Error(`${name} must be a boolean`)
  return raw
}

function readInteger(raw: unknown, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return raw
}

function readText(raw: unknown, name: string, fallback: string): string {
  if (raw === undefined) return fallback
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${name} must be a non-empty string`)
  return raw.trim()
}

function readOptionalText(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${name} must be a non-empty string`)
  return raw.trim()
}

function readTarget(raw: unknown): CmuxNotifyTarget {
  if (raw === undefined) return "workspace"
  if (raw !== "workspace" && raw !== "surface") throw new Error('target must be "workspace" or "surface"')
  return raw
}

function readKinds(raw: unknown): readonly WaitKind[] {
  if (raw === undefined) return WAIT_KINDS
  if (!Array.isArray(raw)) throw new Error("waitKinds must be an array")
  const seen = new Set<WaitKind>()
  for (const entry of raw) {
    if (typeof entry !== "string" || !(WAIT_KINDS as readonly string[]).includes(entry)) {
      throw new Error(`waitKinds contains an unknown kind: ${JSON.stringify(entry)}`)
    }
    seen.add(entry as WaitKind)
  }
  return [...seen]
}

function readReasons(raw: unknown): readonly InterruptReason[] {
  if (raw === undefined) return ["user", "superseded", "inactivity"]
  if (!Array.isArray(raw)) throw new Error("interruptReasons must be an array")
  const seen = new Set<InterruptReason>()
  for (const entry of raw) {
    if (typeof entry !== "string" || !(INTERRUPT_REASONS as readonly string[]).includes(entry)) {
      throw new Error(`interruptReasons contains an unknown reason: ${JSON.stringify(entry)}`)
    }
    seen.add(entry as InterruptReason)
  }
  return [...seen]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
