import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { ttftEnabled } from "./options.js"

/**
 * The feature lives in the TUI half (`./tui`). Keep a server half so the package can also be
 * loaded from `opencode.jsonc` without doing any work there.
 */
export default Plugin.define({
  id: "max10240.ttft",
  setup(context) {
    if (!ttftEnabled(context.options)) return
    return setupTtft(context)
  },
})

export async function setupTtft(_context: Pick<Context, "options">) {
  return async () => {}
}
