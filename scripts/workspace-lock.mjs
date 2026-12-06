import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

// One mutex for everything that mutates or reads the built workspace (build, packaged, E2E).
// Builds delete dist before rebuilding it, so an E2E run that overlaps a build can resolve a
// dependency while its dist directory is missing. Other sessions in the same checkout take the
// same lock, which keeps those reads and writes apart.
const LOCK_NAME = "unicorn-workspace.lock"
const STALE_MS = 30 * 60_000
const TIMEOUT_MS = 20 * 60_000
const POLL_MS = 250
const MISSING_OWNER_GRACE_MS = 5_000

function lockDirectory(root) {
  return path.join(root, "node_modules", ".cache", LOCK_NAME)
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

async function ownerOf(directory) {
  try {
    return JSON.parse(await readFile(path.join(directory, "owner.json"), "utf8"))
  } catch {
    return undefined
  }
}

let held = 0
let releaseShared

/**
 * Acquires the workspace lock. Nested calls in one process are re-entrant; the last release
 * removes the lock directory.
 */
export async function acquireWorkspaceLock({ root, label = "workspace", timeout = TIMEOUT_MS } = {}) {
  // The workflow holds the lock while it spawns package builds; those child processes must not
  // wait on their parent.
  if (process.env.UNICORN_WORKSPACE_LOCK === "held") return async () => {}
  if (held > 0) {
    held++
    return async () => release()
  }
  const directory = lockDirectory(root)
  await mkdir(path.dirname(directory), { recursive: true })
  const started = Date.now()
  let announced = false
  for (;;) {
    try {
      await mkdir(directory)
      const owner = { pid: process.pid, started: Date.now(), label }
      await writeFile(path.join(directory, "owner.json"), JSON.stringify(owner))
      held = 1
      let released = false
      releaseShared = async () => {
        if (released) return
        released = true
        const current = await ownerOf(directory)
        if (!current || current.pid === process.pid) await rm(directory, { recursive: true, force: true })
      }
      return releaseShared
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      const owner = await ownerOf(directory)
      const age = typeof owner?.started === "number" ? Date.now() - owner.started : undefined
      const stale = owner
        ? age > STALE_MS || !isAlive(owner.pid)
        : age === undefined && Date.now() - started > MISSING_OWNER_GRACE_MS
      if (stale) {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      if (Date.now() - started > timeout) {
        throw new Error(`workspace lock timed out (held by pid ${owner?.pid ?? "unknown"}${owner?.label ? `, ${owner.label}` : ""})`)
      }
      if (!announced) {
        announced = true
        console.log(`[workspace] waiting for pid ${owner?.pid ?? "unknown"}${owner?.label ? ` (${owner.label})` : ""}`)
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
  }
}

function release() {
  if (held <= 0) return Promise.resolve()
  held--
  if (held > 0) return Promise.resolve()
  const shared = releaseShared
  releaseShared = undefined
  return shared ? shared() : Promise.resolve()
}

export async function withWorkspaceLock(fn, options) {
  const release = await acquireWorkspaceLock(options)
  try {
    return await fn()
  } finally {
    await release()
  }
}
