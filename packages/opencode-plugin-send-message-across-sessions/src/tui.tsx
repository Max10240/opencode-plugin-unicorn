import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { SendMessageAcrossRpc, describeRpcError } from "./rpc.js"
import { SendMessageDialog } from "./tui-dialog.js"

export const COMMAND_ID = "max10240.send-message-across-sessions.compose"
export const SLASH_COMMAND = "send-msg-across-to-session"
export const DEFAULT_KEYBIND = "ctrl+shift+s"

export default Plugin.define({
  id: "max10240.send-message-across-sessions.tui",
  setup(context) {
    return setupSendMessageTui(context)
  },
})

export function setupSendMessageTui(context: Context) {
  const keybind = resolveKeybind(context.options)
  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: COMMAND_ID,
        title: "Select target sessions",
        description: "Choose sessions and insert their IDs into the current prompt",
        group: "Session",
        bind: keybind,
        palette: true,
        slash: { name: SLASH_COMMAND },
        run: () => {
          const route = context.ui.router.current()
          if (route.type !== "session") {
            context.ui.toast.show({ message: "Open a session first", variant: "warning" })
            return
          }
          const originSessionID = route.sessionID
          const composer = context.renderer.currentFocusedEditor
          const token = crypto.randomUUID()
          context.ui.dialog.show(
            () => <SendMessageDialog context={context} originSessionID={originSessionID} token={token} composer={composer} />,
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

function resolveKeybind(options: Readonly<Record<string, any>>) {
  const value = options?.keybind
  if (value === false) return false
  return typeof value === "string" && value.trim() ? value.trim() : DEFAULT_KEYBIND
}

export { describeRpcError }
