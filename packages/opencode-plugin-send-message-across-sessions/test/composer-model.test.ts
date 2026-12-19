import { expect, test } from "bun:test"
import {
  buildDirectoryCatalog,
  buildModelOptions,
  buildTargetSessionTemplate,
  filterSessions,
  fuzzyScore,
  modelKey,
  recentDirectories,
  searchDirectories,
  searchModels,
} from "../src/composer-model.js"

const sessions = [
  { id: "ses_a", title: "Fix auth flow", directory: "/work/web", status: "idle" as const, createdAt: 1, updatedAt: 100 },
  { id: "ses_b", title: "Billing API", directory: "/work/api", status: "running" as const, createdAt: 2, updatedAt: 300 },
  { id: "ses_c", title: "Auth docs", directory: "/work/api", status: "idle" as const, createdAt: 3, updatedAt: 200 },
  { id: "ses_d", title: "Legacy billing", directory: "/work/old-billing", status: "idle" as const, createdAt: 4, updatedAt: 50 },
]

test("filters by title, directory, and id while keeping newest update first", () => {
  expect(filterSessions(sessions, "").map((item) => item.id)).toEqual(["ses_b", "ses_c", "ses_a", "ses_d"])
  expect(filterSessions(sessions, "auth").map((item) => item.id)).toEqual(["ses_c", "ses_a"])
  expect(filterSessions(sessions, "work/api").map((item) => item.id)).toEqual(["ses_b", "ses_c"])
  expect(filterSessions(sessions, "ses_d").map((item) => item.id)).toEqual(["ses_d"])
  expect(filterSessions(sessions, "auth web").map((item) => item.id)).toEqual(["ses_a"])
  expect(filterSessions(sessions, "missing")).toEqual([])
})

test("builds recent distinct directories with the current directory pinned first", () => {
  const catalog = buildDirectoryCatalog(sessions, "/work/current-not-in-history")
  expect(catalog.map((entry) => entry.directory)).toEqual([
    "/work/api",
    "/work/web",
    "/work/old-billing",
    "/work/current-not-in-history",
  ])
  const api = catalog.find((entry) => entry.directory === "/work/api")!
  expect(api.sessionCount).toBe(2)
  expect(api.latestTitle).toBe("Billing API")
  const recent = recentDirectories(catalog, ["/work/current-not-in-history", "/work/old-billing"], 3)
  expect(recent.map((entry) => entry.directory)).toEqual([
    "/work/current-not-in-history",
    "/work/old-billing",
    "/work/api",
  ])
})

test("caps recent directories at ten distinct entries including pinned current/selected", () => {
  const many = Array.from({ length: 20 }, (_, index) => ({
    id: `ses_${index}`,
    title: `Session ${index}`,
    directory: `/work/dir-${index}`,
    status: "idle" as const,
    createdAt: index,
    updatedAt: index * 10,
  }))
  const catalog = buildDirectoryCatalog(many, "/work/dir-0")
  const recent = recentDirectories(catalog, ["/work/dir-0", "/work/dir-5"], 10)
  expect(recent).toHaveLength(10)
  expect(recent.slice(0, 2).map((entry) => entry.directory)).toEqual(["/work/dir-0", "/work/dir-5"])
  expect(new Set(recent.map((entry) => entry.directory)).size).toBe(10)
  expect(recent.some((entry) => entry.directory === "/work/dir-1")).toBe(false)
})

test("searches every historical directory by path or by a conversation title", () => {
  const catalog = buildDirectoryCatalog(sessions, "/work/current")
  expect(searchDirectories(catalog, "").length).toBe(0)
  expect(searchDirectories(catalog, "billing").map((entry) => entry.directory)).toEqual([
    "/work/old-billing",
    "/work/api",
  ])
  expect(searchDirectories(catalog, "auth").map((entry) => entry.directory)).toEqual([
    "/work/api",
    "/work/web",
  ])
  expect(searchDirectories(catalog, "legacy docs").map((entry) => entry.directory)).toEqual([])
  expect(searchDirectories(catalog, "work old").map((entry) => entry.directory)).toEqual(["/work/old-billing"])
})

test("aligns model ordering, excludes deprecated models, and searches model/provider names", () => {
  const options = buildModelOptions(
    [
      { id: "old", providerID: "anthropic", name: "Old Claude", status: "deprecated" },
      { id: "sonnet", providerID: "anthropic", name: "Claude Sonnet", cost: [{ input: 1 }] },
      { id: "haiku", providerID: "anthropic", name: "Claude Haiku", cost: [{ input: 1 }] },
      { id: "free-opencode", providerID: "opencode", name: "Coder Free", cost: [{ input: 0 }] },
      { id: "go", providerID: "opencode-go", name: "Go Model", cost: [{ input: 1 }] },
      { id: "gpt", providerID: "openai", name: "GPT Sonnet", cost: [{ input: 1 }] },
    ],
    [
      { id: "anthropic", name: "Anthropic" },
      { id: "openai", name: "OpenAI" },
      { id: "opencode", name: "OpenCode" },
      { id: "opencode-go", name: "OpenCode Go" },
    ],
  )
  expect(options.map((option) => option.key)).toEqual([
    "opencode-go/go",
    "opencode/free-opencode",
    "anthropic/haiku",
    "anthropic/sonnet",
    "openai/gpt",
  ])
  expect(options.some((option) => option.key === "anthropic/old")).toBe(false)
  expect(options[0]?.providerName).toBe("OpenCode Go")
  expect(searchModels(options, "sonnet").map((option) => option.key)).toEqual(["anthropic/sonnet", "openai/gpt"])
  expect(searchModels(options, "anthropic son").map((option) => option.key)).toEqual(["anthropic/sonnet"])
  expect(searchModels(options, "coder free").map((option) => option.key)).toEqual(["opencode/free-opencode"])
  expect(searchModels(options, "zzz")).toEqual([])
  expect(modelKey("openai", "gpt")).toBe("openai/gpt")
  expect(fuzzyScore("Claude Sonnet", "csn")).toBeDefined()
  expect(fuzzyScore("Claude Sonnet", "zzz")).toBeUndefined()
})

test("builds the exact target-session template with IDs on one line and room to edit", () => {
  expect(buildTargetSessionTemplate(["ses_b"])).toBe("Target Session ID(s): ses_b\n---\n")
  expect(buildTargetSessionTemplate(["ses_new_1", "ses_b", "ses_a"])).toBe(
    "Target Session ID(s): ses_new_1, ses_b, ses_a\n---\n",
  )
})
