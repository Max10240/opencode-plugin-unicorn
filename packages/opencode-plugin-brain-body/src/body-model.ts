import { buildModelOptions, modelKey, type RawModel, type RawProvider } from "@max10240/opencode-plugin-send-message-across-sessions/composer-model"
import { BODY_VARIANT_DEFAULT_VALUE, type ModelRef } from "./protocol.js"

export interface BodyModelState {
  readonly choice: ModelRef | null
  readonly lastChoice?: ModelRef | null
  readonly bodyModel: ModelRef | null
  readonly defaultModel: ModelRef | null
  readonly staleRecoveredAt?: number | null
}

export function effectiveBodyModel(state: BodyModelState | undefined): ModelRef | null {
  if (!state) return null
  return state.bodyModel ?? state.choice ?? state.lastChoice ?? state.defaultModel
}

export function modelDisplayName(models: readonly RawModel[], ref: ModelRef | null): string | undefined {
  if (!ref) return undefined
  const found = models.find((model) => model.providerID === ref.providerID && model.id === ref.modelID)
  return found ? found.name || found.id : ref.modelID
}

export interface BodyModelOption {
  readonly title: string
  readonly value: string
  readonly description: string
  readonly category: string
}

export function bodyVariantOptions(variantIDs: readonly string[]): BodyModelOption[] {
  return [
    { title: "Default", value: BODY_VARIANT_DEFAULT_VALUE, description: "Provider default", category: "" },
    ...variantIDs.map((id) => ({ title: id, value: id, description: "", category: "" })),
  ]
}

export function bodyModelOptions(
  models: readonly RawModel[],
  providers: readonly RawProvider[],
  defaultRef: ModelRef | null,
): BodyModelOption[] {
  return buildModelOptions(models, providers).map((choice) => ({
    title: choice.name,
    value: modelKey(choice.providerID, choice.modelID),
    description:
      defaultRef && choice.providerID === defaultRef.providerID && choice.modelID === defaultRef.modelID
        ? choice.providerName + " (default)"
        : choice.providerName,
    category: choice.providerName,
  }))
}
