import { defaultPidAlive } from "./targets.js"

const PREFIX = "tui-target:"

export type ProjectTarget = {
  readonly sessionID: string
  readonly projectID: string
  readonly directory: string
  readonly workspace: string
  readonly surface?: string
  readonly pid?: number
  readonly current: boolean
  readonly at: number
}

export type SiblingQuery = {
  readonly projectID: string
  readonly exclude: string
  readonly directory?: string
}

/**
 * The server storage is shared by every location of a project (and survives a location unloading),
 * unlike module state, which each location loads separately.
 */
export type TargetStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: {
    prefix: string
    limit?: number
  }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }>; next?: string }>
}

export type ProjectTargetRegistryOptions = {
  readonly alive?: (pid: number) => boolean
}

/**
 * TUI targets are registered per location, but one project can span several worktrees. This table
 * lets any location resolve another Session of the same project, preferring the TUI that displays a
 * Session now, then one in the same worktree, then the most recent one.
 */
export class ProjectTargetRegistry {
  private readonly storage: TargetStorage | undefined
  private readonly alive: (pid: number) => boolean

  constructor(storage: TargetStorage | undefined, options: ProjectTargetRegistryOptions = {}) {
    this.storage = storage
    this.alive = options.alive ?? defaultPidAlive
  }

  async set(target: ProjectTarget): Promise<void> {
    await this.storage?.set(PREFIX + target.sessionID, target)
  }

  async clear(sessionID: string): Promise<void> {
    await this.storage?.remove(PREFIX + sessionID)
  }

  async get(sessionID: string): Promise<ProjectTarget | undefined> {
    const value = await this.storage?.get(PREFIX + sessionID)
    const target = parse(value)
    if (target === undefined) return undefined
    if (this.live(target)) return target
    void this.storage?.remove(PREFIX + sessionID)
    return undefined
  }

  async sibling(query: SiblingQuery): Promise<ProjectTarget | undefined> {
    if (this.storage === undefined) return undefined
    const result = await this.storage.scan({ prefix: PREFIX })
    let best: ProjectTarget | undefined
    for (const entry of result.entries) {
      const target = parse(entry.value)
      if (target === undefined) continue
      if (target.sessionID === query.exclude || target.projectID !== query.projectID) continue
      if (!this.live(target)) {
        void this.storage.remove(entry.key)
        continue
      }
      if (best === undefined || this.better(target, best, query.directory)) best = target
    }
    return best
  }

  private better(candidate: ProjectTarget, current: ProjectTarget, directory: string | undefined): boolean {
    if (candidate.current !== current.current) return candidate.current
    const candidateSame = candidate.directory === directory
    const currentSame = current.directory === directory
    if (candidateSame !== currentSame) return candidateSame
    return candidate.at > current.at
  }

  private live(target: ProjectTarget): boolean {
    return target.pid === undefined || this.alive(target.pid)
  }
}

function parse(value: unknown): ProjectTarget | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.sessionID !== "string" ||
    typeof record.projectID !== "string" ||
    typeof record.directory !== "string" ||
    typeof record.workspace !== "string" ||
    typeof record.current !== "boolean" ||
    typeof record.at !== "number"
  ) {
    return undefined
  }
  return {
    sessionID: record.sessionID,
    projectID: record.projectID,
    directory: record.directory,
    workspace: record.workspace,
    ...(typeof record.surface === "string" ? { surface: record.surface } : {}),
    ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
    current: record.current,
    at: record.at,
  }
}
