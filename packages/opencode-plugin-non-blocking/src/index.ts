import { Plugin } from "@opencode/plugin"
import { setupNonBlockingServer } from "./server.js"

export { setupNonBlockingServer, withExecuteTimeout } from "./server.js"

export default Plugin.define({
  id: "max10240.non-blocking",
  async setup(context) {
    return setupNonBlockingServer(context)
  },
})
