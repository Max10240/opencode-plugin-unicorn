import { expect, test } from "bun:test"
import { buildCmuxNotifyArgs, clean, isWorkspaceDisplayed, notifyCmux, parseCmuxCurrent, parseSelectedWorkspaces, resolveCmuxSessionTarget } from "../src/cmux.js"

test("builds a workspace-level notification", () => {
  expect(
    buildCmuxNotifyArgs({
      title: "OpenCode",
      subtitle: "Fix the tests",
      body: "Task completed",
      workspace: "workspace-1",
      desktop: false,
    }),
  ).toEqual([
    "notify",
    "--title",
    "OpenCode",
    "--subtitle",
    "Fix the tests",
    "--body",
    "Task completed",
    "--workspace",
    "workspace-1",
    "--desktop",
    "false",
  ])
})

test("adds an explicit surface and omits an empty subtitle", () => {
  expect(
    buildCmuxNotifyArgs({
      title: "OpenCode",
      subtitle: "   ",
      body: "Execution failed: boom",
      workspace: "workspace-1",
      surface: "surface-1",
      desktop: true,
    }),
  ).toEqual([
    "notify",
    "--title",
    "OpenCode",
    "--body",
    "Execution failed: boom",
    "--workspace",
    "workspace-1",
    "--surface",
    "surface-1",
    "--desktop",
    "true",
  ])
})

test("strips terminal escapes, control characters, and caps length", () => {
  expect(clean("\u001b[31mred\u001b[0m\nline\u0000", 100)).toBe("red line")
  expect(clean("x".repeat(100), 10)).toBe("xxxxxxxxx…")
})

test("returns the runner result and reports failures", async () => {
  const result = await notifyCmux(
    {
      binary: "cmux",
      title: "OpenCode",
      body: "Task completed",
      workspace: "workspace-1",
      desktop: true,
      timeoutMs: 1_000,
      env: {},
    },
    async (_binary, args) => ({ code: args.includes("--workspace") ? 0 : 2, stderr: "bad args" }),
  )
  expect(result?.code).toBe(0)

  const failed = await notifyCmux(
    {
      binary: "cmux",
      title: "OpenCode",
      body: "Task completed",
      workspace: "workspace-1",
      desktop: true,
      timeoutMs: 1_000,
      env: {},
    },
    async () => ({ code: 1, stderr: "socket unavailable" }),
  )
  expect(failed).toEqual({ code: 1, stderr: "socket unavailable" })
})

test("a throwing runner becomes a failed result instead of an exception", async () => {
  const result = await notifyCmux(
    {
      binary: "cmux",
      title: "OpenCode",
      body: "Task completed",
      workspace: "workspace-1",
      desktop: true,
      timeoutMs: 1_000,
      env: {},
    },
    async () => {
      throw new Error("spawn failed")
    },
  )
  expect(result).toEqual({ code: -1, stderr: "spawn failed" })
})


const CURRENT = JSON.stringify({
  items: [
    {
      agents: [{ kind: "opencode", session_id: "ses_a" }],
      durable_surface_id: "surface-stable-a",
      projections: [{ workspace_id: "workspace-a", panel_id: "surface-a" }],
    },
    {
      agents: [{ kind: "opencode", session_id: "ses_b" }],
      cwd: "/repo",
    },
  ],
})

test("reads a session's workspace and pane from cmux current", () => {
  expect(parseCmuxCurrent(CURRENT, "ses_a")).toEqual({ workspace: "workspace-a", surface: "surface-a" })
  expect(parseCmuxCurrent(CURRENT, "ses_missing")).toBeUndefined()
  expect(parseCmuxCurrent("not json", "ses_a")).toBeUndefined()
})

test("falls back to the durable surface when the projection has no panel", () => {
  expect(
    parseCmuxCurrent(
      JSON.stringify({
        items: [
          {
            agents: [{ kind: "opencode", session_id: "ses_a" }],
            durable_surface_id: "surface-stable-a",
            projections: [{ workspace_id: "workspace-a" }],
          },
        ],
      }),
      "ses_a",
    ),
  ).toEqual({ workspace: "workspace-a", surface: "surface-stable-a" })
})

test("reads which workspaces cmux windows currently display", () => {
  const value = JSON.stringify([
    { id: "window-1", selected_workspace_id: "AAAA-1111", workspace_count: 2 },
    { id: "window-2", selected_workspace_id: "bbbb-2222", workspace_count: 1 },
    { id: "window-3", selected_workspace_id: null },
  ])
  expect(parseSelectedWorkspaces(value)).toEqual(["aaaa-1111", "bbbb-2222"])
  expect(parseSelectedWorkspaces("not json")).toBeUndefined()
  expect(parseSelectedWorkspaces("{}")).toBeUndefined()
})

test("reports whether a workspace is displayed and distinguishes query failure", async () => {
  const calls: unknown[] = []
  const runner = async (_binary: string, args: readonly string[], _timeout: number, _env: NodeJS.ProcessEnv) => {
    calls.push(args)
    if (args[0] !== "list-windows") return { code: 2, stdout: "" }
    return { code: 0, stdout: JSON.stringify([{ selected_workspace_id: "AAAA-1111" }]) }
  }
  expect(await isWorkspaceDisplayed({ binary: "cmux", workspace: "aaaa-1111", timeoutMs: 1_000 }, runner)).toBe(true)
  expect(await isWorkspaceDisplayed({ binary: "cmux", workspace: "other", timeoutMs: 1_000 }, runner)).toBe(false)
  expect(calls[0]).toEqual(["list-windows", "--json"])

  const failed = async () => ({ code: 1, stdout: "[]" })
  expect(await isWorkspaceDisplayed({ binary: "cmux", workspace: "aaaa-1111", timeoutMs: 1_000 }, failed)).toBeUndefined()
  const malformed = async () => ({ code: 0, stdout: "not json" })
  expect(await isWorkspaceDisplayed({ binary: "cmux", workspace: "aaaa-1111", timeoutMs: 1_000 }, malformed)).toBeUndefined()
  const thrown = async (): Promise<{ code: number; stdout: string }> => {
    throw new Error("socket unavailable")
  }
  expect(await isWorkspaceDisplayed({ binary: "cmux", workspace: "aaaa-1111", timeoutMs: 1_000 }, thrown)).toBeUndefined()
})

test("resolves a target through the current runner", async () => {
  const target = await resolveCmuxSessionTarget(
    { binary: "cmux", sessionID: "ses_a", timeoutMs: 1_000, env: {} },
    async (_binary, args) => ({ code: args[0] === "current" ? 0 : 2, stdout: CURRENT }),
  )
  expect(target).toEqual({ workspace: "workspace-a", surface: "surface-a" })

  const failed = await resolveCmuxSessionTarget(
    { binary: "cmux", sessionID: "ses_a", timeoutMs: 1_000, env: {} },
    async () => ({ code: 1, stdout: CURRENT }),
  )
  expect(failed).toBeUndefined()
})
