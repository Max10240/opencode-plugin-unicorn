import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { Show, createEffect, createMemo, createSignal, on } from "solid-js"
import { modelKey, type RawModel, type RawProvider } from "@max10240/opencode-plugin-send-message-across-sessions/composer-model"
import { BRAIN_AGENT_ID, BODY_MODEL_DIALOG_PLACEHOLDER, BODY_MODEL_DIALOG_TITLE, BODY_MODEL_SET_FAILED, BODY_RECREATED_TOAST, BODY_VARIANT_DEFAULT_VALUE, BODY_VARIANT_DIALOG_PLACEHOLDER, bodyFooterText, bodyModelSetMessage, bodyVariantDialogTitle, modelVariantIDs, type ModelRef } from "./protocol.js"
import { bodyModelOptions, bodyVariantOptions, effectiveBodyModel, modelDisplayName, type BodyModelState } from "./body-model.js"
import { BrainBodyRpc } from "./rpc.js"

export default Plugin.define({
  id: "max10240.brain-body.tui",
  setup(context) {
    return setupBrainBodyTui(context)
  },
})

/**
 * Shows the bound Body model in the prompt footer status area of Brain sessions only.
 * Clicking it opens the model picker; the selection is persisted per Brain session by the
 * server plugin and applied to the existing Body session when one exists.
 */
export function setupBrainBodyTui(context: Context) {
  if (typeof context.ui?.slot !== "function") return () => {}
  try {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <BodyFooter context={context} sessionID={input.sessionID} />,
    })
  } catch {
    return () => {}
  }
}

function BodyFooter(props: { context: Context; sessionID?: string }) {
  const context = props.context
  const [state, setState] = createSignal<BodyModelState | undefined>(undefined)
  const [fetchedFor, setFetchedFor] = createSignal<string | undefined>(undefined)
  const [lastToastedRecovery, setLastToastedRecovery] = createSignal<number | undefined>(undefined)
  const sessionID = createMemo(() => {
    if (props.sessionID) return props.sessionID
    const route = context.ui.router?.current?.()
    return route?.type === "session" ? route.sessionID : undefined
  })
  const session = createMemo(() => {
    const id = sessionID()
    if (!id) return undefined
    try {
      return context.data?.session?.get?.(id) as { agent?: string; location?: { directory?: string } } | undefined
    } catch {
      return undefined
    }
  })
  const isBrain = createMemo(() => String(session()?.agent ?? "") === BRAIN_AGENT_ID)
  const directory = createMemo(() => session()?.location?.directory ?? context.location?.directory ?? "")
  const models = createMemo(() => {
    try {
      return (context.data?.location?.model?.list?.({ directory: directory() } as any) ?? []) as unknown as RawModel[]
    } catch {
      return [] as RawModel[]
    }
  })
  const label = createMemo(() => {
    if (!isBrain()) return undefined
    const effective = effectiveBodyModel(state())
    return bodyFooterText(modelDisplayName(models(), effective), effective?.variant)
  })

  const toastIfRecovered = (id: string, result: BodyModelState) => {
    const recoveredAt = (result as { staleRecoveredAt?: number | null }).staleRecoveredAt
    if (typeof recoveredAt === "number" && recoveredAt !== 0 && recoveredAt !== lastToastedRecovery()) {
      setLastToastedRecovery(recoveredAt)
      context.ui.toast.show({ message: BODY_RECREATED_TOAST, variant: "warning", sessionID: id })
    }
  }

  const refresh = async (id: string) => {
    try {
      const result: BodyModelState = await rpcClient(context).getBodyModelState(
        { sessionID: id },
        { location: context.location },
      )
      if (fetchedFor() !== id) return
      setState(result)
      toastIfRecovered(id, result)
    } catch {
      // Best effort: the footer reopens the picker (and refreshes) on click.
    }
  }

  createEffect(
    on([sessionID, isBrain], ([id, brain]: [string | undefined, boolean]) => {
      if (!id || !brain || fetchedFor() === id) return
      setFetchedFor(id)
      void refresh(id)
    }),
  )

  const messageCount = createMemo(() => {
    const id = sessionID()
    if (!id) return 0
    try {
      return context.data?.session?.message?.list?.(id)?.length ?? 0
    } catch {
      return 0
    }
  })
  createEffect(
    on(messageCount, (count) => {
      const id = sessionID()
      if (!id || !isBrain() || !count || fetchedFor() !== id) return
      void refresh(id)
    }, { defer: true }),
  )

  const openPicker = async () => {
    const id = sessionID()
    if (!id || !isBrain()) return
    const dir = directory()
    try {
      await (context.data?.location as any)?.sync?.({ directory: dir })
    } catch {}
    const freshState = await rpcClient(context)
      .getBodyModelState({ sessionID: id }, { location: context.location })
      .catch(() => state())
    if (freshState) {
      setState(freshState)
      toastIfRecovered(id, freshState)
    }
    let providers: RawProvider[] = []
    try {
      providers = (context.data?.location?.provider?.list?.({ directory: dir } as any) ?? []) as unknown as RawProvider[]
    } catch {}
    const options = bodyModelOptions(models(), providers, freshState?.defaultModel ?? null)
    if (options.length === 0) {
      context.ui.toast.show({ message: BODY_MODEL_SET_FAILED, variant: "warning", sessionID: id })
      return
    }
    const effective = effectiveBodyModel(freshState ?? state())
    const selected = await context.ui.dialog.select({
      title: BODY_MODEL_DIALOG_TITLE,
      placeholder: BODY_MODEL_DIALOG_PLACEHOLDER,
      options,
      current: effective ? modelKey(effective.providerID, effective.modelID) : undefined,
    })
    if (!selected) return
    const ref = parseModelKey(selected)
    if (!ref) return
    const rawModel = models().find((model) => model.providerID === ref.providerID && model.id === ref.modelID)
    const variantIDs = modelVariantIDs(rawModel)
    let variant: string | undefined
    if (variantIDs.length > 0) {
      const currentVariant =
        effective && effective.providerID === ref.providerID && effective.modelID === ref.modelID
          ? (effective.variant ?? BODY_VARIANT_DEFAULT_VALUE)
          : BODY_VARIANT_DEFAULT_VALUE
      const selectedVariant = await context.ui.dialog.select({
        title: bodyVariantDialogTitle(modelDisplayName(models(), ref) ?? ref.modelID),
        placeholder: BODY_VARIANT_DIALOG_PLACEHOLDER,
        options: bodyVariantOptions(variantIDs),
        current: currentVariant,
      })
      if (selectedVariant === undefined) return
      variant = selectedVariant === BODY_VARIANT_DEFAULT_VALUE ? undefined : selectedVariant
    }
    try {
      const result = await rpcClient(context).setBodyModel(
        { sessionID: id, providerID: ref.providerID, modelID: ref.modelID, ...(variant ? { variant } : {}) },
        { location: context.location },
      )
      setState((previous: BodyModelState | undefined) => ({
        choice: result.choice,
        bodyModel:
          previous?.bodyModel &&
          previous.bodyModel.providerID === ref.providerID &&
          previous.bodyModel.modelID === ref.modelID &&
          previous.bodyModel.variant === result.choice.variant
            ? previous.bodyModel
            : result.choice,
        defaultModel: previous?.defaultModel ?? null,
      }))
      context.ui.toast.show({ message: bodyModelSetMessage(modelDisplayName(models(), ref) ?? ref.modelID), variant: "success", sessionID: id })
    } catch {
      context.ui.toast.show({ message: BODY_MODEL_SET_FAILED, variant: "warning", sessionID: id })
    }
  }

  return (
    <Show when={label() !== undefined}>
      <text fg={context.theme.surface("dialog").text.muted} onMouseUp={(event: any) => { if (event?.button === 0) void openPicker() }}>
        {label()!}
      </text>
    </Show>
  )
}

function rpcClient(context: Context) {
  return context.client.rpc(BrainBodyRpc) as unknown as {
    getBodyModelState: (input: { sessionID: string }, options?: unknown) => Promise<BodyModelState>
    setBodyModel: (input: { sessionID: string; providerID: string; modelID: string; variant?: string }, options?: unknown) => Promise<{ choice: ModelRef }>
  }
}

function parseModelKey(key: string): ModelRef | undefined {
  const slash = key.indexOf("/")
  if (slash <= 0 || slash === key.length - 1) return undefined
  return { providerID: key.slice(0, slash), modelID: key.slice(slash + 1) }
}
