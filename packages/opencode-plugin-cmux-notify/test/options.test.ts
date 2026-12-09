import { expect, test } from "bun:test"
import {
  DEFAULT_RECHECK_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_RECHECK_MS,
  MIN_RECHECK_MS,
  WAIT_KINDS,
  cmuxNotifyEnabled,
  parseCmuxNotifyOptions,
} from "../src/options.js"

test("uses safe defaults", () => {
  const options = parseCmuxNotifyOptions()
  expect(options.enabled).toBe(true)
  expect(options.notifyOnSuccess).toBe(true)
  expect(options.notifyOnFailure).toBe(true)
  expect(options.notifyOnInterrupt).toBe(true)
  expect(options.interruptReasons).toEqual(["user", "superseded", "inactivity"])
  expect(options.waitForBackground).toBe(true)
  expect(options.waitKinds).toEqual(WAIT_KINDS)
  expect(options.waitDescendants).toBe(true)
  expect(options.recheckMs).toBe(DEFAULT_RECHECK_MS)
  expect(options.title).toBe("OpenCode")
  expect(options.target).toBe("workspace")
  expect(options.desktop).toBe(true)
  expect(options.notifySubagents).toBe(false)
  expect(options.includeError).toBe(true)
  expect(options.includeSessionTitle).toBe(true)
  expect(options.workspace).toBeUndefined()
  expect(options.surface).toBeUndefined()
  expect(options.binary).toBe("cmux")
  expect(options.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
})

test("the feature switch disables the plugin", () => {
  expect(cmuxNotifyEnabled({ features: { cmuxNotify: false } })).toBe(false)
  expect(cmuxNotifyEnabled({ enabled: false })).toBe(false)
  expect(cmuxNotifyEnabled({ features: { cmuxNotify: true } })).toBe(true)
  expect(cmuxNotifyEnabled({})).toBe(true)
})

test("parses overrides", () => {
  const options = parseCmuxNotifyOptions({
    notifyOnSuccess: false,
    notifyOnFailure: false,
    notifyOnInterrupt: false,
    interruptReasons: ["shutdown"],
    waitForBackground: false,
    waitKinds: ["shell", "subagent", "shell"],
    waitDescendants: false,
    recheckMs: 2_000,
    title: "  My OpenCode  ",
    target: "surface",
    desktop: false,
    notifySubagents: true,
    includeError: false,
    includeSessionTitle: false,
    workspace: " workspace-1 ",
    surface: " surface-1 ",
    binary: " /opt/cmux ",
    timeoutMs: 3_000,
  })
  expect(options.notifyOnSuccess).toBe(false)
  expect(options.notifyOnFailure).toBe(false)
  expect(options.notifyOnInterrupt).toBe(false)
  expect(options.interruptReasons).toEqual(["shutdown"])
  expect(options.waitForBackground).toBe(false)
  expect(options.waitKinds).toEqual(["shell", "subagent"])
  expect(options.waitDescendants).toBe(false)
  expect(options.recheckMs).toBe(2_000)
  expect(options.title).toBe("My OpenCode")
  expect(options.target).toBe("surface")
  expect(options.desktop).toBe(false)
  expect(options.notifySubagents).toBe(true)
  expect(options.includeError).toBe(false)
  expect(options.includeSessionTitle).toBe(false)
  expect(options.workspace).toBe("workspace-1")
  expect(options.surface).toBe("surface-1")
  expect(options.binary).toBe("/opt/cmux")
  expect(options.timeoutMs).toBe(3_000)
})

test("rejects invalid values", () => {
  expect(() => parseCmuxNotifyOptions({ recheckMs: MIN_RECHECK_MS - 1 })).toThrow()
  expect(() => parseCmuxNotifyOptions({ recheckMs: MAX_RECHECK_MS + 1 })).toThrow()
  expect(() => parseCmuxNotifyOptions({ recheckMs: 1.5 })).toThrow()
  expect(() => parseCmuxNotifyOptions({ waitKinds: ["unknown"] })).toThrow()
  expect(() => parseCmuxNotifyOptions({ interruptReasons: ["unknown"] })).toThrow()
  expect(() => parseCmuxNotifyOptions({ target: "window" })).toThrow()
  expect(() => parseCmuxNotifyOptions({ title: " " })).toThrow()
  expect(() => parseCmuxNotifyOptions({ workspace: "" })).toThrow()
  expect(() => parseCmuxNotifyOptions({ notifyOnSuccess: "yes" })).toThrow()
})
