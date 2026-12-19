import { expect, test } from "bun:test"
import { cmuxBinary, isBusy, isNotificationMuted, ownsSession, resolveCmuxTarget, sessionSubtitle } from "../src/session.js"

test("resolves the workspace from the environment", () => {
  expect(resolveCmuxTarget({ target: "workspace" }, { CMUX_WORKSPACE_ID: "w1", CMUX_SURFACE_ID: "s1" })).toEqual({
    workspace: "w1",
  })
})

test("resolves the surface target when requested", () => {
  expect(resolveCmuxTarget({ target: "surface" }, { CMUX_WORKSPACE_ID: "w1", CMUX_SURFACE_ID: "s1" })).toEqual({
    workspace: "w1",
    surface: "s1",
  })
})

test("falls back to a workspace-only target when no surface is available", () => {
  expect(resolveCmuxTarget({ target: "surface" }, { CMUX_WORKSPACE_ID: "w1" })).toEqual({ workspace: "w1" })
})

test("returns undefined outside cmux", () => {
  expect(resolveCmuxTarget({ target: "workspace" }, {})).toBeUndefined()
  expect(resolveCmuxTarget({ target: "workspace" }, { CMUX_WORKSPACE_ID: "   " })).toBeUndefined()
})

test("only the instance at the session's directory owns it", () => {
  const location = { directory: "/repo", workspaceID: "workspace-1" }
  expect(ownsSession(location, { location: { directory: "/repo", workspaceID: "workspace-1" } })).toBe(true)
  expect(ownsSession(location, { location: { directory: "/repo/child", workspaceID: "workspace-1" } })).toBe(false)
  expect(ownsSession(location, { location: { directory: "/repo", workspaceID: "workspace-2" } })).toBe(false)
  expect(ownsSession(location, { location: { directory: "/repo" } })).toBe(true)
  expect(ownsSession(location, { location: {} })).toBe(false)
  expect(ownsSession(location, undefined)).toBe(false)
})

test("a session subtitle prefers the session title and falls back to the folder", () => {
  expect(sessionSubtitle({ title: "Fix the tests", location: { directory: "/repo" } })).toBe("Fix the tests")
  expect(sessionSubtitle({ location: { directory: "/work/tree" } })).toBe("tree")
  expect(sessionSubtitle({ title: "  ", location: { directory: "/work/tree" } })).toBe("tree")
  expect(sessionSubtitle({})).toBe("OpenCode")
})

test("only sessions explicitly muted in metadata are notification-muted", () => {
  expect(isNotificationMuted({ metadata: { cmuxNotify: "muted" } })).toBe(true)
  expect(isNotificationMuted({ metadata: { cmuxNotify: "other" } })).toBe(false)
  expect(isNotificationMuted({ metadata: {} })).toBe(false)
  expect(isNotificationMuted({})).toBe(false)
  expect(isNotificationMuted(undefined)).toBe(false)
  expect(isNotificationMuted(null)).toBe(false)
})

test("busy compares the last busy and idle timestamps", () => {
  expect(isBusy({ time: { busy: 2, idle: 1 } })).toBe(true)
  expect(isBusy({ time: { busy: 1, idle: 2 } })).toBe(false)
  expect(isBusy({ time: { busy: 1 } })).toBe(true)
  expect(isBusy({ time: {} })).toBe(false)
  expect(isBusy(undefined)).toBe(false)
})


test("uses the bundled cmux CLI when the server PATH lacks it", () => {
  expect(cmuxBinary("cmux", { CMUX_BUNDLED_CLI_PATH: "/Applications/cmux.app/bin/cmux" })).toBe(
    "/Applications/cmux.app/bin/cmux",
  )
  expect(cmuxBinary("cmux", {})).toBe("cmux")
  expect(cmuxBinary("/custom/cmux", { CMUX_BUNDLED_CLI_PATH: "/ignored" })).toBe("/custom/cmux")
})
