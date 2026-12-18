import type { Context } from "@opencode/plugin/promise/plugin"

export type SessionStatus = "idle" | "running"

export interface OnlineSession {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly status: SessionStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly parentID?: string
  readonly workspaceID?: string
}

type EventContext = Pick<Context, "event" | "storage"> & {
  readonly location?: Context["location"]
}
type StorageContext = Pick<Context, "storage"> & {
  readonly session?: Pick<Context["session"], "list">
  readonly location?: Context["location"]
}

type SessionRecord = {
  id: string
  title?: string
  directory?: string
  status: SessionStatus
  createdAt: number
  updatedAt: number
  parentID?: string
  workspaceID?: string
}

type Watcher = {
  readonly key: string
  readonly controller: AbortController
  references: number
  seeded: boolean
  seeding?: Promise<void>
  generation: number
}

type Registry = {
  /** One merged view for the whole process: this feature is explicitly cross-folder. */
  readonly sessions: Map<string, SessionRecord>
  readonly deleted: Set<string>
  readonly watchers: Map<string, Watcher>
  /** The last authoritative server-wide session list. */
  live: Set<string>
}

const REGISTRY = Symbol.for("max10240.send-message-across-sessions.directory")
const SESSION_STORAGE_PREFIX = "online-sessions/"
const SEED_TIMEOUT_MS = 2_000
const TOOL_WAIT_MS = 250
const MAX_SCAN_PAGES = 200

function registry(): Registry {
  const value = globalThis as typeof globalThis & { [REGISTRY]?: Registry }
  return value[REGISTRY] ??= { sessions: new Map(), deleted: new Set(), watchers: new Map(), live: new Set() }
}

function watcherKey(context: Pick<StorageContext, "location">): string {
  return `${context.location?.directory ?? ""}\u0000${context.location?.workspaceID ?? ""}`
}

export function acquireSessionDirectory(context: EventContext): () => void {
  const state = registry()
  const key = watcherKey(context)
  let watcher = state.watchers.get(key)
  if (!watcher) {
    const controller = new AbortController()
    watcher = { key, controller, references: 0, seeded: false, generation: 0 }
    state.watchers.set(key, watcher)
    void watchEvents(context, watcher, controller.signal)
    // Seed outside the tool path. The first list call only waits briefly for it.
    void seed(context, watcher)
  }
  watcher.references += 1
  let released = false
  return () => {
    if (released) return
    released = true
    const current = state.watchers.get(key)
    if (!current) return
    current.references -= 1
    if (current.references > 0) return
    current.controller.abort()
    state.watchers.delete(key)
    if (state.watchers.size > 0) return
    state.sessions.clear()
    state.deleted.clear()
    state.live.clear()
  }
}

export function listOnlineSessions(excludeSessionID?: string): OnlineSession[] {
  return onlineFrom(registry().sessions, excludeSessionID)
}

function onlineFrom(sessions: ReadonlyMap<string, SessionRecord>, excludeSessionID?: string): OnlineSession[] {
  return [...sessions.values()]
    .filter((session) => session.id !== excludeSessionID)
    .sort((left, right) => right.updatedAt - left.updatedAt)
}

export interface RootSessionSnapshot {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly status: SessionStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly workspaceID?: string
}

export function listRootOnlineSessions(excludeSessionID?: string): OnlineSession[] {
  return [...registry().sessions.values()]
    .filter((session) => session.id !== excludeSessionID && session.parentID === undefined)
    .sort((left, right) => right.updatedAt - left.updatedAt)
}

/** Root, non-archived peer sessions, excluding subagent children. */
export async function listRootOnlineSessionsAcrossContexts(
  context: StorageContext,
  excludeSessionID?: string,
  timeoutMs = TOOL_WAIT_MS,
): Promise<OnlineSession[]> {
  await listOnlineSessionsAcrossContexts(context, excludeSessionID, timeoutMs)
  return listRootOnlineSessions(excludeSessionID)
}

/** Root, non-archived sessions currently known to the server directory, newest update first. */
export async function listRootSessionsSnapshot(
  context: StorageContext,
  excludeSessionID?: string,
): Promise<RootSessionSnapshot[]> {
  const all = await listRootOnlineSessionsAcrossContexts(context, excludeSessionID)
  return all.map((session) => ({
    id: session.id,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.directory === undefined ? {} : { directory: session.directory }),
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.workspaceID === undefined ? {} : { workspaceID: session.workspaceID }),
  }))
}

/** Record a session immediately after this plugin created it, before the event watcher catches up. */
export function rememberCreatedSession(session: {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly status: SessionStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly workspaceID?: string
}): RootSessionSnapshot {
  const state = registry()
  state.deleted.delete(session.id)
  state.live.add(session.id)
  const record: SessionRecord = {
    id: session.id,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.directory === undefined ? {} : { directory: session.directory }),
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.workspaceID === undefined ? {} : { workspaceID: session.workspaceID }),
  }
  state.sessions.set(record.id, record)
  return session
}

/** Remove a deleted session from the live directory without waiting for the deletion event. */
export function forgetSessionRecord(sessionID: string): void {
  const state = registry()
  state.sessions.delete(sessionID)
  state.deleted.add(sessionID)
  state.live.delete(sessionID)
}

/** Apply a successful rename to the live directory before the event watcher catches up. */
export function renameSessionRecord(sessionID: string, title: string, updatedAt = Date.now()): void {
  const state = registry()
  const current = state.sessions.get(sessionID)
  if (!current) return
  state.sessions.set(sessionID, { ...current, title, updatedAt })
}

/**
 * Returns the merged in-memory directory. It never queries the session database on the tool path:
 * each location's initial seed and event watcher own that work, so a busy turn cannot deadlock a
 * tool call.
 */
export async function listOnlineSessionsAcrossContexts(
  context: StorageContext,
  excludeSessionID?: string,
  timeoutMs = TOOL_WAIT_MS,
): Promise<OnlineSession[]> {
  const state = registry()
  const key = watcherKey(context)
  const watcher = state.watchers.get(key)
  if (!watcher) {
    // Direct callers (tests, or a tool before activation) still get a seed.
    const created: Watcher = { key, controller: new AbortController(), references: 0, seeded: false, generation: 0 }
    state.watchers.set(key, created)
    void seed(context, created)
    await withTimeout(created.seeding ?? Promise.resolve(), timeoutMs).catch(() => {})
  } else if (!watcher.seeded || state.sessions.size === 0) {
    if (!watcher.seeding) void seed(context, watcher, SEED_TIMEOUT_MS, watcher.seeded && state.sessions.size === 0)
    if (watcher.seeding) await withTimeout(watcher.seeding, timeoutMs).catch(() => {})
  }
  const merged = new Map(state.sessions)
  const live = state.live
  if (live.size > 0 && typeof context.storage?.scan === "function") {
    await withTimeout(scanStoredSessions(context, merged), timeoutMs).catch(() => {})
    for (const id of merged.keys()) if (!live.has(id)) merged.delete(id)
  }
  return onlineFrom(merged, excludeSessionID)
}

/** Test isolation: drop every process-wide watcher and record. */
export function resetSessionDirectoryForTests(): void {
  const state = registry()
  for (const watcher of state.watchers.values()) watcher.controller.abort()
  state.watchers.clear()
  state.sessions.clear()
  state.deleted.clear()
  state.live.clear()
}

async function seed(
  context: StorageContext,
  watcher: Watcher,
  timeoutMs = SEED_TIMEOUT_MS,
  force = false,
): Promise<void> {
  if (watcher.seeding) return watcher.seeding
  if (watcher.seeded && !force) return
  const state = registry()
  const run = watcher.generation
  const started = Date.now()
  const current = (async () => {
    const all = new Map(state.sessions)
    const merge = () => {
      if (watcher.generation !== run) return
      for (const [id, record] of all) {
        if (state.deleted.has(id)) continue
        const existing = state.sessions.get(id)
        if (!existing || record.updatedAt > existing.updatedAt) state.sessions.set(id, record)
      }
    }
    if (typeof context.storage?.scan === "function") {
      await withTimeout(scanStoredSessions(context, all), timeoutMs).catch(() => undefined)
      merge()
    }
    const authoritative = await withTimeout(listFromSessionApi(context), timeoutMs).catch(() => undefined)
    if (watcher.generation !== run) return
    if (authoritative !== undefined) {
      for (const record of authoritative) {
        all.set(record.id, record)
        // The authoritative row wins even when a stored copy has the same timestamp.
        state.sessions.set(record.id, record)
      }
      const live = new Set(authoritative.map((session) => session.id))
      // Keep sessions that appeared while the authoritative list was being read.
      for (const [id, record] of state.sessions) {
        if (record.updatedAt >= started) live.add(id)
      }
      if (live.size > 0) state.live = live
      void withTimeout(pruneStoredSessions(context, live, started), timeoutMs).catch(() => {})
    }
    merge()
    if (watcher.generation === run) watcher.seeded = true
  })()
  watcher.seeding = current
  void current.finally(() => {
    if (watcher.seeding === current) watcher.seeding = undefined
  }).catch(() => {})
  return current
}

async function listFromSessionApi(context: StorageContext): Promise<SessionRecord[] | undefined> {
  const list = context.session?.list
  if (typeof list !== "function") return undefined
  const result: SessionRecord[] = []
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    const page = await list({
      limit: 200,
      order: "desc",
      archived: false,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (!page || !Array.isArray(page.data)) return undefined
    for (const info of page.data) {
      const record = recordFromInfo(info)
      if (record) result.push(record)
    }
    const next = page.cursor?.next
    if (typeof next !== "string" || !next) break
    cursor = next
  }
  return result
}

function recordFromInfo(info: {
  readonly id: string
  readonly title?: string
  readonly parentID?: string
  readonly location?: { readonly directory?: string; readonly workspaceID?: string }
  readonly time?: { readonly created?: number; readonly updated?: number; readonly busy?: number; readonly idle?: number }
}): SessionRecord | undefined {
  if (!info || typeof info.id !== "string" || !info.time) return undefined
  const created = Number(info.time.created)
  const updated = Number(info.time.updated)
  if (!Number.isFinite(created) || !Number.isFinite(updated)) return undefined
  const busy = info.time.busy
  const idle = info.time.idle
  return {
    id: info.id,
    title: info.title,
    directory: info.location?.directory,
    status: busy !== undefined && (idle === undefined || busy > idle) ? "running" : "idle",
    createdAt: created,
    updatedAt: updated,
    ...(typeof info.parentID === "string" ? { parentID: info.parentID } : {}),
    ...(typeof info.location?.workspaceID === "string" ? { workspaceID: info.location.workspaceID } : {}),
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

async function pruneStoredSessions(context: StorageContext, live: ReadonlySet<string>, started: number) {
  if (typeof context.storage?.scan !== "function") return
  const state = registry()
  let after: string | undefined
  const seen = new Set<string>()
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    if (state.watchers.size === 0) return
    const page = await context.storage.scan({
      prefix: SESSION_STORAGE_PREFIX,
      limit: 200,
      ...(after === undefined ? {} : { after }),
    })
    if (!page || !Array.isArray(page.entries)) return
    for (const entry of page.entries) {
      if (!isSessionRecord(entry.value) || live.has(entry.value.id)) continue
      // A session created while the authoritative list was being read must not be pruned.
      if (entry.value.updatedAt >= started) continue
      state.sessions.delete(entry.value.id)
      try { await context.storage.remove(entry.key) } catch {}
    }
    const next = typeof page.next === "string" && page.next ? page.next : undefined
    if (!next || next === after || seen.has(next) || page.entries.length === 0) return
    seen.add(next)
    after = next
  }
}

async function scanStoredSessions(context: StorageContext, all: Map<string, SessionRecord>) {
  let after: string | undefined
  const seen = new Set<string>()
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    const page = await context.storage.scan({
      prefix: SESSION_STORAGE_PREFIX,
      limit: 200,
      ...(after === undefined ? {} : { after }),
    })
    if (!page || !Array.isArray(page.entries)) return
    for (const entry of page.entries) {
      if (!isSessionRecord(entry.value)) continue
      const current = all.get(entry.value.id)
      if (!current || entry.value.updatedAt > current.updatedAt) all.set(entry.value.id, entry.value)
    }
    const next = typeof page.next === "string" && page.next ? page.next : undefined
    if (!next || next === after || seen.has(next) || page.entries.length === 0) return
    seen.add(next)
    after = next
  }
}

async function watchEvents(context: EventContext, watcher: Watcher, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      for await (const event of context.event.subscribe({ signal })) {
        const typedEvent = event as unknown as {
          type: string
          created?: number
          location?: { directory?: string }
          data?: unknown
        }
        const updated = updateFromEvent(typedEvent)
        if (!updated) continue

        try {
          if (typedEvent.type === "session.deleted") {
            await context.storage.remove(sessionStorageKey(updated.id))
          } else if (isSessionDirectoryEvent(typedEvent.type)) {
            await context.storage.set(sessionStorageKey(updated.id), toStorageRecord(updated))
          }
        } catch {
          // Keep the in-memory directory live when durable storage fails.
        }
      }
    } catch {
      // Reconnect and re-seed to recover events missed during the gap.
    }
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000)
      signal.addEventListener("abort", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    })
    if (signal.aborted) return
    void seed(context, watcher, SEED_TIMEOUT_MS, true)
  }
}

function updateFromEvent(event: {
  readonly type: string
  readonly created?: number
  readonly location?: { readonly directory?: string }
  readonly data?: unknown
}): SessionRecord | undefined {
  const state = registry()
  const data = isRecord(event.data) ? event.data : {}
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
  if (!sessionID) return
  const now = typeof event.created === "number" ? event.created : Date.now()

  if (event.type === "session.deleted") {
    state.sessions.delete(sessionID)
    state.deleted.add(sessionID)
    state.live.delete(sessionID)
    return { id: sessionID, status: "idle", createdAt: now, updatedAt: now }
  }

  state.deleted.delete(sessionID)
  state.live.add(sessionID)
  const current = state.sessions.get(sessionID)
  if (event.type === "session.created") {
    const location = isRecord(data.location) ? data.location : undefined
    const record: SessionRecord = {
      id: sessionID,
      title: typeof data.title === "string" ? data.title : undefined,
      directory:
        typeof location?.directory === "string" ? location.directory : event.location?.directory,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      ...(typeof data.parentID === "string" ? { parentID: data.parentID } : {}),
      ...(typeof location?.workspaceID === "string" ? { workspaceID: location.workspaceID } : {}),
    }
    state.sessions.set(sessionID, record)
    return record
  }

  const next: SessionRecord = {
    id: sessionID,
    title: current?.title,
    directory: current?.directory ?? event.location?.directory,
    status: current?.status ?? "idle",
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
    ...(current?.parentID === undefined ? (typeof data.parentID === "string" ? { parentID: data.parentID } : {}) : { parentID: current.parentID }),
    ...(current?.workspaceID === undefined ? {} : { workspaceID: current.workspaceID }),
  }

  if (event.type === "session.execution.started") next.status = "running"
  if (
    event.type === "session.execution.succeeded" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted"
  )
    next.status = "idle"
  if (event.type === "session.renamed" && typeof data.title === "string") next.title = data.title
  if (event.type === "session.moved") {
    const location = isRecord(data.location) ? data.location : undefined
    if (typeof location?.directory === "string") next.directory = location.directory
    if (typeof location?.workspaceID === "string") next.workspaceID = location.workspaceID
  }

  state.sessions.set(sessionID, next)
  return next
}

function isSessionDirectoryEvent(type: string) {
  return (
    type === "session.created" ||
    type === "session.viewed" ||
    type === "session.renamed" ||
    type === "session.moved" ||
    type === "session.execution.started" ||
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted"
  )
}

function sessionStorageKey(sessionID: string) {
  return `${SESSION_STORAGE_PREFIX}${encodeURIComponent(sessionID)}`
}

function toStorageRecord(session: SessionRecord) {
  return Object.fromEntries(Object.entries(session).filter(([, value]) => value !== undefined)) as Parameters<
    Context["storage"]["set"]
  >[1]
}

function isSessionRecord(value: unknown): value is SessionRecord {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    (value.status === "idle" || value.status === "running") &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number" &&
    (value.title === undefined || typeof value.title === "string") &&
    (value.directory === undefined || typeof value.directory === "string") &&
    (value.parentID === undefined || typeof value.parentID === "string") &&
    (value.workspaceID === undefined || typeof value.workspaceID === "string")
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
