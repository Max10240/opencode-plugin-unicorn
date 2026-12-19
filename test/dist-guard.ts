import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Fail fast when a workspace package dist is older than its sources.
 * Cross-package imports and the OpenCode server load dist, so a stale build
 * silently tests old code. Run bun run build at the repository root to refresh.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const packagesDir = path.join(root, "packages")
const ignored = new Set(["node_modules", "dist", "coverage", "test", ".turbo"])

function newestMtime(directory) {
  let newest = 0
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ignored.has(entry.name)) continue
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(file)
      else if (entry.isFile()) newest = Math.max(newest, statSync(file).mtimeMs)
    }
  }
  const src = path.join(directory, "src")
  if (existsSync(src)) visit(src)
  for (const name of ["index.ts", "tui.ts", "tui.tsx", "build.mjs", "package.json"]) {
    const file = path.join(directory, name)
    if (existsSync(file)) newest = Math.max(newest, statSync(file).mtimeMs)
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith("tsconfig") && entry.name.endsWith(".json")) {
      newest = Math.max(newest, statSync(path.join(directory, entry.name)).mtimeMs)
    }
  }
  return newest
}

function oldestDistMtime(directory) {
  let oldest = Number.POSITIVE_INFINITY
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(file)
      else if (entry.isFile() && entry.name.endsWith(".js")) oldest = Math.min(oldest, statSync(file).mtimeMs)
    }
  }
  visit(directory)
  return oldest
}

const stale = []
for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const directory = path.join(packagesDir, entry.name)
  const dist = path.join(directory, "dist")
  if (!existsSync(dist)) {
    stale.push(entry.name + " (dist missing)")
    continue
  }
  if (newestMtime(directory) > oldestDistMtime(dist)) stale.push(entry.name)
}
if (stale.length > 0) {
  throw new Error(
    "Stale/missing build output for: " + stale.join(", ") +
    ". Cross-package imports and test servers load dist, not src. Run bun run build at the repository root first.",
  )
}
