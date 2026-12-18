import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { SendMessageAcrossRpc, describeRpcError } from "./rpc.js"
import { SendMessageDialog } from "./tui-dialog.js"

export const COMMAND_ID = "max10240.send-message-across-sessions.compose"
export const SLASH_COMMAND = "send-msg-across-to-session"

export default Plugin.define({
  id: "max10240.send-message-across-sessions.tui",
  setup(context) {
    return setupSendMessageTui(context)
  },
})

export function setupSendMessageTui(context: Context) {
  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: COMMAND_ID,
        title: "Send message to sessions",
        description: "Compose one message and send it to other OpenCode sessions",
        group: "Session",
        bind: false,
        palette: true,
        slash: { name: SLASH_COMMAND },
        run: () => {
          const route = context.ui.router.current()
          if (route.type !== "session") {
            context.ui.toast.show({ message: "Open a session first", variant: "warning" })
            return
          }
          const originSessionID = route.sessionID
          const token = crypto.randomUUID()
          context.ui.dialog.show(
            () => <SendMessageDialog context={context} originSessionID={originSessionID} token={token} />,
            () => {
              try {
                const client = context.client.rpc(SendMessageAcrossRpc) as any
                void Promise.resolve(client?.releaseDialog?.({ dialog: token })).catch(() => {})
              } catch {}
            },
          )
        },
      },
    ],
  }))
  return () => {}
}

export { describeRpcError }
