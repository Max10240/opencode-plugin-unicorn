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
  options: {
    readonly target: "workspace" | "surface"
    readonly workspace?: string
    readonly surface?: string
  },
  env: NodeJS.ProcessEnv = process.env,
): CmuxTarget | undefined {
  const workspace = options.workspace ?? nonEmpty(env.CMUX_WORKSPACE_ID)
  const configuredSurface = options.surface ?? nonEmpty(env.CMUX_SURFACE_ID)
  const surface = options.target === "surface" ? configuredSurface : undefined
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

export function sessionSubtitle(session: { readonly title?: string; readonly location?: { readonly directory?: string } }): string {
  const title = nonEmpty(session.title)
  if (title !== undefined) return title
  const directory = session.location?.directory
  if (directory === undefined) return "OpenCode"
  return path.basename(directory) || directory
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
