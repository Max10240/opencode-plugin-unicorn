import { expect, test } from "bun:test"
import { OFFICIAL_CROSS_SESSION_TOOL_IDS, normalizeToolID, resolveDisabledTools } from "../src/tool-policy.js"

test("defaults to disabling only official overlapping cross-session tools", () => {
  expect(resolveDisabledTools(undefined)).toEqual([...OFFICIAL_CROSS_SESSION_TOOL_IDS])
  expect(resolveDisabledTools({})).toEqual(["opencode_session_create", "opencode_session_prompt"])
  expect(resolveDisabledTools({ disableOfficialCrossSessionTools: true })).toEqual(["opencode_session_create", "opencode_session_prompt"])
  expect(resolveDisabledTools({ disableOfficialCrossSessionTools: false })).toEqual([])
})

test("accepts additional effective tool IDs, normalizes qualified names, and never removes its own tools", () => {
  expect(resolveDisabledTools({
    disableOfficialCrossSessionTools: false,
    disabledTools: ["opencode.session.search", "mcp__server__tool", "send_message_across_sessions", "list_online_sessions"],
  })).toEqual(["opencode_session_search", "mcp__server__tool"])
  expect(resolveDisabledTools({ disabledTools: ["opencode_session_prompt", "opencode_session_prompt"] })).toEqual([
    "opencode_session_create",
    "opencode_session_prompt",
  ])
  expect(resolveDisabledTools({ disabledTools: "not-an-array" })).toEqual(["opencode_session_create", "opencode_session_prompt"])
  expect(normalizeToolID("  vendor.plugin/tool name  ")).toBe("vendor_plugin_tool_name")
})
