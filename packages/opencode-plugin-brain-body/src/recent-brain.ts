import { BRAIN_AGENT_ID, modelVariantIDs, type ModelRef } from "./protocol.js"

/** Plugin storage key holding the most recently submitted Brain model and variant. */
export const RECENT_BRAIN_MODEL_KEY = "brain-body/recent-brain-model"

/** Locations share plugin storage through KV; a light poll keeps their Brain defaults in sync. */
export const RECENT_BRAIN_POLL_INTERVAL_MS = 1000

/** Stored selection includes a timestamp so a later observation can win across concurrent locations. */
export interface StoredRecentBrainModel extends ModelRef {
  readonly updatedAt?: number
}

interface CatalogModel {
  readonly id?: string
  readonly type?: string
  readonly enabled?: boolean
  readonly variants?: readonly unknown[]
}

export interface BrainModelCatalog {
  readonly get?: (providerID: string, modelID: string) => CatalogModel | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Parse our persisted ModelRef shape. Invalid/partial values are ignored safely. */
export function parseStoredRecentBrainModel(value: unknown): StoredRecentBrainModel | undefined {
  if (!isRecord(value)) return undefined
  const providerID = nonEmpty(value.providerID)
  const modelID = nonEmpty(value.modelID)
  if (!providerID || !modelID) return undefined
  const variant = value.variant === undefined ? undefined : nonEmpty(value.variant)
  if (value.variant !== undefined && variant === undefined) return undefined
  return {
    providerID,
    modelID,
    ...(variant === undefined ? {} : { variant }),
    ...(typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
  }
}

/** Convert an event/session Model.Ref ({ providerID, id, variant? }) into the stored shape. */
export function modelRefFromSession(value: unknown): ModelRef | undefined {
  if (!isRecord(value)) return undefined
  const providerID = nonEmpty(value.providerID)
  const modelID = nonEmpty(value.id) ?? nonEmpty(value.modelID)
  if (!providerID || !modelID) return undefined
  const variant = value.variant === undefined ? undefined : nonEmpty(value.variant)
  if (value.variant !== undefined && variant === undefined) return undefined
  return { providerID, modelID, ...(variant === undefined ? {} : { variant }) }
}

/** Whether two selections are the same provider, model, and variant (timestamps ignored). */
export function sameRecentBrainModel(left: ModelRef | undefined, right: ModelRef | undefined): boolean {
  return (
    left?.providerID === right?.providerID &&
    left?.modelID === right?.modelID &&
    (left?.variant ?? undefined) === (right?.variant ?? undefined)
  )
}

/**
 * Validate a remembered selection against the live model catalog.
 * Missing, disabled, non-chat models and unknown variants fall back safely to no default.
 */
export function resolveRecentBrainModel(value: unknown, catalog: BrainModelCatalog | undefined): ModelRef | undefined {
  const stored = parseStoredRecentBrainModel(value)
  if (!stored) return undefined
  const model = catalog?.get?.(stored.providerID, stored.modelID)
  if (!model) return undefined
  if (model.enabled === false) return undefined
  const type = model.type
  if (type !== undefined && type !== "chat") return undefined
  if (stored.variant !== undefined && !modelVariantIDs(model).includes(stored.variant)) return undefined
  return {
    providerID: stored.providerID,
    modelID: stored.modelID,
    ...(stored.variant === undefined ? {} : { variant: stored.variant }),
  }
}

/** Convert our stored selection to the shape of Agent.Info.model (Model.Ref). */
export function brainAgentModel(ref: ModelRef): { providerID: string; id: string; variant?: string } {
  return {
    providerID: ref.providerID,
    id: ref.modelID,
    ...(ref.variant === undefined ? {} : { variant: ref.variant }),
  }
}

/** The Brain agent id is exported here for callers that only need the recent-model helper. */
export const RECENT_BRAIN_AGENT_ID = BRAIN_AGENT_ID

/** Decide whether a session event represents a submitted Brain selection. */
export function isBrainAgent(agent: unknown): boolean {
  return String(agent) === BRAIN_AGENT_ID
}
