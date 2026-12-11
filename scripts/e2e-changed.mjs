import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { testSuites } from "./workflow.mjs"
import { workspacePackages } from "./workspace.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
// `selectE2eSuites` is imported by unit tests; only run the CLI flow when invoked as a script.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
const args = isMain ? process.argv.slice(2) : []
const flag = (name, fallback) => {
  const value = args.find((arg) => arg.startsWith(`--${name}=`))
  if (value) return value.slice(name.length + 3)
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : fallback
}
const base = flag("base", "main")
const all = args.includes("--all")

function git(...argv) {
  const result = spawnSync("git", [...argv], { cwd: root, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${argv.join(" ")} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/** Files changed between `base` and the working tree (committed + staged + unstaged). */
function changedFiles() {
  const files = new Set()
  for (const line of git("diff", "--name-only", `${base}...HEAD`).split("\n")) if (line) files.add(line)
  // `git diff --name-only` misses staged changes; `HEAD` covers staged + unstaged together.
  for (const line of git("diff", "--name-only", "HEAD").split("\n")) if (line) files.add(line)
  for (const line of git("ls-files", "--others", "--exclude-standard").split("\n")) if (line) files.add(line)
  return files
}

/** A changed file belongs to the workspace package whose directory is its longest prefix. */
function ownerOf(file, packages) {
  let best
  for (const item of packages) {
    const prefix = path.relative(root, item.directory).split(path.sep).join("/") + "/"
    if (file.startsWith(prefix) && (!best || prefix.length > best.length)) best = { name: item.manifest.name, prefix }
  }
  return best?.name
}

/**
 * Files whose change can affect every plugin's E2E. These are the shared test helpers imported by
 * ~30 suites, the workflow scripts, and workspace-level manifests. A plugin-only change must NOT
 * be listed here, or every edit would run the whole E2E set and defeat the differential gate.
 */
export const SHARED_PREFIXES = [
  "scripts/",
  "test/fixtures/",
  "test/tui-support.ts",
  "test/workflow.test.ts",
  "test/workflow.mjs",
  "test/e2e-changed.test.ts",
  "package.json",
  "bun.lock",
  // Shared E2E helpers imported by nearly every suite.
  "packages/opencode-plugin-show-img/test/e2e-utils.ts",
  "packages/opencode-plugin-unicorn/test/e2e-utils.ts",
]

/** Pure selection logic, exported so a unit test can verify it without spawning servers. */
export function selectE2eSuites({ changed, packages, e2eFiles, base = "" }) {
  const sharedPrefixes = SHARED_PREFIXES
  const sharedChanged = !changed || [...changed].some((file) => sharedPrefixes.some((prefix) => file.startsWith(prefix)))
  const owners = new Set()
  if (!sharedChanged && changed) {
    for (const file of changed) {
      const owner = ownerOf(file, packages)
      if (owner) owners.add(owner)
      if (file.startsWith("test/") && !file.startsWith("test/fixtures/")) owners.add("test")
    }
    // A dependent rebuilds/reloads its workspace dependencies: unicorn assembles every
    // sub-plugin, so a sub-plugin change must also run the dependent's E2E, not just its own.
    const dependents = new Map()
    for (const item of packages) {
      for (const dependency of Object.keys({ ...item.manifest.dependencies, ...item.manifest.optionalDependencies })) {
        const list = dependents.get(dependency) ?? new Set()
        list.add(item.manifest.name)
        dependents.set(dependency, list)
      }
    }
    const queue = [...owners].filter((owner) => owner !== "test")
    while (queue.length) {
      const current = queue.pop()
      for (const dependent of dependents.get(current) ?? []) {
        if (!owners.has(dependent)) {
          owners.add(dependent)
          queue.push(dependent)
        }
      }
    }
  }
  const selected = e2eFiles.filter((file) => {
    if (sharedChanged || owners.has("test")) return true
    const name = path.relative(root, file).split(path.sep).join("/")
    const owner = ownerOf(name, packages)
    return owner ? owners.has(owner) : true
  })
  return { selected, sharedChanged, owners, base }
}

if (isMain) {
  const packages = await workspacePackages(root)
  const suites = await testSuites(root)
  const e2eFiles = suites.e2e.flat()
  const changed = all ? null : changedFiles()

  const selection = selectE2eSuites({ changed, packages, e2eFiles, base })
  const { selected, sharedChanged, owners } = selection

  if (selected.length === 0) {
    console.log("[e2e-changed] no E2E suites selected")
  } else {
    console.log(`[e2e-changed] base=${base} shared=${sharedChanged} owners=${[...owners].join(",") || "all"}`)
    console.log(`[e2e-changed] running ${selected.length} suite(s)`)
    // Delegate to the in-process workflow mode so the exact same build lease, budget, per-file
    // concurrency and priority policy as `test:e2e` are used for the selected suites.
    const { executeWorkflow } = await import("./workflow.mjs")
    try {
      await executeWorkflow("e2e-changed", { root, e2eFilter: selected })
      console.log("[e2e-changed] all selected suites passed")
    } catch (error) {
      console.error(`[e2e-changed] selected suites failed: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  }
}
