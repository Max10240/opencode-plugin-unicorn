import type { Context } from "@opencode/plugin/promise/plugin"
import { realpathSync } from "node:fs"
import { ASK_BODY_NO_DEFAULT_MODEL, BODY_SESSION_METADATA, BODY_SESSION_PERMISSIONS, BRAIN_AGENT_ID, bodyTitleForBrain, formatBodyReport, formatBrainTask, isAutoBodyTitleForBrain, modelVariantIDs, upgradeLegacyBodyPermissions, type ModelRef } from "./protocol.js"
import { createShareKey, ensureSharedDirectory, removeSharedDirectory, sharedDirectoryPath } from "./shared-directory.js"

export interface BrainBodyBinding {
  readonly brainSessionID: string
  readonly bodySessionID: string
  readonly directory: string
  readonly workspaceID?: string
  readonly shareKey: string
  readonly sharedDirectory: string
}

const STORAGE_PREFIX = "brain-body/binding/"
const BRAIN_KEY_PREFIX = `${STORAGE_PREFIX}brain/`
const BODY_KEY_PREFIX = `${STORAGE_PREFIX}body/`
const MODEL_CHOICE_KEY_PREFIX = "brain-body/model-choice/"
const LAST_MODEL_CHOICE_KEY = "brain-body/model-choice-last"
const STALE_RECOVERY_KEY_PREFIX = "brain-body/stale-recovery/"

type StorageContext = Pick<Context, "storage" | "session" | "location">
type ServiceContext = Pick<Context, "storage" | "session" | "location" | "model"> & {
  readonly options?: Readonly<Record<string, unknown>>
}

const DEFAULT_BODY_AGENT = "build"

export function configuredBodyAgent(options: Readonly<Record<string, unknown>> | undefined): string {
  const configured = options?.defaultAgent
  return typeof configured === "string" && configured.trim() ? configured.trim() : DEFAULT_BODY_AGENT
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseBinding(value: unknown): BrainBodyBinding | undefined {
  if (!isRecord(value)) return undefined
  const { brainSessionID, bodySessionID, directory, workspaceID, shareKey, sharedDirectory } = value
  if (
    typeof brainSessionID !== "string" || !brainSessionID ||
    typeof bodySessionID !== "string" || !bodySessionID ||
    typeof directory !== "string" || !directory ||
    typeof shareKey !== "string" || !shareKey ||
    typeof sharedDirectory !== "string" || !sharedDirectory ||
    (workspaceID !== undefined && typeof workspaceID !== "string")
  ) return undefined
  return {
    brainSessionID,
    bodySessionID,
    directory,
    ...(typeof workspaceID === "string" && workspaceID ? { workspaceID } : {}),
    shareKey,
    sharedDirectory,
  }
}

export function parseModelChoice(value: unknown): ModelRef | undefined {
  if (!isRecord(value)) return undefined
  const { providerID, modelID, variant } = value
  if (typeof providerID !== "string" || !providerID || typeof modelID !== "string" || !modelID) return undefined
  return {
    providerID,
    modelID,
    ...(typeof variant === "string" && variant ? { variant } : {}),
  }
}

export class BrainBodyStore {
  private readonly byBrain = new Map<string, BrainBodyBinding>()
  private readonly byBody = new Map<string, BrainBodyBinding>()
  private readonly modelChoices = new Map<string, ModelRef>()
  private lastModelChoice: ModelRef | undefined
  private readonly staleRecoveries = new Map<string, number>()

  constructor(private readonly context: StorageContext) {}

  getByBrain(sessionID: string): BrainBodyBinding | undefined {
    return this.byBrain.get(sessionID)
  }

  getByBody(sessionID: string): BrainBodyBinding | undefined {
    return this.byBody.get(sessionID)
  }

  listBindings(): BrainBodyBinding[] {
    return [...this.byBrain.values()]
  }

  getModelChoice(sessionID: string): ModelRef | undefined {
    return this.modelChoices.get(sessionID)
  }

  async setModelChoice(sessionID: string, ref: ModelRef): Promise<void> {
    await this.context.storage.set(`${MODEL_CHOICE_KEY_PREFIX}${sessionID}`, ref as never)
    this.modelChoices.set(sessionID, ref)
  }

  async removeModelChoice(sessionID: string): Promise<void> {
    this.modelChoices.delete(sessionID)
    await this.context.storage.remove(`${MODEL_CHOICE_KEY_PREFIX}${sessionID}`).catch(() => undefined)
  }

  getLastModelChoice(): ModelRef | undefined {
    return this.lastModelChoice
  }

  async setLastModelChoice(ref: ModelRef): Promise<void> {
    await this.context.storage.set(LAST_MODEL_CHOICE_KEY, ref as never)
    this.lastModelChoice = ref
  }

  /** Other locations have separate service instances; refresh the shared last choice from storage. */
  async readLastModelChoice(): Promise<ModelRef | undefined> {
    try {
      const value = await this.context.storage.get(LAST_MODEL_CHOICE_KEY)
      if (value === undefined || value === null) {
        this.lastModelChoice = undefined
        return undefined
      }
      const choice = parseModelChoice(value)
      if (choice) {
        this.lastModelChoice = choice
        return choice
      }
    } catch {}
    return this.lastModelChoice
  }

  getStaleRecovery(sessionID: string): number | null {
    return this.staleRecoveries.get(sessionID) ?? null
  }

  async markStaleRecovery(sessionID: string): Promise<void> {
    const recoveredAt = Date.now()
    this.staleRecoveries.set(sessionID, recoveredAt)
    await this.context.storage.set(`${STALE_RECOVERY_KEY_PREFIX}${sessionID}`, { recoveredAt } as never)
  }

  async removeStaleRecovery(sessionID: string): Promise<void> {
    this.staleRecoveries.delete(sessionID)
    await this.context.storage.remove(`${STALE_RECOVERY_KEY_PREFIX}${sessionID}`).catch(() => undefined)
  }

  async hydrate(): Promise<void> {
    const scan = (this.context.storage as unknown as { scan?: (input: { prefix: string; limit: number; after?: string }) => Promise<{ entries?: Array<{ key: string; value: unknown }>; next?: string }> } | undefined)?.scan
    if (typeof scan !== "function") return
    for (const prefix of [STORAGE_PREFIX, MODEL_CHOICE_KEY_PREFIX, STALE_RECOVERY_KEY_PREFIX, LAST_MODEL_CHOICE_KEY]) {
      let after: string | undefined
      const seen = new Set<string>()
      for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
        const page = await scan.call(this.context.storage, {
          prefix,
          limit: 100,
          ...(after === undefined ? {} : { after }),
        })
        for (const entry of page?.entries ?? []) {
          if (entry.key.startsWith(MODEL_CHOICE_KEY_PREFIX)) {
            const choice = parseModelChoice(entry.value)
            const sessionID = entry.key.slice(MODEL_CHOICE_KEY_PREFIX.length)
            if (choice && sessionID) this.modelChoices.set(sessionID, choice)
            continue
          }
          if (entry.key === LAST_MODEL_CHOICE_KEY) {
            const choice = parseModelChoice(entry.value)
            if (choice) this.lastModelChoice = choice
            continue
          }
          if (entry.key.startsWith(STALE_RECOVERY_KEY_PREFIX)) {
            const sessionID = entry.key.slice(STALE_RECOVERY_KEY_PREFIX.length)
            const recoveredAt = (entry.value as { recoveredAt?: unknown } | null)?.recoveredAt
            if (sessionID && typeof recoveredAt === "number") this.staleRecoveries.set(sessionID, recoveredAt)
            continue
          }
          if (!entry.key.startsWith(BRAIN_KEY_PREFIX) && !entry.key.startsWith(BODY_KEY_PREFIX)) continue
          const binding = parseBinding(entry.value)
          if (!binding) continue
          if (entry.key === `${BRAIN_KEY_PREFIX}${binding.brainSessionID}`) this.byBrain.set(binding.brainSessionID, binding)
          if (entry.key === `${BODY_KEY_PREFIX}${binding.bodySessionID}`) this.byBody.set(binding.bodySessionID, binding)
        }
        const next = typeof page?.next === "string" && page.next ? page.next : undefined
        if (!next || next === after || seen.has(next) || (page?.entries ?? []).length === 0) break
        seen.add(next)
        after = next
      }
    }
  }

  async save(binding: BrainBodyBinding): Promise<void> {
    const brainKey = `${BRAIN_KEY_PREFIX}${binding.brainSessionID}`
    const bodyKey = `${BODY_KEY_PREFIX}${binding.bodySessionID}`
    await this.context.storage.set(brainKey, binding as never)
    try {
      await this.context.storage.set(bodyKey, binding as never)
    } catch (error) {
      await this.context.storage.remove(brainKey).catch(() => undefined)
      throw error
    }
    this.byBrain.set(binding.brainSessionID, binding)
    this.byBody.set(binding.bodySessionID, binding)
  }

  async removeByBrain(sessionID: string): Promise<BrainBodyBinding | undefined> {
    const binding = this.byBrain.get(sessionID)
    if (!binding) return undefined
    this.byBrain.delete(sessionID)
    this.byBody.delete(binding.bodySessionID)
    await this.context.storage.remove(`${BRAIN_KEY_PREFIX}${binding.brainSessionID}`).catch(() => undefined)
    await this.context.storage.remove(`${BODY_KEY_PREFIX}${binding.bodySessionID}`).catch(() => undefined)
    return binding
  }

  async removeByBody(sessionID: string): Promise<BrainBodyBinding | undefined> {
    const binding = this.byBody.get(sessionID)
    if (!binding) return undefined
    this.byBody.delete(sessionID)
    this.byBrain.delete(binding.brainSessionID)
    await this.context.storage.remove(`${BODY_KEY_PREFIX}${binding.bodySessionID}`).catch(() => undefined)
    await this.context.storage.remove(`${BRAIN_KEY_PREFIX}${binding.brainSessionID}`).catch(() => undefined)
    return binding
  }
}

export interface BrainBodyModelState {
  readonly choice: ModelRef | null
  readonly lastChoice: ModelRef | null
  readonly bodyModel: ModelRef | null
  readonly defaultModel: ModelRef | null
  readonly staleRecoveredAt: number | null
}

export interface BrainBodySessionView {
  readonly role: "brain" | "body" | "none"
  readonly brainSessionID: string | null
  readonly bodySessionID: string | null
  readonly hasBody: boolean
  readonly modelState: BrainBodyModelState | null
}

export class BrainBodyService {
  private readonly pending = new Map<string, Promise<BrainBodyBinding>>()
  private readonly titleSyncs = new Map<string, Promise<void>>()

  constructor(
    private readonly context: ServiceContext,
    readonly store: BrainBodyStore,
    private readonly configuredDefaultModel?: () => ModelRef | undefined,
  ) {}

  async ensureBody(brainSessionID: string): Promise<BrainBodyBinding> {
    const existing = this.store.getByBrain(brainSessionID)
    if (existing) {
      if (await this.bodyExists(existing.bodySessionID)) return existing
      // The Body was deleted while the server was stopped, so its deletion event never arrived.
      // Drop the stale binding and shared directory, then recreate below.
      const stale = await this.store.removeByBrain(brainSessionID)
      if (stale) {
        await removeSharedDirectory(stale.sharedDirectory)
        await this.store.markStaleRecovery(brainSessionID).catch(() => undefined)
      }
    }
    const inFlight = this.pending.get(brainSessionID)
    if (inFlight) return inFlight
    const creation = this.createBinding(brainSessionID).finally(() => {
      if (this.pending.get(brainSessionID) === creation) this.pending.delete(brainSessionID)
    })
    this.pending.set(brainSessionID, creation)
    return creation
  }

  private async bodyExists(bodySessionID: string): Promise<boolean> {
    try {
      await this.context.session.get({ sessionID: bodySessionID as never })
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Only a definite not-found invalidates the binding; transient failures keep it.
      return !/notfound|not found/i.test(message)
    }
  }

  /**
   * Deterministic creation model: the user's saved choice for this Brain, otherwise the
   * configured global default. Throws ASK_BODY_NO_DEFAULT_MODEL when neither exists;
   * callers surface that only when a task actually needs a new Body.
   */
  private async creationModel(brainSessionID: string): Promise<{ providerID: string; id: string; variant?: string }> {
    const choice = this.store.getModelChoice(brainSessionID) ?? await this.store.readLastModelChoice()
    if (choice) {
      return {
        providerID: choice.providerID,
        id: choice.modelID,
        ...(choice.variant ? { variant: choice.variant } : {}),
      }
    }
    const configured = this.configuredDefaultModel?.()
    if (configured) {
      return {
        providerID: configured.providerID,
        id: configured.modelID,
        ...(configured.variant ? { variant: configured.variant } : {}),
      }
    }
    throw new Error(ASK_BODY_NO_DEFAULT_MODEL)
  }

  private ownsBinding(binding: BrainBodyBinding): boolean {
    const current = this.context.location.directory
    if (!current || binding.directory === current) return true
    try {
      return realpathSync(binding.directory) === realpathSync(current)
    } catch {
      return false
    }
  }

  private queueBodyTitleSync(brainSessionID: string, apply: () => Promise<void>): Promise<void> {
    const previous = this.titleSyncs.get(brainSessionID) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(apply)
    this.titleSyncs.set(brainSessionID, run)
    return run.finally(() => {
      if (this.titleSyncs.get(brainSessionID) === run) this.titleSyncs.delete(brainSessionID)
    })
  }

  /** An actual Brain rename owns the Body title, including overriding a custom Body title. */
  async syncBodyTitle(brainSessionID: string, brainTitle?: unknown): Promise<void> {
    return this.queueBodyTitleSync(brainSessionID, async () => {
      const binding = this.store.getByBrain(brainSessionID)
      if (!binding || binding.bodySessionID === brainSessionID || !this.ownsBinding(binding)) return
      const nextTitle = bodyTitleForBrain(brainSessionID, brainTitle)
      const body = await this.context.session.get({ sessionID: binding.bodySessionID as never }) as { title?: unknown } | undefined
      if (body?.title === nextTitle) return
      await (this.context.session as any).update?.({ sessionID: binding.bodySessionID, title: nextTitle })
    })
  }

  /** Migrate only legacy/auto Brain-ID titles at startup; custom Body titles are untouched. */
  async migrateLegacyBodyTitle(brainSessionID: string): Promise<void> {
    return this.queueBodyTitleSync(brainSessionID, async () => {
      const binding = this.store.getByBrain(brainSessionID)
      if (!binding || binding.bodySessionID === brainSessionID || !this.ownsBinding(binding)) return
      const body = await this.context.session.get({ sessionID: binding.bodySessionID as never }) as { title?: unknown } | undefined
      if (!isAutoBodyTitleForBrain(body?.title, brainSessionID)) return
      const brain = await this.context.session.get({ sessionID: brainSessionID as never }) as { title?: unknown } | undefined
      const nextTitle = bodyTitleForBrain(brainSessionID, brain?.title)
      if (body?.title === nextTitle) return
      await (this.context.session as any).update?.({ sessionID: binding.bodySessionID, title: nextTitle })
    })
  }

  /** Remove the legacy send-message deny only when the Body still has the exact plugin policy. */
  async migrateLegacyBodyPermissions(bodySessionID: string): Promise<void> {
    const binding = this.store.getByBody(bodySessionID)
    if (!binding || binding.bodySessionID !== bodySessionID || !this.ownsBinding(binding)) return
    const body = await this.context.session.get({ sessionID: bodySessionID as never }) as { permissions?: unknown } | undefined
    const permissions = upgradeLegacyBodyPermissions(body?.permissions)
    if (!permissions) return
    await (this.context.session as any).update?.({ sessionID: bodySessionID, permissions })
  }

  /** Refresh a Body title only while it still equals the auto title assigned at creation. */
  async refreshCreatedBodyTitle(brainSessionID: string, createdTitle: string): Promise<void> {
    return this.queueBodyTitleSync(brainSessionID, async () => {
      const binding = this.store.getByBrain(brainSessionID)
      if (!binding || binding.bodySessionID === brainSessionID || !this.ownsBinding(binding)) return
      const body = await this.context.session.get({ sessionID: binding.bodySessionID as never }) as { title?: unknown } | undefined
      if (body?.title !== createdTitle) return
      const brain = await this.context.session.get({ sessionID: brainSessionID as never }) as { title?: unknown } | undefined
      const nextTitle = bodyTitleForBrain(brainSessionID, brain?.title)
      if (body?.title === nextTitle) return
      await (this.context.session as any).update?.({ sessionID: binding.bodySessionID, title: nextTitle })
    })
  }

  async setBodyModel(brainSessionID: string, ref: ModelRef): Promise<void> {
    if (ref.variant) {
      const list = (this.context.model as any)?.list
      if (typeof list === "function") {
        const listed = await list.call(this.context.model, { location: { directory: this.context.location.directory } }).catch(() => undefined)
        const models: any[] = Array.isArray(listed?.data) ? listed.data : Array.isArray(listed) ? listed : []
        const model = models.find((entry) => entry?.providerID === ref.providerID && (entry?.id ?? entry?.modelID) === ref.modelID)
        if (model && !modelVariantIDs(model).includes(ref.variant)) {
          throw new Error("Unknown variant " + ref.variant + " for " + ref.providerID + "/" + ref.modelID)
        }
      }
    }
    await this.store.setModelChoice(brainSessionID, ref)
    await this.store.setLastModelChoice(ref)
    const binding = this.store.getByBrain(brainSessionID)
    if (!binding) return
    await (this.context.session as any).switchModel?.({
      sessionID: binding.bodySessionID,
      model: { providerID: ref.providerID, id: ref.modelID, ...(ref.variant ? { variant: ref.variant } : {}) },
    })
  }

  private matchesBindingLocation(info: unknown, binding: BrainBodyBinding): boolean {
    const location = (info as { location?: { directory?: unknown; workspaceID?: unknown } } | undefined)?.location
    if (!location || typeof location.directory !== "string" || !location.directory) return false
    const sameDirectory = location.directory === binding.directory || (() => {
      try {
        return realpathSync(location.directory) === realpathSync(binding.directory)
      } catch {
        return false
      }
    })()
    if (!sameDirectory) return false
    if (binding.workspaceID && typeof location.workspaceID === "string" && binding.workspaceID !== location.workspaceID) return false
    return true
  }

  async sessionView(sessionID: string): Promise<BrainBodySessionView> {
    const none: BrainBodySessionView = { role: "none", brainSessionID: null, bodySessionID: null, hasBody: false, modelState: null }
    const bodyBinding = this.store.getByBody(sessionID)
    const brainBinding = bodyBinding ? undefined : this.store.getByBrain(sessionID)
    let current: { agent?: unknown; location?: { directory?: string; workspaceID?: string } } | undefined
    try {
      current = await this.context.session.get({ sessionID: sessionID as never }) as { agent?: unknown; location?: { directory?: string; workspaceID?: string } }
    } catch {
      return none
    }
    if (!current) return none

    if (bodyBinding) {
      if (bodyBinding.bodySessionID !== sessionID || !this.matchesBindingLocation(current, bodyBinding)) return none
      let brain: unknown
      try {
        brain = await this.context.session.get({ sessionID: bodyBinding.brainSessionID as never })
      } catch {
        return none
      }
      if (!brain || !this.matchesBindingLocation(brain, bodyBinding)) return none
      return {
        role: "body",
        brainSessionID: bodyBinding.brainSessionID,
        bodySessionID: sessionID,
        hasBody: true,
        modelState: null,
      }
    }

    const role: BrainBodySessionView["role"] = brainBinding || String(current.agent ?? "") === BRAIN_AGENT_ID ? "brain" : "none"
    if (role === "none") return none
    const brainSessionID = brainBinding?.brainSessionID ?? sessionID
    const validBinding = brainBinding && brainBinding.brainSessionID === sessionID && this.matchesBindingLocation(current, brainBinding) ? brainBinding : undefined
    let bodySessionID: string | null = null
    let hasBody = false
    if (validBinding?.bodySessionID) {
      try {
        const body = await this.context.session.get({ sessionID: validBinding.bodySessionID as never })
        if (body && this.matchesBindingLocation(body, validBinding)) {
          bodySessionID = validBinding.bodySessionID
          hasBody = true
        }
      } catch {}
    }
    const modelState = await this.buildModelState(brainSessionID, validBinding)
    return { role: "brain", brainSessionID, bodySessionID, hasBody, modelState }
  }

  async modelState(brainSessionID: string): Promise<BrainBodyModelState> {
    return this.buildModelState(brainSessionID, this.store.getByBrain(brainSessionID))
  }

  private async buildModelState(brainSessionID: string, binding: BrainBodyBinding | undefined): Promise<BrainBodyModelState> {
    const choice = this.store.getModelChoice(brainSessionID) ?? null
    const lastChoice = (await this.store.readLastModelChoice().catch(() => undefined)) ?? null
    const configured = this.configuredDefaultModel?.() ?? null
    let bodyModel: ModelRef | null = null
    if (binding) {
      try {
        const info: any = await this.context.session.get({ sessionID: binding.bodySessionID as never })
        if (info && this.matchesBindingLocation(info, binding)) {
          const model = info?.model
          if (model && typeof model.providerID === "string" && typeof (model.id ?? model.modelID) === "string") {
            bodyModel = {
              providerID: model.providerID,
              modelID: model.id ?? model.modelID,
              ...(typeof model.variant === "string" && model.variant && model.variant !== "default" ? { variant: model.variant } : {}),
            }
          }
        }
      } catch {
        bodyModel = null
      }
    }
    return { choice, lastChoice, bodyModel, defaultModel: configured, staleRecoveredAt: this.store.getStaleRecovery(brainSessionID) }
  }

  private async createBinding(brainSessionID: string): Promise<BrainBodyBinding> {
    const brain = await this.context.session.get({ sessionID: brainSessionID as never })
    const brainLocation = (brain as { location?: { directory?: string; workspaceID?: string } }).location
    const directory = typeof brainLocation?.directory === "string" && brainLocation.directory
      ? brainLocation.directory
      : this.context.location.directory
    const workspaceID = typeof brainLocation?.workspaceID === "string" && brainLocation.workspaceID
      ? brainLocation.workspaceID
      : undefined

    const model = await this.creationModel(brainSessionID)
    const shareKey = createShareKey()
    const sharedDirectory = sharedDirectoryPath(directory, shareKey)
    await ensureSharedDirectory(directory, shareKey)

    const createdTitle = bodyTitleForBrain(brainSessionID, (brain as { title?: unknown } | undefined)?.title)
    let bodySessionID: string
    try {
      const created = await (this.context.session as any).create({
        title: createdTitle,
        agent: configuredBodyAgent(this.context.options),
        location: { directory, ...(workspaceID === undefined ? {} : { workspaceID }) },
        permissions: BODY_SESSION_PERMISSIONS,
        metadata: BODY_SESSION_METADATA,
        model,
      })
      bodySessionID = String(created?.id ?? "")
      if (!bodySessionID) throw new Error("The server returned no Body session")
    } catch (error) {
      await removeSharedDirectory(sharedDirectory)
      throw error
    }

    const binding: BrainBodyBinding = {
      brainSessionID,
      bodySessionID,
      directory,
      ...(workspaceID === undefined ? {} : { workspaceID }),
      shareKey,
      sharedDirectory,
    }
    try {
      await this.store.save(binding)
    } catch (error) {
      await (this.context.session as any).remove?.({ sessionID: bodySessionID as never })?.catch?.(() => undefined)
      await removeSharedDirectory(sharedDirectory)
      throw error
    }
    // A title can be generated while this binding is being created, before the event is observable here.
    await this.refreshCreatedBodyTitle(brainSessionID, createdTitle).catch(() => undefined)
    return binding
  }

  async cleanupDeletedSession(sessionID: string): Promise<void> {
    await this.store.removeModelChoice(sessionID)
    await this.store.removeStaleRecovery(sessionID)
    const asBrain = await this.store.removeByBrain(sessionID)
    if (asBrain) {
      await removeSharedDirectory(asBrain.sharedDirectory)
      return
    }
    const asBody = await this.store.removeByBody(sessionID)
    if (asBody) await removeSharedDirectory(asBody.sharedDirectory)
  }
}

export function brainTaskText(binding: BrainBodyBinding, message: string): string {
  return formatBrainTask(message, binding.sharedDirectory)
}

export function bodyReportText(message: string): string {
  return formatBodyReport(message)
}
