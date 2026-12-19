import path from "node:path"

export type CmuxTarget = {
  readonly workspace?: string
  readonly surface?: string
}

type SessionLocation = {
  readonly location?: {
    readonly directory?: string
    readonly workspaceID?: string
  }
}

/** Resolve the cmux notification destination without relying on a global "current workspace". */
export function resolveCmuxTarget(
  options: { readonly target: "workspace" | "surface" },
  env: NodeJS.ProcessEnv = process.env,
): CmuxTarget | undefined {
  const workspace = nonEmpty(env.CMUX_WORKSPACE_ID)
  const surface = options.target === "surface" ? nonEmpty(env.CMUX_SURFACE_ID) : undefined
  if (workspace === undefined && surface === undefined) return undefined
  return {
    ...(workspace === undefined ? {} : { workspace }),
    ...(surface === undefined ? {} : { surface }),
  }
}

/**
 * Plugin storage and the event stream are shared by every location in one OpenCode process.
 * Only the instance loaded at a session's exact directory may notify for it, and workspace IDs
 * must match when both sides report one.
 */
export function ownsSession(
  location: { readonly directory: string; readonly workspaceID?: string },
  session: SessionLocation | undefined | null,
): boolean {
  const directory = session?.location?.directory
  if (directory === undefined) return false
  if (directory !== location.directory) return false
  const workspaceID = session?.location?.workspaceID
  if (workspaceID !== undefined && location.workspaceID !== undefined) return workspaceID === location.workspaceID
  return true
}

/**
 * A session whose metadata sets cmuxNotify to "muted" never posts notifications, on any
 * outcome. This is the convention for background sessions (for example a Brain's Body)
 * that do not need the user's attention; the surface session still reports as usual.
 */
export function isNotificationMuted(session: { readonly metadata?: Record<string, unknown> } | undefined | null): boolean {
  return session?.metadata?.cmuxNotify === "muted"
}

export function sessionSubtitle(session: { readonly title?: string; readonly location?: { readonly directory?: string } }): string {
  const title = nonEmpty(session.title)
  if (title !== undefined) return title
  const directory = session.location?.directory
  if (directory === undefined) return "OpenCode"
  return path.basename(directory) || directory
}

/** Prefer cmux's bundled CLI when the server PATH does not contain the desktop app's bin. */
export function cmuxBinary(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  if (configured.trim() !== "cmux") return configured
  const bundled = env.CMUX_BUNDLED_CLI_PATH?.trim()
  return bundled ? bundled : configured
}

export function isBusy(info: { readonly time?: { readonly busy?: number; readonly idle?: number } } | undefined | null): boolean {
  const busy = info?.time?.busy
  if (busy === undefined) return false
  const idle = info?.time?.idle
  if (idle === undefined) return true
  return busy > idle
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}
