import os from "node:os"
import path from "node:path"

export const FEATURE_KEY = "sessionRecord" as const
export const DEFAULT_KEYBIND = "ctrl+shift+g"
export const DEFAULT_ROOT_NAME = "opencode-session-record"

export type SessionRecordOptions = {
  readonly enabled?: boolean
  readonly directory?: string
  readonly keybind?: string | false
  readonly maxHumanDiffBytes?: number
}

export type ResolvedOptions = {
  readonly enabled: boolean
  readonly directory?: string
  readonly keybind: string | false
  readonly maxHumanDiffBytes: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Enabled by default; `features.sessionRecord: false` or `enabled: false` disables it. */
export function sessionRecordEnabled(raw: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!raw || raw.enabled === false) return false
  const features = raw.features
  return !(isRecord(features) && features[FEATURE_KEY] === false)
}

export function resolveOptions(raw: Readonly<Record<string, unknown>> | undefined): ResolvedOptions {
  const value = isRecord(raw) ? raw : {}
  const directory = typeof value.directory === "string" && value.directory.trim() ? value.directory.trim() : undefined
  const keybind =
    value.keybind === false
      ? false
      : typeof value.keybind === "string" && value.keybind.trim()
        ? value.keybind.trim()
        : DEFAULT_KEYBIND
  const maxHumanDiffBytes =
    typeof value.maxHumanDiffBytes === "number" && Number.isFinite(value.maxHumanDiffBytes) && value.maxHumanDiffBytes > 0
      ? Math.floor(value.maxHumanDiffBytes)
      : 8 * 1024 * 1024
  return {
    enabled: sessionRecordEnabled(raw),
    ...(directory === undefined ? {} : { directory }),
    keybind,
    maxHumanDiffBytes,
  }
}

/** The fixed default root under the temporary directory. */
export function defaultRoot(): string {
  return path.join(os.tmpdir(), DEFAULT_ROOT_NAME)
}

/** Resolve a configured output root. Relative paths are resolved against the project directory. */
export function resolveRoot(configured: string | undefined, projectDirectory: string): string {
  if (configured === undefined) return defaultRoot()
  const expanded = configured === "~" ? os.homedir() : configured.startsWith("~/") ? path.join(os.homedir(), configured.slice(2)) : configured
  return path.resolve(projectDirectory, expanded)
}
