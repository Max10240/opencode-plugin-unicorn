import { randomUUID } from "node:crypto"
import type { Dirent } from "node:fs"
import { appendFile, chmod, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { SessionCompaction, SessionContext, SessionHttpRequest, SessionPrompt } from "@opencode/plugin/promise/session"
import {
  compactionKey,
  detectCompaction,
  isPrefixExtension,
  lastUserMessage,
  messageFingerprints,
  type UserMessageInfo,
} from "./fingerprint.js"
import { exchangeFolder, isInside, recordingID as makeRecordingID, safeSegment } from "./names.js"
import { resolveRoot, type ResolvedOptions } from "./options.js"
import {
  bodyFileName,
  deltaFileName,
  humanDiff,
  humanFileName,
  inspectBody,
  makeByteDelta,
  protocolTag,
  readRequestBody,
  redactUrl,
  redactHeaders,
  sha256,
  type BodyFormat,
} from "./wire.js"
import type { ListInput, RecordingStatus, RecordingSummary, StartInput, StopInput } from "./types.js"

type PluginContext = Pick<Context, "options" | "rpc" | "session" | "event" | "location" | "storage">

type Manifest = {
  schema: 1
  recordingID: string
  sessionID: string
  title?: string
  directory: string
  owner?: { directory: string; realpath: string }
  root: string
  relativePath: string
  createdAt: number
  updatedAt: number
  stoppedAt?: number
  status: "recording" | "stopped" | "interrupted"
  endReason?: string
  counts: {
    calls: number
    exchanges: number
    bytes: number
    primary: number
    compaction: number
    auxiliary: number
  }
  lastSeq: number
  lastCallAt?: number
}

type Exchange = {
  number: number
  id: string
  promptID?: string
  text: string
  firstSeq: number
  lastSeq: number
  dir: string
}

type PendingContext = {
  fingerprints: string[]
  messages: readonly unknown[]
  compaction?: "summary" | "native"
  prompt?: UserMessageInfo
}

type Capture = {
  readonly kind: SessionHttpRequest["kind"]
  readonly body: Buffer
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly model?: { readonly id?: unknown; readonly providerID?: unknown }
  readonly agent?: unknown
  readonly transport: "http" | "websocket"
  readonly pending?: PendingContext
}

type Runtime = {
  manager: unknown
  manifest: Manifest
  dir: string
  requestsPath: string
  queue: Promise<void>
  nextSeq: number
  exchangeNumber: number
  exchange?: Exchange
  lastPrimary?: {
    seq: number
    fingerprints: string[]
    body: Buffer
    path: string
  }
  pending?: PendingContext
  wsHandshake?: { readonly url: string; readonly headers: Record<string, string> }
  pendingWs?: Capture
  landed: boolean
  lastCompactionKey?: string
  compactionResetAwaitingKey?: boolean
  finished: boolean
  inFlight: number
  idleWaiters: Array<() => void>
  abort: AbortController
}

type CallRecord = {
  seq: number
  kind: "primary" | "compaction" | "title" | "generate"
  chain: "primary" | "compaction" | "auxiliary"
  mode: "full" | "delta"
  reason?:
    | "first"
    | "compaction"
    | "context-rewrite"
    | "compaction-request"
    | "auxiliary"
  base?: number
  exchange: number
  exchangeID: string
  model?: string
  provider?: string
  agent?: string
  url: string
  method: string
  transport: "http" | "websocket"
  protocol: string
  headers: Record<string, string>
  at: number
  bytes: number
  sha256: string
  bodyEncoding: "utf-8" | "binary"
  bodyFormat: BodyFormat
  machine: string
  human?: string
  baseBytes?: number
  baseSha256?: string
  insertBytes?: number
  removeBytes?: number
}

function log(error: unknown) {
  console.warn(`Session record: ${error instanceof Error ? error.message : String(error)}`)
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

async function atomicWrite(file: string, data: string | Buffer, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, data, { mode })
  await rename(temporary, file)
  await chmod(file, mode).catch(() => undefined)
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  await atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`)
}

function summaryFromRuntime(runtime: Runtime): RecordingSummary {
  const manifest = runtime.manifest
  return {
    recordingID: manifest.recordingID,
    sessionID: manifest.sessionID,
    ...(manifest.title === undefined ? {} : { title: manifest.title }),
    directory: manifest.directory,
    path: runtime.dir,
    startedAt: manifest.createdAt,
    ...(manifest.stoppedAt === undefined ? {} : { stoppedAt: manifest.stoppedAt }),
    ...(manifest.lastCallAt === undefined ? {} : { lastCallAt: manifest.lastCallAt }),
    status: "recording",
    active: true,
    calls: manifest.counts.calls,
    exchanges: manifest.counts.exchanges,
    bytes: manifest.counts.bytes,
    lastSeq: manifest.lastSeq,
    ...(manifest.endReason === undefined ? {} : { endReason: manifest.endReason }),
  }
}

function summaryFromManifest(manifest: Manifest, dir: string): RecordingSummary {
  const status: RecordingStatus =
    manifest.status === "recording" ? "interrupted" : manifest.status
  return {
    recordingID: manifest.recordingID,
    sessionID: manifest.sessionID,
    ...(manifest.title === undefined ? {} : { title: manifest.title }),
    directory: manifest.directory,
    path: dir,
    startedAt: manifest.createdAt,
    ...(manifest.stoppedAt === undefined ? {} : { stoppedAt: manifest.stoppedAt }),
    ...(manifest.lastCallAt === undefined ? {} : { lastCallAt: manifest.lastCallAt }),
    status,
    active: false,
    calls: manifest.counts.calls,
    exchanges: manifest.counts.exchanges,
    bytes: manifest.counts.bytes,
    lastSeq: manifest.lastSeq,
    ...(manifest.endReason === undefined ? {} : { endReason: manifest.endReason }),
  }
}

function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt
  if (prompt && typeof prompt === "object" && "text" in prompt) {
    const text = (prompt as { text?: unknown }).text
    if (typeof text === "string") return text
  }
  return ""
}

function emptyCounts() {
  return { calls: 0, exchanges: 0, bytes: 0, primary: 0, compaction: 0, auxiliary: 0 }
}

const ROOTS_KEY = "sessionRecord.roots"
const SHARED_KEY = Symbol.for("max10240.session-record.runtime")

type SharedRuntime = {
  active: Map<string, Runtime>
  byID: Map<string, Runtime>
  lastPrompt: Map<string, { id: string; text: string }>
}

function sharedRuntime(): SharedRuntime {
  const registry = globalThis as typeof globalThis & { [SHARED_KEY]?: SharedRuntime }
  return (registry[SHARED_KEY] ??= { active: new Map(), byID: new Map(), lastPrompt: new Map() })
}

export class SessionRecordManager {
  private readonly shared = sharedRuntime()
  private readonly eventAbort = new AbortController()
  private readonly roots = new Set<string>()
  private ownerReal: string | undefined
  private rootsLoaded = false

  constructor(
    private readonly context: PluginContext,
    private readonly options: ResolvedOptions,
    private readonly root: string,
  ) {
    this.roots.add(path.resolve(root))
  }

  async start(input: StartInput): Promise<RecordingSummary> {
    const sessionID = input.sessionID
    if (!sessionID) throw new Error("A session ID is required")
    if (this.shared.active.has(sessionID)) throw new Error("A recording is already running for this session")

    const info = await this.sessionInfo(sessionID)
    if (info === undefined) throw new Error("Session not found in this project")
    const projectDirectory = this.context.location?.directory ?? process.cwd()
    const directory = info.directory ?? projectDirectory

    const root = input.directory === undefined ? this.root : resolveRoot(input.directory, directory)
    await this.rememberRoot(root)
    await mkdir(root, { recursive: true, mode: 0o700 })

    const createdAt = Date.now()
    const sessionSegment = safeSegment(sessionID, "session")
    let recordingID = makeRecordingID(new Date(createdAt))
    let dir = path.join(root, sessionSegment, recordingID)
    for (let suffix = 2; await exists(dir); suffix += 1) {
      recordingID = `${makeRecordingID(new Date(createdAt))}-${suffix}`
      dir = path.join(root, sessionSegment, recordingID)
    }

    const exchanges = path.join(dir, "exchanges")
    const auxiliary = path.join(dir, "auxiliary")
    await mkdir(exchanges, { recursive: true, mode: 0o700 })
    await mkdir(auxiliary, { recursive: true, mode: 0o700 })
    const requestsPath = path.join(dir, "requests.jsonl")
    await atomicWrite(requestsPath, "")

    const manifest: Manifest = {
      schema: 1,
      recordingID,
      sessionID,
      ...(info.title === undefined ? {} : { title: info.title }),
      directory,
      owner: {
        directory,
        realpath: await realpath(directory).catch(() => directory),
      },
      root,
      relativePath: path.join(sessionSegment, recordingID).split(path.sep).join("/"),
      createdAt,
      updatedAt: createdAt,
      status: "recording",
      counts: emptyCounts(),
      lastSeq: 0,
    }
    await atomicJson(path.join(dir, "manifest.json"), manifest)

    const runtime: Runtime = {
      manager: this,
      manifest,
      dir,
      requestsPath,
      queue: Promise.resolve(),
      nextSeq: 1,
      exchangeNumber: 0,
      landed: false,
      finished: false,
      inFlight: 0,
      idleWaiters: [],
      abort: new AbortController(),
    }
    this.shared.active.set(sessionID, runtime)
    this.shared.byID.set(recordingID, runtime)
    return summaryFromRuntime(runtime)
  }

  async stop(input: StopInput): Promise<RecordingSummary> {
    const runtime =
      input.recordingID !== undefined
        ? this.shared.byID.get(input.recordingID)
        : input.sessionID !== undefined
          ? this.shared.active.get(input.sessionID)
          : undefined
    if (runtime === undefined) throw new Error("Recording is not running")
    if (!(await this.sameOwner(runtime))) throw new Error("Recording is not in this project")
    await this.finish(runtime, "stopped", "stopped")
    return summaryFromManifest(runtime.manifest, runtime.dir)
  }

  async list(input: ListInput = {}): Promise<RecordingSummary[]> {
    const result: RecordingSummary[] = []
    for (const found of await this.scan()) {
      const runtime = this.shared.byID.get(found.manifest.recordingID)
      const summary = runtime === undefined ? summaryFromManifest(found.manifest, found.dir) : summaryFromRuntime(runtime)
      if (input.sessionID !== undefined && summary.sessionID !== input.sessionID) continue
      if (input.active === true && !summary.active) continue
      if (input.active === false && summary.active) continue
      result.push(summary)
    }
    result.sort((left, right) => right.startedAt - left.startedAt)
    return result
  }

  async get(recordingID: string): Promise<RecordingSummary> {
    const runtime = this.shared.byID.get(recordingID)
    if (runtime !== undefined) {
      if (!(await this.sameOwner(runtime))) throw new Error("Recording not found")
      return summaryFromRuntime(runtime)
    }
    const found = (await this.scan()).find((item) => item.manifest.recordingID === recordingID)
    if (found === undefined) throw new Error("Recording not found")
    return summaryFromManifest(found.manifest, found.dir)
  }

  async remove(recordingID: string): Promise<boolean> {
    const active = this.shared.byID.get(recordingID)
    if (active !== undefined && (await this.sameOwner(active))) throw new Error("Stop the recording before deleting it")
    const found = (await this.scan()).find((item) => item.manifest.recordingID === recordingID)
    if (found === undefined) throw new Error("Recording not found")
    const manifestRoot = found.manifest.root ?? this.root
    const [root, dir] = await Promise.all([
      realpath(manifestRoot).catch(() => manifestRoot),
      realpath(found.dir).catch(() => found.dir),
    ])
    if (!isInside(root, dir)) throw new Error("Recording is outside the recording root")
    if (found.manifest.recordingID !== recordingID) throw new Error("Recording manifest does not match")
    await rm(found.dir, { recursive: true, force: false })
    return true
  }

  async status(sessionID: string): Promise<{ active: RecordingSummary[]; interrupted: RecordingSummary[] }> {
    const recordings = await this.list({ sessionID })
    return {
      active: recordings.filter((item) => item.status === "recording"),
      interrupted: recordings.filter((item) => item.status === "interrupted"),
    }
  }

  onPrompt(event: SessionPrompt): void {
    const sessionID = String(event.sessionID)
    if (!this.shared.active.has(sessionID)) return
    this.shared.lastPrompt.set(sessionID, {
      id: String(event.messageID),
      text: promptText(event.prompt),
    })
  }

  onContext(event: SessionContext): void {
    const runtime = this.shared.active.get(String(event.sessionID))
    if (runtime === undefined) return
    const messages = Array.isArray(event.messages) ? event.messages : []
    const known = this.shared.lastPrompt.get(String(event.sessionID))
    let prompt: UserMessageInfo | undefined
    if (known !== undefined && messages.some((message) => isRecord(message) && message.id === known.id)) {
      prompt = { id: known.id, text: known.text, key: known.id }
    } else {
      prompt = lastUserMessage(messages)
    }
    const compaction = detectCompaction(messages)
    runtime.pending = {
      fingerprints: messageFingerprints(messages),
      messages,
      ...(compaction === undefined ? {} : { compaction }),
      ...(prompt === undefined ? {} : { prompt }),
    }
  }

  onCompaction(_event: SessionCompaction): void {
    // The compaction request is recorded by http.request. Do not mark the context as reset here:
    // a background summary request can be discarded, and the next primary's context decides.
  }

  async onHttpRequest(event: SessionHttpRequest): Promise<void> {
    const runtime = this.shared.active.get(String(event.sessionID))
    if (runtime === undefined || runtime.finished) return
    // A buffered WebSocket frame that never got a response was superseded by HTTP fallback
    // for the same request kind. Other kinds (title, compaction) run independently.
    if (runtime.pendingWs?.kind === event.kind) runtime.pendingWs = undefined
    runtime.inFlight += 1
    try {
      const body = await readRequestBody(event.request)
      await this.record(runtime, {
        kind: event.kind,
        body,
        url: redactUrl(event.request.url),
        method: event.request.method,
        headers: redactHeaders(event.request.headers),
        model: event.model,
        agent: event.agent,
        transport: "http",
      })
    } finally {
      runtime.inFlight -= 1
      if (runtime.inFlight === 0) {
        for (const resolve of runtime.idleWaiters.splice(0)) resolve()
      }
    }
  }

  onWsHandshake(event: { readonly sessionID: unknown; readonly url: string; readonly headers: Record<string, string> }): void {
    const runtime = this.shared.active.get(String(event.sessionID))
    if (runtime === undefined) return
    runtime.wsHandshake = { url: redactUrl(event.url), headers: redactHeaders(new Headers(event.headers)) }
  }

  async onWsSend(event: {
    readonly sessionID: unknown
    readonly kind: SessionHttpRequest["kind"]
    readonly agent?: unknown
    readonly model?: { readonly id?: unknown; readonly providerID?: unknown }
    readonly frame: string
  }): Promise<void> {
    const runtime = this.shared.active.get(String(event.sessionID))
    if (runtime === undefined || runtime.finished) return
    // A new send supersedes an unanswered frame: the previous attempt failed or fell back.
    // Await it so sequencing and the primary chain stay in wire order.
    if (runtime.pendingWs !== undefined) {
      const previous = runtime.pendingWs
      runtime.pendingWs = undefined
      await this.commitWs(runtime, previous).catch(log)
      // A stop may have landed while the previous frame was being written.
      if (runtime.finished || this.shared.active.get(String(event.sessionID)) !== runtime) return
    }
    const pending = event.kind === "primary" ? runtime.pending : undefined
    if (event.kind === "primary") runtime.pending = undefined
    runtime.pendingWs = {
      kind: event.kind,
      body: Buffer.from(event.frame, "utf8"),
      url: runtime.wsHandshake?.url ?? "",
      method: "WS",
      headers: runtime.wsHandshake?.headers ?? {},
      model: event.model,
      agent: event.agent,
      transport: "websocket",
      ...(pending === undefined ? {} : { pending }),
    }
  }

  async onWsReceive(event: { readonly sessionID: unknown }): Promise<void> {
    const runtime = this.shared.active.get(String(event.sessionID))
    if (runtime === undefined || runtime.pendingWs === undefined) return
    const capture = runtime.pendingWs
    runtime.pendingWs = undefined
    await this.commitWs(runtime, capture)
  }

  private async commitWs(runtime: Runtime, capture: Capture): Promise<void> {
    runtime.inFlight += 1
    try {
      await this.record(runtime, capture)
    } finally {
      runtime.inFlight -= 1
      if (runtime.inFlight === 0) {
        for (const resolve of runtime.idleWaiters.splice(0)) resolve()
      }
    }
  }

  watchEvents(): () => void {
    if (typeof this.context.event?.subscribe !== "function") return () => {}
    const signal = this.eventAbort.signal
    void (async () => {
      while (!signal.aborted) {
        try {
          for await (const event of this.context.event.subscribe({ signal })) {
            const data = event.data as { sessionID?: unknown; native?: unknown }
            const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
            if (sessionID === undefined) continue
            if (event.type === "session.compaction.ended") {
              const runtime = this.shared.active.get(sessionID)
              if (runtime !== undefined) runtime.landed = true
              continue
            }
            if (event.type !== "session.deleted") continue
            const runtime = this.shared.active.get(sessionID)
            if (runtime !== undefined) await this.finish(runtime, "stopped", "session-deleted")
          }
        } catch {
          // Reconnect below; a dropped stream must not stop the recorder.
        }
        if (signal.aborted) return
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000)
          signal.addEventListener("abort", () => {
            clearTimeout(timer)
            resolve()
          }, { once: true })
        })
      }
    })()
    return () => this.eventAbort.abort()
  }

  async shutdown(): Promise<void> {
    this.eventAbort.abort()
    await Promise.allSettled(
      [...this.shared.active.values()]
        .filter((runtime) => runtime.manager === this)
        .map((runtime) => this.finish(runtime, "interrupted", "plugin-stop")),
    )
  }

  private async finish(runtime: Runtime, status: "stopped" | "interrupted", reason: string): Promise<void> {
    if (runtime.finished) return
    runtime.finished = true
    runtime.abort.abort()
    if (runtime.pendingWs !== undefined) {
      const capture = runtime.pendingWs
      runtime.pendingWs = undefined
      await this.commitWs(runtime, capture).catch(log)
    }
    if (runtime.inFlight > 0) {
      await new Promise<void>((resolve) => runtime.idleWaiters.push(resolve))
    }
    await runtime.queue.catch(() => undefined)
    runtime.manifest.status = status
    runtime.manifest.stoppedAt = Date.now()
    runtime.manifest.endReason = reason
    runtime.manifest.updatedAt = Date.now()
    await atomicJson(path.join(runtime.dir, "manifest.json"), runtime.manifest).catch(() => undefined)
    this.shared.active.delete(runtime.manifest.sessionID)
    this.shared.byID.delete(runtime.manifest.recordingID)
    this.shared.lastPrompt.delete(runtime.manifest.sessionID)
  }

  private async sessionInfo(sessionID: string): Promise<{ directory?: string; title?: string } | undefined> {
    try {
      const info = await this.context.session.get({ sessionID: sessionID as never })
      if (!info) return undefined
      const directory = info.location?.directory
      return {
        ...(typeof directory === "string" ? { directory } : {}),
        ...(typeof info.title === "string" ? { title: info.title } : {}),
      }
    } catch {
      return undefined
    }
  }

  private async sameOwner(runtime: Runtime): Promise<boolean> {
    const owner = await this.ownerRealPath()
    const manifestOwner =
      runtime.manifest.owner?.realpath ??
      (await realpath(runtime.manifest.directory).catch(() => runtime.manifest.directory))
    return manifestOwner === owner
  }

  private async ownerRealPath(): Promise<string> {
    if (this.ownerReal !== undefined) return this.ownerReal
    const directory = this.context.location?.directory ?? process.cwd()
    this.ownerReal = await realpath(directory).catch(() => directory)
    return this.ownerReal
  }

  private async scan(): Promise<Array<{ dir: string; manifest: Manifest }>> {
    const result: Array<{ dir: string; manifest: Manifest }> = []
    const owner = await this.ownerRealPath()
    const seen = new Set<string>()
    await this.loadRoots()
    for (const root of this.roots) await this.scanRoot(root, owner, seen, result)
    // Active recordings may live under a custom root this instance has not scanned yet.
    for (const runtime of this.shared.active.values()) {
      if (runtime.manifest.owner?.realpath !== owner) continue
      if (result.some((item) => item.manifest.recordingID === runtime.manifest.recordingID)) continue
      result.push({ dir: runtime.dir, manifest: runtime.manifest })
    }
    return result
  }

  private async scanRoot(
    root: string,
    owner: string,
    seen: Set<string>,
    result: Array<{ dir: string; manifest: Manifest }>,
  ): Promise<void> {
    let sessions: Dirent[]
    try {
      sessions = await readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const session of sessions) {
      if (!session.isDirectory() || session.name.startsWith(".")) continue
      const sessionPath = path.join(root, session.name)
      let recordings: Dirent[]
      try {
        recordings = await readdir(sessionPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const recording of recordings) {
        if (!recording.isDirectory() || recording.name.startsWith(".")) continue
        const dir = path.join(sessionPath, recording.name)
        if (seen.has(dir)) continue
        seen.add(dir)
        try {
          const parsed = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")) as Manifest
          if (parsed?.schema !== 1 || typeof parsed.recordingID !== "string") continue
          const manifestOwner =
            parsed.owner?.realpath ??
            (await realpath(parsed.directory ?? "").catch(() => parsed.directory ?? ""))
          if (manifestOwner !== owner) continue
          const active = this.shared.byID.get(parsed.recordingID)
          if (active !== undefined) {
            result.push({ dir: active.dir, manifest: active.manifest })
            continue
          }
          result.push({ dir, manifest: parsed })
        } catch {
          // A manifest being created or removed between scans is skipped.
        }
      }
    }
  }

  private async loadRoots(): Promise<void> {
    if (this.rootsLoaded) return
    this.rootsLoaded = true
    const storage = this.context.storage
    if (typeof storage?.get !== "function") return
    try {
      const value = (await storage.get(ROOTS_KEY)) as { roots?: unknown } | undefined
      if (!value || !Array.isArray(value.roots)) return
      for (const root of value.roots) {
        if (typeof root === "string" && root.trim()) this.roots.add(path.resolve(root))
      }
    } catch {
      // A missing or corrupt registry only hides custom roots until they are used again.
    }
  }

  private async rememberRoot(root: string): Promise<void> {
    await this.loadRoots()
    const resolved = path.resolve(root)
    if (this.roots.has(resolved)) return
    this.roots.add(resolved)
    const storage = this.context.storage
    if (typeof storage?.set !== "function") return
    try {
      await storage.set(ROOTS_KEY, { roots: [...this.roots] } as never)
    } catch {
      // The recording still works; only discovery after a restart depends on this.
    }
  }

  private async record(runtime: Runtime, capture: Capture): Promise<void> {
    const seq = runtime.nextSeq
    runtime.nextSeq += 1
    const kind = capture.kind
    const body = capture.body
    const pending =
      capture.pending ?? (kind === "primary" && capture.transport === "http" ? runtime.pending : undefined)
    if (kind === "primary" && capture.transport === "http") runtime.pending = undefined

    let chain: CallRecord["chain"] = kind === "primary" ? "primary" : kind === "compaction" ? "compaction" : "auxiliary"
    let mode: "full" | "delta" = "full"
    let reason: CallRecord["reason"] = kind === "primary" ? "first" : kind === "compaction" ? "compaction-request" : "auxiliary"
    let base: number | undefined
    const previous = runtime.lastPrimary

    if (kind === "primary") {
      if (previous === undefined) {
        mode = "full"
        reason = "first"
      } else if (pending !== undefined) {
        // A landed reset recorded without pending context adopts this checkpoint as its own,
        // so the same compaction is not counted again from the pending path.
        const key = pending.compaction === undefined ? undefined : compactionKey(pending.messages)
        const adopted = runtime.compactionResetAwaitingKey === true && key !== undefined
        if (adopted) {
          runtime.lastCompactionKey = key
          runtime.compactionResetAwaitingKey = false
        }
        if (isPrefixExtension(previous.fingerprints, pending.fingerprints)) {
          mode = "delta"
          reason = undefined
          base = previous.seq
        } else {
          mode = "full"
          if (key !== undefined && !adopted && key !== runtime.lastCompactionKey) {
            reason = "compaction"
            runtime.lastCompactionKey = key
          } else if (pending.compaction !== undefined && key === undefined) {
            reason = "compaction"
          } else {
            reason = "context-rewrite"
          }
        }
      } else if (runtime.landed) {
        mode = "full"
        if (runtime.compactionResetAwaitingKey === true) {
          reason = "context-rewrite"
        } else {
          reason = "compaction"
          runtime.compactionResetAwaitingKey = true
        }
      } else {
        mode = "delta"
        reason = undefined
        base = previous.seq
      }
      runtime.landed = false
    }

    if (mode === "delta" && previous === undefined) {
      mode = "full"
      reason = "first"
    }

    const known = kind === "compaction" ? this.knownPrompt(runtime.manifest.sessionID) : undefined
    const exchange =
      chain === "auxiliary"
        ? undefined
        : await this.ensureExchange(runtime, pending?.prompt ?? known, pending?.messages, seq)
    const directory = chain === "auxiliary" ? path.join(runtime.dir, "auxiliary") : exchange!.dir
    await mkdir(directory, { recursive: true, mode: 0o700 })

    const info = inspectBody(body)
    const fullPath = path.join(directory, bodyFileName(seq, info.format))
    const machinePath = mode === "full" ? fullPath : path.join(directory, deltaFileName(seq))
    const humanPath = mode === "delta" ? path.join(directory, humanFileName(seq)) : undefined

    const record: CallRecord = {
      seq,
      kind,
      chain,
      mode,
      ...(reason === undefined ? {} : { reason }),
      ...(base === undefined ? {} : { base }),
      exchange: exchange?.number ?? 0,
      exchangeID: exchange?.id ?? "auxiliary",
      ...(capture.model?.id === undefined ? {} : { model: String(capture.model.id) }),
      ...(capture.model?.providerID === undefined ? {} : { provider: String(capture.model.providerID) }),
      ...(capture.agent === undefined ? {} : { agent: String(capture.agent) }),
      url: capture.url,
      method: capture.method,
      transport: capture.transport,
      protocol: protocolTag(capture.url),
      headers: capture.headers,
      at: Date.now(),
      bytes: body.length,
      sha256: sha256(body),
      bodyEncoding: info.encoding,
      bodyFormat: info.format,
      machine: this.relative(runtime, machinePath),
      ...(humanPath === undefined ? {} : { human: this.relative(runtime, humanPath) }),
    }

    const delta =
      mode === "delta" && previous !== undefined
        ? makeByteDelta({ seq, baseSeq: previous.seq, base: previous.body, next: body })
        : undefined
    if (delta !== undefined) {
      record.baseBytes = delta.baseBytes
      record.baseSha256 = delta.baseSha256
      record.insertBytes = delta.insertBytes
      record.removeBytes = delta.removeBytes
    }

    await this.enqueue(runtime, async () => {
      if (mode === "full") {
        await atomicWrite(fullPath, body)
      } else if (delta !== undefined) {
        await atomicWrite(machinePath, `${JSON.stringify(delta, null, 2)}\n`)
      }
      await chmod(machinePath, 0o600).catch(() => undefined)
      await appendFile(runtime.requestsPath, `${JSON.stringify(record)}\n`, { mode: 0o600 })

      runtime.manifest.counts.calls += 1
      runtime.manifest.counts.bytes += body.length
      runtime.manifest.counts[chain === "auxiliary" ? "auxiliary" : chain] += 1
      runtime.manifest.counts.exchanges = runtime.exchangeNumber
      runtime.manifest.lastSeq = seq
      runtime.manifest.lastCallAt = record.at
      runtime.manifest.updatedAt = record.at
      if (exchange !== undefined) {
        exchange.lastSeq = seq
        await atomicJson(path.join(exchange.dir, "exchange.json"), {
          exchange: exchange.number,
          id: exchange.id,
          ...(exchange.promptID === undefined ? {} : { promptID: exchange.promptID }),
          text: exchange.text,
          startedAt: runtime.manifest.createdAt,
          firstSeq: exchange.firstSeq,
          lastSeq: exchange.lastSeq,
        }).catch(log)
      }
      if (kind === "primary" || runtime.manifest.counts.calls % 10 === 0) {
        await atomicJson(path.join(runtime.dir, "manifest.json"), runtime.manifest).catch(log)
      }
    })

    if (mode === "delta" && delta !== undefined && humanPath !== undefined && previous !== undefined) {
      const baseBody = previous.body
      void this.enqueue(runtime, async () => {
        const text = humanDiff({
          base: baseBody,
          next: body,
          baseLabel: `seq ${String(previous.seq).padStart(6, "0")}`,
          nextLabel: `seq ${String(seq).padStart(6, "0")}`,
          maxBytes: this.options.maxHumanDiffBytes,
        })
        await atomicWrite(humanPath, text)
      }).catch(log)
    }

    runtime.lastPrimary =
      kind === "primary"
        ? {
            seq,
            fingerprints: pending?.fingerprints ?? previous?.fingerprints ?? [],
            body,
            path: mode === "full" ? fullPath : machinePath,
          }
        : previous

  }

  private knownPrompt(sessionID: string): UserMessageInfo | undefined {
    const known = this.shared.lastPrompt.get(sessionID)
    return known === undefined ? undefined : { id: known.id, text: known.text, key: known.id }
  }

  private async ensureExchange(
    runtime: Runtime,
    prompt: UserMessageInfo | undefined,
    messages: readonly unknown[] | undefined,
    seq: number,
  ): Promise<Exchange> {
    const key = prompt?.key
    const current = runtime.exchange
    if (current !== undefined) {
      if (key === undefined || current.promptID === key) return current
      const present = messages?.some((message) => isRecord(message) && message.id === prompt?.id) ?? false
      if (!present) return current
    }
    const number = runtime.exchangeNumber + 1
    const text = prompt?.text ?? ""
    const id = exchangeFolder(number, text)
    const dir = path.join(runtime.dir, "exchanges", id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const exchange: Exchange = {
      number,
      id,
      ...(key === undefined ? {} : { promptID: key }),
      text,
      firstSeq: seq,
      lastSeq: seq,
      dir,
    }
    runtime.exchangeNumber = number
    runtime.exchange = exchange
    await atomicJson(path.join(dir, "exchange.json"), {
      exchange: number,
      id,
      ...(key === undefined ? {} : { promptID: key }),
      text,
      startedAt: runtime.manifest.createdAt,
      firstSeq: seq,
      lastSeq: seq,
    }).catch(log)
    return exchange
  }

  private relative(runtime: Runtime, file: string): string {
    return path.relative(runtime.dir, file).split(path.sep).join("/")
  }

  private enqueue(runtime: Runtime, task: () => Promise<void>): Promise<void> {
    const run = runtime.queue.then(task)
    runtime.queue = run.catch((error) => log(error))
    return run
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
