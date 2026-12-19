import { expect, test } from "bun:test"
import { childContext, infiniteLoopFeatureEnabled, delayedQueueFeatureEnabled, godFeatureEnabled, imageGenFeatureEnabled, nonBlockingFeatureEnabled, notepadFeatureEnabled, opencodeGoUsageChildContext, opencodeGoUsageFeatureEnabled, promptSearchFeatureEnabled, sessionCostFeatureEnabled, recommendedConfigFeatureOption, retryFeatureEnabled, sendMessageAcrossSessionsFeatureEnabled, sensitiveEncryptFeatureEnabled, sensitiveProtectionFeatureEnabled, sessionSearchFeatureEnabled, showImgFeatureEnabled, recallFeatureEnabled, memoriesFeatureEnabled, collapseTranscriptFeatureEnabled, sessionRecordFeatureEnabled, cmuxNotifyFeatureEnabled, ttftFeatureEnabled, type ChildPlugin } from "../src/options.js"

test("prompt search is enabled by default and can be disabled independently", () => {
  expect(promptSearchFeatureEnabled({})).toBe(true)
  expect(promptSearchFeatureEnabled({ features: { promptSearch: true } })).toBe(true)
  expect(promptSearchFeatureEnabled({ features: { promptSearch: false } })).toBe(false)
  expect(promptSearchFeatureEnabled({ features: { imageGen: false } })).toBe(true)
})

test("session search is independently enabled and never disables prompt search or previews", () => {
  expect(sessionSearchFeatureEnabled({})).toBe(true)
  expect(sessionSearchFeatureEnabled({ features: { sessionSearch: false } })).toBe(false)
  expect(sessionSearchFeatureEnabled({ features: { promptSearch: false, imageGen: false } })).toBe(true)
  expect(promptSearchFeatureEnabled({ features: { sessionSearch: false } })).toBe(true)
  expect(showImgFeatureEnabled({ features: { sessionSearch: false } })).toBe(true)
  expect(notepadFeatureEnabled({})).toBe(true)
  expect(notepadFeatureEnabled({ features: { notepad: false } })).toBe(false)
  expect(notepadFeatureEnabled({ features: { notepad: true } })).toBe(true)
})

test("recall and memories are enabled by default and disable independently", () => {
  expect(recallFeatureEnabled({})).toBe(true)
  expect(recallFeatureEnabled({ features: { recall: false } })).toBe(false)
  expect(recallFeatureEnabled({ features: { memories: false } })).toBe(true)
  expect(memoriesFeatureEnabled({})).toBe(true)
  expect(memoriesFeatureEnabled({ features: { memories: false } })).toBe(false)
  expect(memoriesFeatureEnabled({ features: { recall: false } })).toBe(true)
  // Nested option objects configure the plugins; only the features map toggles them.
  expect(recallFeatureEnabled({ recall: { enabled: false } })).toBe(true)
  expect(memoriesFeatureEnabled({ memories: { enabled: false } })).toBe(true)
})

test("sensitive encryption is enabled by default and can be disabled independently", () => {
  expect(sensitiveEncryptFeatureEnabled({})).toBe(true)
  expect(sensitiveEncryptFeatureEnabled({ sensitiveEncrypt: { publicKey: "PEM" } })).toBe(true)
  expect(sensitiveEncryptFeatureEnabled({ features: { sensitiveEncrypt: true } })).toBe(true)
  expect(sensitiveEncryptFeatureEnabled({ features: { sensitiveEncrypt: "true" } })).toBe(true)
  expect(sensitiveEncryptFeatureEnabled({ features: { sensitiveEncrypt: false } })).toBe(false)
})

test("sensitive protection is enabled by default", () => {
  expect(sensitiveProtectionFeatureEnabled({})).toBe(true)
  expect(sensitiveProtectionFeatureEnabled({ sensitiveProtection: { enabled: true } })).toBe(true)
  expect(sensitiveProtectionFeatureEnabled({ features: { sensitiveProtection: true } })).toBe(true)
  expect(sensitiveProtectionFeatureEnabled({ features: { sensitiveProtection: false } })).toBe(false)
})

test("recommended config's feature gate does not rewrite its nested enabled option", () => {
  expect(recommendedConfigFeatureOption({})).toBeUndefined()
  expect(recommendedConfigFeatureOption({ features: { recommendedOpencodeConfig: true } })).toBe(true)
  expect(recommendedConfigFeatureOption({ features: { recommendedOpencodeConfig: false } })).toBe(false)
  expect(recommendedConfigFeatureOption({ features: { recommendedOpencodeConfig: "false" } })).toBeUndefined()
  const options = { features: { recommendedOpencodeConfig: true }, recommendedOpencodeConfig: { enabled: false } }
  expect(childContext({ options }, "recommendedOpencodeConfig").options).toBe(options.recommendedOpencodeConfig)
})

test("dead loop is enabled by default and can be disabled independently", () => {
  expect(infiniteLoopFeatureEnabled({})).toBe(true)
  expect(infiniteLoopFeatureEnabled({ features: { infiniteLoop: true } })).toBe(true)
  expect(infiniteLoopFeatureEnabled({ features: { infiniteLoop: false } })).toBe(false)
  expect(infiniteLoopFeatureEnabled({ features: { imageGen: false } })).toBe(true)
})

test("collapse transcript is enabled by default and disables independently", () => {
  expect(collapseTranscriptFeatureEnabled({})).toBe(true)
  expect(collapseTranscriptFeatureEnabled({ features: { collapseTranscript: false } })).toBe(false)
  expect(collapseTranscriptFeatureEnabled({ features: { memories: false } })).toBe(true)
  expect(memoriesFeatureEnabled({ features: { collapseTranscript: false } })).toBe(true)
  // The nested option object configures the plugin; only the features map toggles it.
  expect(collapseTranscriptFeatureEnabled({ collapseTranscript: { enabled: false } })).toBe(true)
})

test("session record is enabled by default and disables independently", () => {
  expect(sessionRecordFeatureEnabled({})).toBe(true)
  expect(sessionRecordFeatureEnabled({ features: { sessionRecord: false } })).toBe(false)
  expect(sessionRecordFeatureEnabled({ features: { collapseTranscript: false } })).toBe(true)
  expect(collapseTranscriptFeatureEnabled({ features: { sessionRecord: false } })).toBe(true)
  expect(sessionRecordFeatureEnabled({ sessionRecord: { enabled: false } })).toBe(true)
})

test("ttft is enabled by default and disables independently", () => {
  expect(ttftFeatureEnabled({})).toBe(true)
  expect(ttftFeatureEnabled({ features: { ttft: false } })).toBe(false)
  expect(ttftFeatureEnabled({ features: { collapseTranscript: false } })).toBe(true)
  expect(ttftFeatureEnabled({ ttft: { enabled: false } })).toBe(true)
})

test("every child receives exactly its own options, including unknown nested fields", () => {
  const names: ChildPlugin[] = ["recommendedOpencodeConfig", "sendMessageAcrossSessions", "imageGen", "notepad", "showImg", "opencodeGoUsage", "promptSearch", "sensitiveEncrypt", "sensitiveProtection", "sessionSearch", "nonBlocking", "infiniteLoop", "delayedQueue", "retry", "recall", "memories", "collapseTranscript", "sessionRecord", "cmuxNotify", "ttft"]
  const options = Object.freeze({
    features: Object.freeze({ imageGen: false }), model: "legacy-model", keybind: "legacy-key", maxPrompts: 99, sessionSearchKeybind: "legacy-search-key",
    ...Object.fromEntries(names.map((name) => [name, Object.freeze({ marker: name, future: { values: [1, 2] } })])),
  })
  const context = Object.freeze({ options, client: {} })
  for (const name of names) {
    const child = childContext(context, name)
    expect(child).not.toBe(context)
    expect(child.options === (options as Record<string, unknown>)[name]).toBe(true)
    expect(child.client).toBe(context.client)
    expect(child.options).not.toHaveProperty("features")
    expect(child.options).not.toHaveProperty("model")
  }
  expect(context.options).toBe(options)
})

test("missing or non-object child options never fall back to shared flat options", () => {
  for (const value of [undefined, null, false, "bad", 7, []]) {
    const context = { options: { keybind: "f12", sessionSearchKeybind: "f11", model: "flat", sessionSearch: value } }
    expect(childContext(context, "sessionSearch").options).toEqual({})
  }
  const context = { options: {} }
  const first = childContext(context, "imageGen")
  expect(first.options).not.toBe(childContext(context, "showImg").options)
})

test("scoping options preserves live host getters and does not change sibling contexts", () => {
  let theme = "dark"
  const context = { options: { promptSearch: { keybind: "f12" }, sessionSearch: { keybind: "f11" } }, get theme() { return theme } }
  const prompts = childContext(context, "promptSearch")
  const sessions = childContext(context, "sessionSearch")
  theme = "light"
  expect(prompts.theme).toBe("light")
  expect(sessions.theme).toBe("light")
  expect(prompts.options).toBe(context.options.promptSearch)
  expect(sessions.options).toBe(context.options.sessionSearch)
})

test("feature gates win over child options and remain independent", () => {
  const options = {
    features: { imageGen: false, showImg: false, opencodeGoUsage: false, promptSearch: false, sensitiveEncrypt: false, sensitiveProtection: false, sessionSearch: false, sendMessageAcrossSessions: false, recommendedOpencodeConfig: false, notepad: false, nonBlocking: false, retry: false },
    recommendedOpencodeConfig: { enabled: true }, imageGen: { enabled: true }, sessionSearch: { keybind: "f11" },
  }
  expect(recommendedConfigFeatureOption(options)).toBe(false)
  for (const enabled of [imageGenFeatureEnabled, notepadFeatureEnabled, showImgFeatureEnabled, promptSearchFeatureEnabled, sessionSearchFeatureEnabled, sendMessageAcrossSessionsFeatureEnabled, nonBlockingFeatureEnabled, retryFeatureEnabled]) {
    expect(enabled(options)).toBe(false)
    expect(enabled({})).toBe(true)
  }
  expect(opencodeGoUsageFeatureEnabled(options)).toBe(false)
  expect(opencodeGoUsageFeatureEnabled({})).toBe(false)
  expect(sensitiveEncryptFeatureEnabled(options)).toBe(false)
  expect(sensitiveEncryptFeatureEnabled({})).toBe(true)
  expect(sensitiveProtectionFeatureEnabled(options)).toBe(false)
  expect(sensitiveProtectionFeatureEnabled({})).toBe(true)
})

test("god is opt-in and can be disabled independently", () => {
  expect(godFeatureEnabled({})).toBe(false)
  expect(godFeatureEnabled({ features: { god: true } })).toBe(true)
  expect(godFeatureEnabled({ god: { models: {} } })).toBe(true)
  expect(godFeatureEnabled({ god: {}, features: { god: false } })).toBe(false)
  expect(godFeatureEnabled({ features: { god: "true" } })).toBe(false)
  expect(godFeatureEnabled({ god: {}, features: { imageGen: false } })).toBe(true)
})

test("non-blocking is independently enabled and does not affect sibling features", () => {
  expect(nonBlockingFeatureEnabled({})).toBe(true)
  expect(nonBlockingFeatureEnabled({ features: { nonBlocking: false } })).toBe(false)
  expect(nonBlockingFeatureEnabled({ features: { sessionSearch: false, showImg: false } })).toBe(true)
  expect(sessionSearchFeatureEnabled({ features: { nonBlocking: false } })).toBe(true)
})

test("retry is enabled by default and can be disabled independently", () => {
  expect(retryFeatureEnabled({})).toBe(true)
  expect(retryFeatureEnabled({ features: { retry: true } })).toBe(true)
  expect(retryFeatureEnabled({ features: { retry: false } })).toBe(false)
  expect(retryFeatureEnabled({ features: { imageGen: false, showImg: false } })).toBe(true)
})

test("show_img_to_user can be enabled and disabled independently of image generation and prompt search", () => {
  expect(showImgFeatureEnabled({})).toBe(true)
  expect(showImgFeatureEnabled({ features: { showImg: false } })).toBe(false)
  expect(showImgFeatureEnabled({ features: { imageGen: false, promptSearch: false } })).toBe(true)
})

test("OpenCode Go usage is opt-in and does not affect sibling features", () => {
  // The built-in /usage command already shows the active account's Go allowance, so it is off by default.
  expect(opencodeGoUsageFeatureEnabled({})).toBe(false)
  expect(opencodeGoUsageFeatureEnabled({ features: { opencodeGoUsage: false } })).toBe(false)
  expect(opencodeGoUsageFeatureEnabled({ features: { opencodeGoUsage: true } })).toBe(true)
  expect(opencodeGoUsageFeatureEnabled({ opencodeGoUsage: { keybind: "f12" } })).toBe(true)
  expect(opencodeGoUsageFeatureEnabled({ opencodeGoUsage: {}, features: { opencodeGoUsage: false } })).toBe(false)
  expect(opencodeGoUsageFeatureEnabled({ features: { opencodeGoUsage: "true" } })).toBe(false)
  expect(opencodeGoUsageFeatureEnabled({ opencodeGoUsage: "bad" })).toBe(false)
  expect(opencodeGoUsageFeatureEnabled({ features: { showImg: false, notepad: false } })).toBe(false)
  expect(showImgFeatureEnabled({ features: { opencodeGoUsage: true } })).toBe(true)
})

test("session cost is on by default and independent of the Go usage dialog", () => {
  expect(sessionCostFeatureEnabled({})).toBe(true)
  expect(sessionCostFeatureEnabled({ features: { sessionCost: false } })).toBe(false)
  expect(sessionCostFeatureEnabled({ features: { opencodeGoUsage: false } })).toBe(true)
  expect(sessionCostFeatureEnabled({ opencodeGoUsage: { sessionCost: false } })).toBe(false)
  const context = { options: { features: { opencodeGoUsage: false, sessionCost: true }, opencodeGoUsage: { keybind: "f12" } } }
  const child = opencodeGoUsageChildContext(context)
  expect(child.options.features).toMatchObject({ opencodeGoUsage: false, sessionCost: true })
  expect(child.options.keybind).toBe("f12")
})

test("cmux notify is enabled by default and disables independently", () => {
  expect(cmuxNotifyFeatureEnabled({})).toBe(true)
  expect(cmuxNotifyFeatureEnabled({ features: { cmuxNotify: false } })).toBe(false)
  expect(cmuxNotifyFeatureEnabled({ features: { cmuxNotify: true } })).toBe(true)
  expect(cmuxNotifyFeatureEnabled({ features: { sessionRecord: false } })).toBe(true)
  expect(cmuxNotifyFeatureEnabled({ cmuxNotify: { enabled: false } })).toBe(true)
})
