import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E, type OpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { BRAIN_AGENT_ID } from "../src/protocol.js"

setDefaultTimeout(120_000)

type AgentModel = { providerID: string; id: string; variant?: string }
type AgentInfo = { id: string; model?: AgentModel }

async function waitFor<T>(check: () => Promise<T | false | undefined>, label: string, timeout = 20_000): Promise<T> {
  const started = Date.now()
  let lastError: unknown
  while (Date.now() - started < timeout) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await Bun.sleep(50)
  }
  const suffix = lastError instanceof Error ? " (" + lastError.message + ")" : ""
  throw new Error("Timed out waiting for " + label + suffix)
}

async function brainAgent(e2e: OpenCodeE2E, directory = e2e.workspace): Promise<AgentInfo | undefined> {
  const query = new URLSearchParams({ "location[directory]": directory }).toString()
  const agents = await api<{ data: AgentInfo[] }>(e2e, "/api/agent?" + query)
  return agents.data.find((agent) => agent.id === BRAIN_AGENT_ID)
}

async function createSession(e2e: OpenCodeE2E, input: { agent: string; directory?: string; model?: Record<string, unknown> }) {
  const directory = input.directory ?? e2e.workspace
  const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
    title: "Recent Brain model E2E",
    agent: input.agent,
    ...(input.model === undefined ? {} : { model: input.model }),
    location: { directory },
  })
  return created.data.id
}

test("submitted Brain selections become the remembered default and converge across locations", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
      const variants = [{ id: "low" }, { id: "high" }]
      config.providers.openai.models["gpt-5.6-luna"].variants = variants
      config.providers.openai.models["gpt-5.6-sol"] = {
        ...config.providers.openai.models["gpt-5.6-luna"],
        variants,
      }
    },
  })
  try {
    await waitFor(() => brainAgent(e2e), "brain agent registered")
    expect((await brainAgent(e2e))?.model).toBeUndefined()

    // Creating a Brain session with a selected model + variant stores it as the Brain default.
    const brainID = await createSession(e2e, {
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-sol", variant: "high" },
    })
    await waitFor(async () => {
      const model = (await brainAgent(e2e))?.model
      return model?.id === "gpt-5.6-sol" && model.variant === "high" ? model : false
    }, "Brain creation default")

    // A non-Brain session's model selection must not replace the remembered Brain model.
    await createSession(e2e, {
      agent: "build",
      model: { providerID: "openai", id: "gpt-5.6-luna", variant: "low" },
    })

    // Switching the model on the Brain session updates the default.
    await api(e2e, "/api/session/" + brainID + "/model", {
      model: { providerID: "openai", id: "gpt-5.6-luna", variant: "low" },
    })
    await waitFor(async () => {
      const model = (await brainAgent(e2e))?.model
      return model?.id === "gpt-5.6-luna" && model.variant === "low" ? model : false
    }, "Brain model switch default")

    // A new Brain session without an explicit model actually requests using the remembered default.
    const freshBrainID = await createSession(e2e, { agent: BRAIN_AGENT_ID })
    const before = e2e.proxy.requests.length
    await prompt(e2e, freshBrainID, "RECENT_BRAIN_DEFAULT_PROMPT")
    await waitFor(async () => {
      const requests = e2e.proxy.requests.slice(before)
      return requests.some((request) => request.model === "gpt-5.6-luna") ? requests : false
    }, "new Brain request uses remembered default")
    const sessionInfo = await api<{ data: { model?: AgentModel } }>(e2e, "/api/session/" + freshBrainID)
    expect(sessionInfo.data.model).toBeUndefined()
    expect((await brainAgent(e2e))?.model).toEqual({ providerID: "openai", id: "gpt-5.6-luna", variant: "low" })

    // A second location on the same server shares the plugin storage and watches it via polling.
    const secondDirectory = path.join(e2e.root, "workspace-2")
    await mkdir(secondDirectory, { recursive: true })
    await waitFor(async () => {
      const model = (await brainAgent(e2e, secondDirectory))?.model
      return model?.id === "gpt-5.6-luna" && model.variant === "low" ? model : false
    }, "second location initial default")

    await createSession(e2e, {
      agent: BRAIN_AGENT_ID,
      directory: secondDirectory,
      model: { providerID: "openai", id: "gpt-5.6-sol", variant: "high" },
    })
    await waitFor(async () => {
      const model = (await brainAgent(e2e, secondDirectory))?.model
      return model?.id === "gpt-5.6-sol" && model.variant === "high" ? model : false
    }, "second location local selection")
    await waitFor(async () => {
      const model = (await brainAgent(e2e))?.model
      return model?.id === "gpt-5.6-sol" && model.variant === "high" ? model : false
    }, "first location polled update")
  } finally {
    await e2e.close()
  }
})
