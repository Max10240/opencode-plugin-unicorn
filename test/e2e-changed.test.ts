import { expect, test } from "bun:test"
import path from "node:path"
import { selectE2eSuites, SHARED_PREFIXES } from "../scripts/e2e-changed.mjs"

const packageAt = (name: string) => ({
  directory: path.join(process.cwd(), "packages", name),
  manifest: { name: `@max10240/${name}` },
})
const packages = [packageAt("opencode-plugin-recall"), packageAt("opencode-plugin-memories")]
const files = [
  "packages/opencode-plugin-recall/test/e2e.test.ts",
  "packages/opencode-plugin-memories/test/e2e.test.ts",
  "test/multi-session-e2e.test.ts",
]

test("a plugin-only change selects just that plugin's E2E suite", () => {
  const result = selectE2eSuites({
    changed: new Set(["packages/opencode-plugin-recall/src/index.ts"]),
    packages,
    e2eFiles: files,
  })
  expect(result.sharedChanged).toBe(false)
  // Root-level suites (multi-session) cover all plugins and are always included.
  expect(result.selected).toEqual([
    "packages/opencode-plugin-recall/test/e2e.test.ts",
    "test/multi-session-e2e.test.ts",
  ])
})

test("a sub-plugin change also selects dependents that assemble it (unicorn)", () => {
  const unicorn = {
    directory: path.join(process.cwd(), "packages", "opencode-plugin-unicorn"),
    manifest: {
      name: "@max10240/opencode-plugin-unicorn",
      dependencies: { "@max10240/opencode-plugin-recall": "1.0.0" },
    },
  }
  const result = selectE2eSuites({
    changed: new Set(["packages/opencode-plugin-recall/src/index.ts"]),
    packages: [...packages, unicorn],
    e2eFiles: [...files, "packages/opencode-plugin-unicorn/test/e2e.test.ts"],
  })
  expect(result.owners.has("@max10240/opencode-plugin-unicorn")).toBe(true)
  expect(result.selected).toEqual([
    "packages/opencode-plugin-recall/test/e2e.test.ts",
    "test/multi-session-e2e.test.ts",
    "packages/opencode-plugin-unicorn/test/e2e.test.ts",
  ])
})

test("a shared infrastructure change selects every E2E suite", () => {
  const result = selectE2eSuites({
    changed: new Set(["scripts/workflow.mjs"]),
    packages,
    e2eFiles: files,
  })
  expect(result.sharedChanged).toBe(true)
  expect(result.selected).toEqual(files)
})

test("a root-level test change selects every E2E suite", () => {
  const result = selectE2eSuites({
    changed: new Set(["test/warm-tui-e2e.test.ts"]),
    packages,
    e2eFiles: files,
  })
  expect(result.selected).toEqual(files)
})

test("no change (explicit --all) selects every E2E suite", () => {
  const result = selectE2eSuites({ changed: null, packages, e2eFiles: files })
  expect(result.sharedChanged).toBe(true)
  expect(result.selected).toEqual(files)
})

test("shared E2E helper changes select every suite, not just the helper's package", () => {
  // These helpers are imported by ~30 suites; changing one affects all of them.
  for (const file of [
    "packages/opencode-plugin-show-img/test/e2e-utils.ts",
    "packages/opencode-plugin-unicorn/test/e2e-utils.ts",
    "test/fixtures/conversation.ts",
    "scripts/workflow.mjs",
  ]) {
    const result = selectE2eSuites({ changed: new Set([file]), packages, e2eFiles: files })
    expect(result.sharedChanged).toBe(true)
    expect(result.selected).toEqual(files)
  }
})

test("SHARED_PREFIXES lists every shared helper, and no plugin source package", () => {
  expect(SHARED_PREFIXES).toContain("packages/opencode-plugin-show-img/test/e2e-utils.ts")
  expect(SHARED_PREFIXES).toContain("packages/opencode-plugin-unicorn/test/e2e-utils.ts")
  expect(SHARED_PREFIXES.some((prefix) => prefix.startsWith("packages/opencode-plugin-recall/src"))).toBe(false)
})

test("a staged-only source change is detected by diffing against HEAD", () => {
  // Guards the `git diff --name-only HEAD` choice: plain `git diff --name-only` omits staged files.
  const { spawnSync } = require("node:child_process") as typeof import("node:child_process")
  const root = process.cwd()
  const staged = spawnSync("git", ["diff", "--name-only", "--cached"], { cwd: root, encoding: "utf8" }).stdout.trim()
  const all = spawnSync("git", ["diff", "--name-only", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim()
  for (const file of staged.split("\n").filter(Boolean)) {
    expect(all.split("\n")).toContain(file)
  }
})
