import { expect, test } from "bun:test"
import { collapseTranscriptEnabled, FEATURE_KEY } from "../src/options.js"

test("collapse transcript is enabled by default", () => {
  expect(collapseTranscriptEnabled({})).toBe(true)
  expect(collapseTranscriptEnabled({ features: {} })).toBe(true)
  expect(collapseTranscriptEnabled({ features: { imageGen: false } })).toBe(true)
})

test("features.collapseTranscript false disables only this feature", () => {
  expect(collapseTranscriptEnabled({ features: { [FEATURE_KEY]: false } })).toBe(false)
  expect(collapseTranscriptEnabled({ features: { [FEATURE_KEY]: true } })).toBe(true)
  expect(collapseTranscriptEnabled({ features: { [FEATURE_KEY]: "false" } })).toBe(true)
})

test("the nested option form can disable the plugin independently", () => {
  expect(collapseTranscriptEnabled({ enabled: false })).toBe(false)
  expect(collapseTranscriptEnabled({ enabled: true })).toBe(true)
  expect(collapseTranscriptEnabled({ enabled: false, features: { [FEATURE_KEY]: true } })).toBe(false)
})
