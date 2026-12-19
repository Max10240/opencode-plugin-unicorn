import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { formatPercent, formatReset, meterBar } from "./format.js"
import { resolveEnabled, resolveKeybind, sessionCostEnabled, usageEnabled } from "./options.js"
import { ZERO_TOTALS, type SessionCostTotals } from "./cost-store.js"
import { OpencodeGoUsageRpc } from "./rpc.js"
import { estimateSessionCost, livePriceMap, loadFallbackPrices, mapPriceResolver, type CostMessage, type PriceResolver } from "./session-cost.js"
import type { AccountRef, AccountUsage, Meter } from "./usage.js"

export const COMMAND_ID = "max10240.opencode-go-usage.open"
export const SLASH_NAME = "usage-opencode-go"
export const SLASH_ALIAS = "go-usage"

export default Plugin.define({
  id: "max10240.opencode-go-usage.tui",
  setup: setupOpencodeGoUsageTui,
})

export function setupOpencodeGoUsageTui(context: Context) {
  const cleanups: Array<() => void> = []
  if (usageEnabled(context.options) && context.keymap) {
    try {
      cleanups.push(setupUsageCommand(context))
    } catch {
      // A host without RPC keeps the session-cost slot only.
    }
  }
  if (sessionCostEnabled(context.options)) {
    const cleanup = setupSessionCostTui(context)
    if (cleanup) cleanups.push(cleanup)
  }
  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup()
      } catch {
        // One slot must not prevent disposing the others.
      }
    }
  }
}

function setupUsageCommand(context: Context) {
  if (!context.keymap) return () => {}

  const mode = resolveEnabled(context.options.enabled)
  const keybind = resolveKeybind(context.options.keybind)
  const [available, setAvailable] = createSignal(mode === true)
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const checkRPC = async () => {
    const result = (await context.client.rpc(OpencodeGoUsageRpc).accounts({})) as { accounts: AccountRef[] }
    if (!stopped) setAvailable(result.accounts.length > 0)
  }
  const check = async () => {
    if (mode === true) return
    const integrations = context.data?.location?.integration
    if (integrations) {
      try {
        await integrations.sync(context.location)
        const cached = integrations.list(context.location)
        if (!cached) {
          await checkRPC()
          return
        }
        const integration = cached.find((item) => item.id === "opencode")
        const accounts = integration?.connections.filter((connection) => connection.type === "credential") ?? []
        if (!stopped) setAvailable(accounts.length > 0)
        return
      } catch {
        // Fall back to the server RPC when the client cache cannot be loaded.
      }
    }
    try {
      await checkRPC()
    } catch {
      if (!stopped) setAvailable(false)
    }
  }
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void check()
    }, 100)
  }

  if (mode === "auto") void check()

  const offs: Array<() => void> = []
  if (context.data?.on) {
    offs.push(
      context.data.on("credential.updated", schedule),
      context.data.on("credential.switched", schedule),
      context.data.on("integration.updated", schedule),
    )
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: COMMAND_ID,
        title: "OpenCode Go usage",
        description: "Show 5-hour, weekly, and monthly limits for every OpenCode Go account",
        group: "Usage",
        palette: true,
        bind: keybind,
        slash: { name: SLASH_NAME, aliases: [SLASH_ALIAS] },
        enabled: () => available(),
        run: () => openOpencodeGoUsage(context),
      },
    ],
  }))

  return () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    for (const off of offs) off()
  }
}

export function openOpencodeGoUsage(context: Context) {
  context.ui.dialog.show(() => <OpencodeGoUsageDialog context={context} />)
}

export function OpencodeGoUsageDialog(props: { context: Context }) {
  const theme = props.context.theme.surface("dialog")
  const [accounts, setAccounts] = createSignal<AccountUsage[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string>()
  const [updated, setUpdated] = createSignal<number>()
  const [help, setHelp] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined
  let generation = 0
  let focusTimer: ReturnType<typeof setTimeout> | undefined

  const nearLimit = () => accounts().flatMap((account) => {
    const usage = account.usage
    if (!usage) return []
    return ([
      ["5-hour", usage.rolling],
      ["weekly", usage.weekly],
      ["monthly", usage.monthly],
    ] as const)
      .filter(([, meter]) => !meter.limited && meter.percent >= 90)
      .map(([window]) => `${account.label} ${window}`)
  })

  const load = async (refresh = false) => {
    const token = ++generation
    setLoading(true)
    setError(undefined)
    const request = () =>
      props.context.client.rpc(OpencodeGoUsageRpc).list({ refresh }) as Promise<{ accounts: AccountUsage[] }>
    try {
      let result: { accounts: AccountUsage[] }
      try {
        result = await request()
      } catch (cause) {
        if (token !== generation) return
        // A cold location can still be activating its server plugins.
        await new Promise((resolve) => setTimeout(resolve, 250))
        if (token !== generation) return
        try {
          result = await request()
        } catch {
          throw cause
        }
      }
      if (token !== generation) return
      setAccounts(result.accounts)
      setUpdated(Date.now())
    } catch (cause) {
      if (token !== generation) return
      setError(cause instanceof Error ? cause.message : "OpenCode Go usage is unavailable.")
    } finally {
      if (token === generation) setLoading(false)
    }
  }

  props.context.keymap.layer(() => ({
    mode: "modal",
    target: () => scroll,
    priority: 20,
    commands: [
      { bind: "escape", title: "Close usage", run: () => {
        if (help()) setHelp(false)
        else props.context.ui.dialog.clear()
      } },
      { bind: "r", title: "Refresh usage", run: () => void load(true) },
      { bind: "?", title: "Toggle usage help", run: () => setHelp((value) => !value) },
    ],
  }))

  onMount(() => {
    props.context.ui.dialog.set({ size: "large", centered: true })
    focusTimer = setTimeout(() => scroll?.focus(), 50)
    void load(true)
  })
  onCleanup(() => {
    generation++
    if (focusTimer !== undefined) clearTimeout(focusTimer)
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
          OpenCode Go usage
        </text>
        <text fg={theme.text.muted}>{loading() ? "refreshing…" : "r refresh · ? help · esc close"}</text>
      </box>
      <Show when={help()}>
        <box flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
          <text attributes={TextAttributes.BOLD} fg={theme.text.base}>Keyboard help</text>
          <text fg={theme.text.muted}>Each window shows used and remaining quota.</text>
          <text fg={theme.text.muted}>Reset times are shown in local time.</text>
          <text fg={theme.text.muted}>R refreshes usage now.</text>
          <text fg={theme.text.muted}>? close help · esc close</text>
        </box>
      </Show>
      <Show when={nearLimit().length > 0}>
        <text fg={theme.text.feedback.warning.base} wrapMode="word">
          {`Close to limit: ${nearLimit().join(", ")}. Refresh to update.`}
        </text>
      </Show>
      <Show when={error()}>
        {(value) => (
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            {value()}
          </text>
        )}
      </Show>
      <Show when={loading() && accounts().length === 0}>
        <text fg={theme.text.muted}>Loading…</text>
      </Show>
      <Show when={!loading() && !error() && accounts().length === 0}>
        <text fg={theme.text.muted} wrapMode="word">
          No OpenCode Go accounts found. Add one with /connect.
        </text>
      </Show>
      <scrollbox
        ref={(value) => {
          scroll = value
        }}
        focusable
        maxHeight={20}
      >
        <For each={accounts()}>{(account) => <AccountRow account={account} theme={theme} />}</For>
      </scrollbox>
      <Show when={updated()}>
        {(value) => (
          <text fg={theme.text.muted}>
            Updated {new Date(value()).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
          </text>
        )}
      </Show>
    </box>
  )
}

function AccountRow(props: { account: AccountUsage; theme: any }) {
  return (
    <box flexDirection="column" gap={1} paddingBottom={1}>
      <text attributes={TextAttributes.BOLD} fg={props.theme.text.base}>
        {`${props.account.active ? "●" : "○"} ${props.account.label}${props.account.active ? " (active)" : ""}`}
      </text>
      <Show when={props.account.workspace}>
        {(value) => <text fg={props.theme.text.muted}>{value().name ?? value().id}</text>}
      </Show>
      <Show
        when={props.account.usage}
        fallback={
          <text fg={props.theme.text.feedback.warning.base} wrapMode="word">
            {description(props.account)}
          </text>
        }
      >
        {(usage) => (
          <>
            <MeterRow label="5 hours" meter={usage().rolling} theme={props.theme} />
            <MeterRow label="Weekly" meter={usage().weekly} theme={props.theme} />
            <MeterRow label="Monthly (total)" meter={usage().monthly} theme={props.theme} />
          </>
        )}
      </Show>
    </box>
  )
}

function MeterRow(props: { label: string; meter: Meter; theme: any }) {
  const percent = () => Math.max(0, Math.min(100, props.meter.percent))
  const color = () =>
    props.meter.limited || percent() >= 90
      ? props.theme.text.feedback.error.base
      : percent() >= 70
        ? props.theme.text.feedback.warning.base
        : props.theme.text.base
  const status = () => props.meter.limited
    ? "limit reached"
    : `${formatPercent(percent())} used · ${formatPercent(100 - percent())} left`
  return (
    <box flexDirection="column">
      <text>
        <span style={{ fg: props.theme.text.muted }}>{props.label}</span>
        <span style={{ fg: color() }}>{`  ${meterBar(percent())} ${status()}`}</span>
      </text>
      <text fg={props.theme.text.muted}>{`resets ${formatReset(props.meter.resetsAt)} (local time)`}</text>
    </box>
  )
}

function description(account: AccountUsage) {
  if (account.state === "not_subscribed") return "No OpenCode Go subscription on this workspace."
  if (account.state === "needs_auth") return "Sign in again with /connect."
  if (account.state === "unsupported") return account.error ?? "This account cannot be queried."
  return account.error ?? "OpenCode Go usage is unavailable."
}

const sessionMoney = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
})

/** Registers the per-session cost footer slot. Returns the slot disposal, if any. */
export function setupSessionCostTui(context: Context) {
  try {
    const dispose = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <SessionCostFooter context={context} sessionID={input.sessionID} />,
    })
    return typeof dispose === "function" ? dispose : undefined
  } catch {
    return undefined
  }
}

export function SessionCostFooter(props: { context: Context; sessionID?: string }) {
  const context = props.context
  const sessionID = createMemo(() => {
    if (props.sessionID) return props.sessionID
    const route = context.ui.router?.current?.() as { type?: string; sessionID?: string } | undefined
    return route?.type === "session" ? route.sessionID : undefined
  })
  const session = createMemo(() => {
    const id = sessionID()
    return id ? context.data.session.get(id) : undefined
  })
  const official = createMemo(() => {
    const id = sessionID()
    return id ? context.data.session.cost(id) : 0
  })
  const messages = createMemo<readonly CostMessage[]>(() => {
    const id = sessionID()
    if (!id) return []
    return (context.data.session.message.list(id) ?? []) as unknown as CostMessage[]
  })
  const [captured, setCaptured] = createSignal<SessionCostTotals>({ ...ZERO_TOTALS })

  createEffect(() => {
    const id = sessionID()
    void messages().length
    if (!id) {
      setCaptured({ ...ZERO_TOTALS })
      return
    }
    const info = session()
    const ids =
      !info?.parentID && !info?.fork
        ? (context.data.session.family?.(id) ?? [id])
        : [id]
    const rpc = (context.client?.rpc as ((definition: unknown) => Record<string, unknown> | undefined) | undefined)?.(
      OpencodeGoUsageRpc,
    ) as
      | { sessionCost?: (input: { sessionID: string }) => Promise<Partial<SessionCostTotals> | undefined> }
      | undefined
    if (!rpc?.sessionCost) {
      setCaptured({ ...ZERO_TOTALS })
      return
    }
    let alive = true
    onCleanup(() => {
      alive = false
    })
    void Promise.all(
      ids.map((sid) =>
        rpc.sessionCost!({ sessionID: sid }).catch(() => undefined),
      ),
    ).then((results) => {
      if (!alive) return
      let allowance = 0
      let listCost = 0
      let cost = 0
      let count = 0
      let firstCapturedAt = 0
      for (const result of results) {
        if (!result) continue
        allowance += result.allowance ?? 0
        listCost += result.listCost ?? 0
        cost += result.cost ?? 0
        count += result.count ?? 0
        const first = result.firstCapturedAt ?? 0
        if (first > 0 && (firstCapturedAt === 0 || first < firstCapturedAt)) firstCapturedAt = first
      }
      setCaptured({ allowance, listCost, cost, count, firstCapturedAt })
    })
  })

  const models = createMemo(() => {
    try {
      return context.data.location.model.list(session()?.location) ?? []
    } catch {
      return []
    }
  })
  const liveMap = createMemo(() => livePriceMap(models() as unknown[]))
  const [fallback, setFallback] = createSignal<Map<string, readonly import("./session-cost.js").PriceTier[]> | undefined>(undefined)
  let fallbackLoading = false
  createEffect(() => {
    void messages()
    if (fallback() || fallbackLoading) return
    const live = mapPriceResolver(liveMap())
    const needs = messages().some((message) => {
      const eligible = message.type === "assistant" || (message.type === "compaction" && message.status === "completed")
      return (
        eligible &&
        !(message.cost && message.cost > 0) &&
        !!message.model?.providerID &&
        !!message.model?.id &&
        !live(message.model.providerID, message.model.id)
      )
    })
    if (!needs) return
    fallbackLoading = true
    void loadFallbackPrices().then((map) => {
      fallbackLoading = false
      if (map) setFallback(map)
    })
  })

  const resolvePrice: PriceResolver = (providerID, modelID) =>
    liveMap().get(`${providerID}/${modelID}`) ?? fallback()?.get(`${providerID}/${modelID}`)

  const accurate = createMemo(() => captured().allowance)
  const estimated = createMemo(() =>
    estimateSessionCost(messages(), {
      revertMessageID: session()?.revert?.messageID,
      forkBoundary: session()?.fork?.boundary,
      capturedCount: captured().count,
      resolvePrice,
    }),
  )
  const total = createMemo(() => accurate() + estimated())
  const label = createMemo(() => {
    if (accurate() > 0 && estimated() > 0) return `≈ ${sessionMoney.format(total())} (${sessionMoney.format(accurate())} exact + ${sessionMoney.format(estimated())} est)`
    if (estimated() > 0) return `≈ ${sessionMoney.format(estimated())} est`
    return sessionMoney.format(accurate())
  })

  return (
    <Show when={official() === 0 && total() > 0}>
      <text fg={context.theme.surface("dialog").text.muted}>{label()}</text>
    </Show>
  )
}
