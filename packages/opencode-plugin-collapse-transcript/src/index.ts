import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { collapseTranscriptEnabled } from "./options.js"

/**
 * The feature lives in the TUI half (`./tui`). Keep a server half so the package can also be
 * loaded from `opencode.jsonc` without doing any work there.
 */
export default Plugin.define({
  id: "max10240.collapse-transcript",
  setup(context) {
    if (!collapseTranscriptEnabled(context.options)) return
    return setupCollapseTranscript(context)
  },
})

export async function setupCollapseTranscript(_context: Pick<Context, "options">) {
  return async () => {}
}
