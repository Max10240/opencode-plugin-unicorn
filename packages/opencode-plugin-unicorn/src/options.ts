export interface UnicornOptions {
  readonly recommendedOpencodeConfig?: Readonly<Record<string, unknown>>
  readonly god?: Readonly<Record<string, unknown>>
  readonly brainBody?: Readonly<Record<string, unknown>>
  readonly sendMessageAcrossSessions?: Readonly<Record<string, unknown>>
  readonly imageGen?: Readonly<Record<string, unknown>>
  readonly notepad?: Readonly<Record<string, unknown>>
  readonly showImg?: Readonly<Record<string, unknown>>
  readonly promptSearch?: Readonly<Record<string, unknown>>
  readonly sensitiveEncrypt?: Readonly<Record<string, unknown>>
  readonly sensitiveProtection?: Readonly<Record<string, unknown>>
  readonly sessionSearch?: Readonly<Record<string, unknown>>
  readonly nonBlocking?: Readonly<Record<string, unknown>>
  readonly opencodeUsage?: Readonly<Record<string, unknown>>
  readonly infiniteLoop?: Readonly<Record<string, unknown>>
  readonly delayedQueue?: Readonly<Record<string, unknown>>
  readonly retry?: Readonly<Record<string, unknown>>
  readonly recall?: Readonly<Record<string, unknown>>
  readonly memories?: Readonly<Record<string, unknown>>
  readonly collapseTranscript?: Readonly<Record<string, unknown>>
  readonly sessionRecord?: Readonly<Record<string, unknown>>
  readonly cmuxNotify?: Readonly<Record<string, unknown>>
  readonly ttft?: Readonly<Record<string, unknown>>
  readonly features?: {
    readonly recommendedOpencodeConfig?: boolean
    readonly god?: boolean
    readonly brainBody?: boolean
    readonly sendMessageAcrossSessions?: boolean
    readonly imageGen?: boolean
    readonly notepad?: boolean
    readonly showImg?: boolean
    readonly promptSearch?: boolean
    readonly sensitiveEncrypt?: boolean
    readonly sensitiveProtection?: boolean
    readonly sessionSearch?: boolean
    readonly nonBlocking?: boolean
    readonly sessionCost?: boolean
    readonly infiniteLoop?: boolean
    readonly delayedQueue?: boolean
    readonly retry?: boolean
    readonly recall?: boolean
    readonly memories?: boolean
    readonly collapseTranscript?: boolean
    readonly sessionRecord?: boolean
    readonly cmuxNotify?: boolean
    readonly ttft?: boolean
  }
}

export type ChildPlugin = Exclude<keyof UnicornOptions, "features">

export function childContext<T extends { readonly options: Readonly<Record<string, unknown>> }>(context: T, plugin: ChildPlugin): Omit<T, "options"> & { readonly options: Readonly<Record<string, unknown>> } {
  const options = context.options[plugin]
  // Keep host getters live without mutating the context shared by sibling plugins.
  return Object.create(context, { options: { value: isRecord(options) ? options : {}, enumerable: true } })
}

export function recommendedConfigFeatureOption(options: Readonly<Record<string, unknown>>): boolean | undefined {
  const features = options.features
  return isRecord(features) && typeof features.recommendedOpencodeConfig === "boolean" ? features.recommendedOpencodeConfig : undefined
}

// Opt-in: enable with features.god: true or by providing a god options object.
// features.god: false always wins.
export function godFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  if (isRecord(features) && features.god === false) return false
  if (isRecord(features) && features.god === true) return true
  return isRecord(options.god)
}

export function brainBodyFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.brainBody !== false
}

export function sendMessageAcrossSessionsFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.sendMessageAcrossSessions !== false
}

export function imageGenFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.imageGen !== false
}

export function notepadFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.notepad !== false
}

export function promptSearchFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.promptSearch !== false
}

// Enabled by default; set features.sensitiveEncrypt to false to disable it.
export function sensitiveEncryptFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.sensitiveEncrypt !== false
}

// Enabled by default; set features.sensitiveProtection to false to disable it.
export function sensitiveProtectionFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.sensitiveProtection !== false
}

export function sessionSearchFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.sessionSearch !== false
}

export function nonBlockingFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.nonBlocking !== false
}

export function showImgFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.showImg !== false
}

// Session-cost footer lives inside the Go usage package but is independent of
// the account dialog: on by default, features.sessionCost: false always wins,
// and the nested opencodeUsage.sessionCost: false disables only this feature.
export function sessionCostFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  if (isRecord(features) && features.sessionCost === false) return false
  if (isRecord(features) && features.sessionCost === true) return true
  const nested = options.opencodeUsage
  return !(isRecord(nested) && nested.sessionCost === false)
}

/** Child context for the OpenCode Usage package carrying the session-cost gate. */
export function opencodeUsageChildContext<T extends { readonly options: Readonly<Record<string, unknown>> }>(context: T) {
  const nested = isRecord(context.options.opencodeUsage) ? context.options.opencodeUsage : {}
  const features = {
    ...(isRecord(nested.features) ? nested.features : {}),
    sessionCost: sessionCostFeatureEnabled(context.options),
  }
  return Object.create(context, { options: { value: { ...nested, features }, enumerable: true } }) as Omit<T, "options"> & {
    readonly options: Readonly<Record<string, unknown>>
  }
}

export function infiniteLoopFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.infiniteLoop !== false
}

export function delayedQueueFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.delayedQueue !== false
}

export function retryFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.retry !== false
}

export function recallFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.recall !== false
}

export function memoriesFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.memories !== false
}

export function collapseTranscriptFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.collapseTranscript !== false
}

// Enabled by default; set features.sessionRecord to false to disable it.
export function sessionRecordFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.sessionRecord !== false
}

export function cmuxNotifyFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.cmuxNotify !== false
}

export function ttftFeatureEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const features = options.features
  return !isRecord(features) || features.ttft !== false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
