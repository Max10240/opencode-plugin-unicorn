import { Plugin } from "@opencode/plugin"
import { setupBrainBody } from "./src/setup.js"

export default Plugin.define({
  id: "max10240.brain-body",
  setup: setupBrainBody,
})

export { setupBrainBody }
export * from "./src/protocol.js"
