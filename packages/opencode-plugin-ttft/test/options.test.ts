import { expect, test } from "bun:test"
import { FEATURE_KEY, ttftEnabled } from "../src/options.js"

test("ttft is enabled by default", () => {
  expect(ttftEnabled({})).toBe(true)
  expect(ttftEnabled({ features: {} })).toBe(true)
  expect(ttftEnabled({ features: { collapseTranscript: false } })).toBe(true)
})

test("features.ttft false disables only this feature", () => {
  expect(ttftEnabled({ features: { [FEATURE_KEY]: false } })).toBe(false)
  expect(ttftEnabled({ features: { [FEATURE_KEY]: true } })).toBe(true)
  expect(ttftEnabled({ features: { [FEATURE_KEY]: "false" } })).toBe(true)
})

test("the nested option form can disable the plugin independently", () => {
  expect(ttftEnabled({ enabled: false })).toBe(false)
  expect(ttftEnabled({ enabled: true })).toBe(true)
  expect(ttftEnabled({ enabled: false, features: { [FEATURE_KEY]: true } })).toBe(false)
})
