import { expect, test } from "bun:test"
import { bodyTitleForBrain, brainTitleForBody, isAutoBodyTitleForBrain, modelVariantIDs } from "../src/protocol.js"
import { bodyModelOptions, bodyVariantOptions, effectiveBodyModel, modelDisplayName } from "../src/body-model.js"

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
  expect(effectiveBodyModel({ choice: null, lastChoice: choice, bodyModel: null, defaultModel: fallback })).toBe(choice)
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

test("variant options list Default first, then catalog variant ids in order", () => {
  expect(modelVariantIDs({ variants: [{ id: "low" }, { id: "high" }, "medium", { id: "low" }] })).toEqual(["low", "high", "medium"])
  expect(modelVariantIDs({ variants: [] })).toEqual([])
  expect(modelVariantIDs(undefined)).toEqual([])
  const options = bodyVariantOptions(["low", "high"])
  expect(options.map((option) => option.value)).toEqual(["__default__", "low", "high"])
  expect(options[0]).toMatchObject({ title: "Default", description: "Provider default" })
})

test("model display name resolves catalog names or falls back to model id", () => {
  expect(modelDisplayName(models, { providerID: "prov-a", modelID: "model-a" })).toBe("Model A")
  expect(modelDisplayName(models, { providerID: "prov-a", modelID: "missing" })).toBe("missing")
  expect(modelDisplayName(models, null)).toBeUndefined()
})


test("Body title follows a non-default Brain title and falls back to the Brain ID", () => {
  expect(bodyTitleForBrain("ses_brain", "Research Notes")).toBe("Body For Research Notes")
  expect(bodyTitleForBrain("ses_brain", "  Trimmed title  ")).toBe("Body For Trimmed title")
  expect(bodyTitleForBrain("ses_brain", undefined)).toBe("Body For ses_brain")
  expect(bodyTitleForBrain("ses_brain", "   ")).toBe("Body For ses_brain")
  expect(bodyTitleForBrain("ses_brain", 42)).toBe("Body For ses_brain")
  expect(bodyTitleForBrain("ses_brain", "New session - 2026-12-23T12:00:00.000Z")).toBe("Body For ses_brain")
  expect(bodyTitleForBrain("ses_brain", "Child session - 2026-12-23T12:00:00.000Z")).toBe("Body For ses_brain")
  expect(brainTitleForBody("  Manual title  ")).toBe("Manual title")
  expect(isAutoBodyTitleForBrain("Body for ses_brain", "ses_brain")).toBe(true)
  expect(isAutoBodyTitleForBrain("Body For ses_brain", "ses_brain")).toBe(true)
  expect(isAutoBodyTitleForBrain("Custom Body", "ses_brain")).toBe(false)
  expect(isAutoBodyTitleForBrain("Body For Other Title", "ses_brain")).toBe(false)
  expect(isAutoBodyTitleForBrain("Body for ses_other", "ses_brain")).toBe(false)
})
