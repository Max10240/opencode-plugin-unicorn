import { expect, test } from "bun:test"
import { access, readFile, writeFile } from "node:fs/promises"
import { createOpenCodeE2E, DEFAULT_LOW_LIMIT } from "./e2e-utils.js"
import { toolDescriptions } from "./tool-descriptions.js"

test("Unicorn does not change global config or Luna context by default", async () => {
  const e2e = await createOpenCodeE2E()
  try {
    const model = await e2e.waitForModelContext(DEFAULT_LOW_LIMIT.context)
    expect(model.limit).toEqual(DEFAULT_LOW_LIMIT)

    const config = await e2e.config()
    expect(config.share).toBeUndefined()
    expect(config.providers.openai.models["gpt-5.6-luna"].settings.baseURL).toBe(e2e.proxy.baseURL)

    await expect(access(`${e2e.configDirectory}/AGENTS.md`)).rejects.toThrow()
    expect(config.providers.openai.settings.store).toBeUndefined()
  } finally {
    await e2e.close()
  }
})

test("without the feature, the same real OpenCode session compacts at the low limit", async () => {
  const e2e = await createOpenCodeE2E({ featureEnabled: false, share: "manual" })
  try {
    const model = await e2e.waitForModelContext(DEFAULT_LOW_LIMIT.context)
    expect(model.limit).toEqual(DEFAULT_LOW_LIMIT)
    expect((await e2e.config()).share).toBe("manual")

    const result = await e2e.runLargePrompt()
    const compactions = result.messages.filter((message) => message.type === "compaction")
    expect(compactions).toHaveLength(1)
    expect(compactions[0]).toMatchObject({ status: "completed", reason: "auto" })
    const requestKinds = e2e.proxy.requests.map((request) => request.kind)
    expect(requestKinds).toEqual(["compaction", "primary"])
  } finally {
    await e2e.close()
  }
})

test("integrates image generation as an independently switchable Unicorn feature", async () => {
  const enabled = await createOpenCodeE2E({ imageGenEnabled: true })
  try {
    await enabled.waitForModelContext(DEFAULT_LOW_LIMIT.context)

    const originalImage = Buffer.from("keep-existing-image")
    await writeFile(`${enabled.workspace}/e2e-image.png`, originalImage)
    const result = await enabled.runImagePrompt()
    expect(result.messages.some((message) => message.type === "user" && message.text === "E2E_IMAGE_GEN")).toBe(true)
    expect(enabled.proxy.requests.some((request) => request.tools.includes("image_gen"))).toBe(false)
    expect(enabled.proxy.mock.getRequests().some((request) => JSON.stringify(request.body).includes("- image_gen (1 tool, none shown)"))).toBe(true)
    expect(enabled.proxy.imageRequests).toBe(1)
    expect(await readFile(`${enabled.workspace}/e2e-image.png`)).toEqual(originalImage)
    await access(`${enabled.workspace}/e2e-image-v2.png`)

    const referenceImage = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    )
    await writeFile(`${enabled.workspace}/e2e-reference.png`, referenceImage)
    const edit = await enabled.runImagePrompt("edit")
    expect(edit.messages.some((message) => message.type === "user" && message.text === "E2E_IMAGE_EDIT")).toBe(true)
    expect(enabled.proxy.imageEditRequests).toBe(1)
    await access(`${enabled.workspace}/e2e-edit.png`)
  } finally {
    await enabled.close()
  }

})

test("advertises packaged tools natively and in the Code Mode catalog", async () => {
  const e2e = await createOpenCodeE2E({ pluginOptions: { promptSearch: { keybind: "f12" } } })
  try {
    await e2e.waitForModelContext(DEFAULT_LOW_LIMIT.context)
    await e2e.runImagePrompt()
    const codeModeTools = new Set(["image_gen", "show_img_to_user", "register_sensitive_file", "request_sensitive_unprotect"])
    const seen = new Set<string>()
    for (const request of e2e.proxy.mock.getRequests()) {
      const body = request.body as { tools?: Array<{ function?: { name: string; description: string } }> } | null
      for (const tool of body?.tools ?? []) {
        const definition = tool.function
        if (!definition || !(definition.name in toolDescriptions)) continue
        seen.add(definition.name)
        if (codeModeTools.has(definition.name)) continue
        expect(definition.description).toBe(toolDescriptions[definition.name as keyof typeof toolDescriptions])
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(toolDescriptions).filter((name) => !codeModeTools.has(name)).sort())
    const bodies = e2e.proxy.mock.getRequests().map((request) => JSON.stringify(request.body))
    for (const name of codeModeTools) {
      expect(bodies.some((body) => body.includes(`- ${name} (1 tool, none shown)`))).toBe(true)
    }
  } finally { await e2e.close() }
})
