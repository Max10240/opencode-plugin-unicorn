export type TuiTarget = {
  readonly workspace: string
  readonly surface?: string
  readonly pid?: number
  /** Whether the registering TUI displays this Session right now, not just earlier. */
  readonly current: boolean
  readonly at: number
}

export type TuiTargetRegistration = {
  readonly workspace: string
  readonly surface?: string
  readonly pid?: number
  readonly current?: boolean
}

export type TuiTargetEntry = TuiTarget & {
  readonly sessionID: string
}

export type TuiTargetStoreOptions = {
  readonly now?: () => number
  readonly alive?: (pid: number) => boolean
}

/**
 * The TUI process owns the only authoritative cmux placement for its pane. It registers the
 * Session ids it currently displays; the server uses that target before any process-level
 * environment or cmux projection.
 */
export class TuiTargetStore {
  private readonly targets = new Map<string, TuiTarget>()
  private readonly now: () => number
  private readonly alive: (pid: number) => boolean

  constructor(options: TuiTargetStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.alive = options.alive ?? defaultPidAlive
  }

  register(sessionID: string, input: TuiTargetRegistration): TuiTarget {
    const target: TuiTarget = {
      workspace: input.workspace,
      ...(input.surface === undefined ? {} : { surface: input.surface }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      current: input.current ?? true,
      at: this.now(),
    }
    this.targets.set(sessionID, target)
    return target
  }

  get(sessionID: string): TuiTarget | undefined {
    const target = this.targets.get(sessionID)
    if (target === undefined) return undefined
    if (this.live(target)) return target
    this.targets.delete(sessionID)
    return undefined
  }

  clear(sessionID: string): boolean {
    return this.targets.delete(sessionID)
  }

  clearAll(): void {
    this.targets.clear()
  }

  list(): TuiTargetEntry[] {
    const entries: TuiTargetEntry[] = []
    for (const [sessionID, target] of this.targets) {
      if (!this.live(target)) {
        this.targets.delete(sessionID)
        continue
      }
      entries.push({ sessionID, ...target })
    }
    return entries
  }

  private live(target: TuiTarget): boolean {
    return target.pid === undefined || this.alive(target.pid)
  }
}

export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM"
  }
}
