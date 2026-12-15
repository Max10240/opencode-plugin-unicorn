import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { Show, createMemo } from "solid-js"
import { ttftEnabled } from "./options.js"
import { formatTimeToFirstToken, latestTimeToFirstToken, type TtftMessage } from "./ttft.js"

export default Plugin.define({
  id: "max10240.ttft.tui",
  setup(context) {
    if (!ttftEnabled(context.options)) return
    return setupTtftTui(context)
  },
})

/**
 * Shows the latest turn's TTFT (step dispatch to first streamed token, the core's own
 * `time.firstToken - time.created` window) in the prompt footer status area. The value is
 * recomputed from the session's message list on every update, scoped to the slot's own
 * sessionID, so forks, reverts and other sessions never leak into it.
 */
export function setupTtftTui(context: Context) {
  if (!ttftEnabled(context.options)) return () => {}
  if (typeof context.ui?.slot !== "function") return () => {}
  try {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <TtftFooter context={context} sessionID={input.sessionID} />,
    })
  } catch {
    return () => {}
  }
}

function TtftFooter(props: { context: Context; sessionID?: string }) {
  const ttft = createMemo(() => {
    // Attribute by the slot's own sessionID (reactive on current hosts); the route is only a
    // fallback for hosts that render the footer without a session input.
    const route = props.context.ui.router?.current?.()
    const id = props.sessionID ?? (route?.type === "session" ? route.sessionID : undefined)
    if (!id) return undefined
    const messages = props.context.data?.session?.message?.list?.(id)
    if (!messages) return undefined
    const session = props.context.data?.session.get(id) as { readonly revert?: { readonly messageID?: string } } | undefined
    return latestTimeToFirstToken(messages as unknown as readonly TtftMessage[], session?.revert?.messageID)
  })
  return (
    <Show when={ttft() !== undefined}>
      <text fg={props.context.theme.surface("dialog").text.muted}>{`ttft ${formatTimeToFirstToken(ttft()!)}`}</text>
    </Show>
  )
}
