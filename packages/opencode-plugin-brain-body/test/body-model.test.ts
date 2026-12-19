import { expect, test } from "bun:test"
import { bodyFooterText } from "../src/protocol.js"
import { bodyModelOptions, effectiveBodyModel, modelDisplayName } from "../src/body-model.js"

const models = [
  { id: "model-b", providerID: "prov-b", name: "Model B" },
  { id: "model-a", providerID: "prov-a", name: "Model A" },
  { id: "old", providerID: "prov-a", name: "Old", status: "deprecated" },
] as any
const providers = [
  { id: "prov-a", name: "Provider A" },
  { id: "prov-b", name: "Provider B" },
] as any

test("effective model prefers body, then choice, then configured default", () => {
  const choice = { providerID: "prov-a", modelID: "model-a" }
  const body = { providerID: "prov-b", modelID: "model-b" }
  const fallback = { providerID: "prov-a", modelID: "model-a" }
  expect(effectiveBodyModel({ choice, bodyModel: body, defaultModel: fallback })).toBe(body)
  expect(effectiveBodyModel({ choice, bodyModel: null, defaultModel: fallback })).toBe(choice)
  expect(effectiveBodyModel({ choice: null, bodyModel: null, defaultModel: fallback })).toBe(fallback)
  expect(effectiveBodyModel({ choice: null, bodyModel: null, defaultModel: null })).toBeNull()
  expect(effectiveBodyModel(undefined)).toBeNull()
})

test("options exclude deprecated, sort by provider, and mark the configured default", () => {
  const options = bodyModelOptions(models, providers, { providerID: "prov-b", modelID: "model-b" })
  expect(options.map((option) => option.value)).toEqual(["prov-a/model-a", "prov-b/model-b"])
  expect(options[1]).toMatchObject({ title: "Model B", category: "Provider B" })
  expect(options[1]!.description).toContain("(default)")
  expect(options[0]!.description).not.toContain("(default)")
})

test("footer text shows robot icon with model name or the no-default state", () => {
  expect(modelDisplayName(models, { providerID: "prov-a", modelID: "model-a" })).toBe("Model A")
  expect(modelDisplayName(models, { providerID: "prov-a", modelID: "missing" })).toBe("missing")
  expect(modelDisplayName(models, null)).toBeUndefined()
  expect(bodyFooterText("Model A")).toBe("🤖 Body · Model A")
  expect(bodyFooterText(undefined)).toBe("🤖 Body · no default model")
})
