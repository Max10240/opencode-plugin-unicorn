import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { GIT_EXCLUDE_PATTERN, SHARED_DIRECTORY_NAME } from "./protocol.js"

const execFileAsync = promisify(execFile)
const excludeWrites = new Map<string, Promise<void>>()

export function createShareKey(): string {
  return randomUUID()
}

export function sharedDirectoryPath(projectDirectory: string, shareKey: string): string {
  return path.resolve(projectDirectory, SHARED_DIRECTORY_NAME, shareKey)
}

export async function ensureSharedDirectory(projectDirectory: string, shareKey: string): Promise<string> {
  const directory = sharedDirectoryPath(projectDirectory, shareKey)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await ensureGitExcluded(projectDirectory).catch(() => undefined)
  return directory
}

/**
 * Add the hidden root to this repository's local exclude file, never to the tracked .gitignore.
 * Non-Git directories are left untouched.
 */
export async function ensureGitExcluded(projectDirectory: string): Promise<void> {
  let excludePath: string
  try {
    const { stdout } = await execFileAsync("git", ["-C", projectDirectory, "rev-parse", "--git-path", "info/exclude"])
    const raw = stdout.trim()
    if (!raw) return
    excludePath = path.resolve(projectDirectory, raw)
  } catch {
    return
  }
  const previous = excludeWrites.get(excludePath) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(async () => {
    let current = ""
    try {
      current = await readFile(excludePath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const lines = current.split(/\r?\n/).map((line) => line.trim())
    if (lines.includes(GIT_EXCLUDE_PATTERN)) return
    await mkdir(path.dirname(excludePath), { recursive: true })
    const separator = current.length === 0 || current.endsWith("\n") ? "" : "\n"
    await writeFile(excludePath, `${current}${separator}${GIT_EXCLUDE_PATTERN}\n`, "utf8")
  })
  excludeWrites.set(excludePath, next)
  try {
    await next
  } finally {
    if (excludeWrites.get(excludePath) === next) excludeWrites.delete(excludePath)
  }
}

export function isPathInside(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export type SharedFileResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: "access" | "missing" | "not-file" }

export async function resolveReadableSharedFile(sharedDirectory: string, requestedPath: string): Promise<SharedFileResult> {
  if (typeof requestedPath !== "string" || requestedPath.length === 0 || requestedPath.includes("\0")) {
    return { ok: false, error: "missing" }
  }
  const base = path.resolve(sharedDirectory)
  const candidate = path.isAbsolute(requestedPath) ? path.resolve(requestedPath) : path.resolve(base, requestedPath)
  if (!isPathInside(base, candidate)) return { ok: false, error: "access" }

  let realBase: string
  let realCandidate: string
  try {
    await access(base, constants.F_OK)
    realBase = await realpath(base)
  } catch {
    return { ok: false, error: "missing" }
  }
  try {
    realCandidate = await realpath(candidate)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, error: code === "ELOOP" ? "access" : "missing" }
  }
  if (!isPathInside(realBase, realCandidate)) return { ok: false, error: "access" }
  try {
    // Return the logical candidate, not the realpath: the real target was just verified inside the
    // real shared root, and the logical path keeps workspace-relative permission resources consistent.
    return (await stat(realCandidate)).isFile() ? { ok: true, path: candidate } : { ok: false, error: "not-file" }
  } catch {
    return { ok: false, error: "missing" }
  }
}

export async function removeSharedDirectory(sharedDirectory: string): Promise<void> {
  const { rm } = await import("node:fs/promises")
  await rm(sharedDirectory, { recursive: true, force: true }).catch(() => undefined)
}
