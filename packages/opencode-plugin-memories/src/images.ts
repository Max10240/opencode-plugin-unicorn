import { mkdir, readdir, stat, unlink } from "node:fs/promises"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { blobImageBytes, imageBytes, imageRefs, readMessages } from "./db.js"
import type { DB } from "./db.js"
import { DEFAULT_TEMP_TTL_MS, type DBMessage, type RecallOptions } from "./types.js"

export type RecoveredImage = { path: string; mime: string; name?: string }

export function parseImageID(id: string): { seq: number; index: number } | undefined {
  const match = /^U(\d+)\.(\d+)$/.exec(id)
  if (!match) return undefined
  const seq = Number(match[1])
  const index = Number(match[2])
  if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(index) || index < 0) return undefined
  return { seq, index }
}

export function imageTempRoot(options: RecallOptions = {}): string {
  return options.tempDir ?? path.join(os.tmpdir(), "opencode-recall-images")
}

export function sessionImageTempDir(sessionID: string, options: RecallOptions = {}): string {
  const safeSession = sessionID.replace(/[^a-zA-Z0-9._-]/g, "_")
  return path.join(imageTempRoot(options), safeSession)
}

const extensions: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/x-icon": ".ico",
}

function extension(mime: string): string {
  if (extensions[mime]) return extensions[mime]
  if (mime.startsWith("image/")) return `.${mime.slice("image/".length).replace(/[^a-zA-Z0-9]/g, "") || "img"}`
  return ".img"
}

export function imageTempPath(sessionID: string, id: string, mime: string, options: RecallOptions = {}): string {
  const safeID = id.replace(/[^a-zA-Z0-9._-]/g, "_")
  return path.join(sessionImageTempDir(sessionID, options), `${safeID}${extension(mime)}`)
}

export async function recoverImage(
  db: DB,
  sessionID: string,
  id: string,
  options: RecallOptions = {},
): Promise<RecoveredImage | undefined> {
  const parsed = parseImageID(id)
  if (!parsed) return undefined
  // One user row only: an image ID must never require loading the whole transcript.
  const message = readMessages(db, sessionID, parsed.seq - 1, parsed.seq + 1)
    .find((item: DBMessage) => item.type === "user" && item.seq === parsed.seq)
  if (!message) return undefined
  const ref = imageRefs(message)[parsed.index]
  if (!ref) return undefined
  const found = imageBytes(db, ref) ?? await blobImageBytes(db, ref, options)
  if (!found) return undefined
  const target = imageTempPath(sessionID, id, found.mime, options)
  await mkdir(path.dirname(target), { recursive: true })
  await fs.promises.writeFile(target, found.bytes, { mode: 0o600 })
  return { path: target, mime: found.mime, ...(ref.name ? { name: ref.name } : {}) }
}

/** Removes temporary images older than the TTL. Called on setup and on demand. */
export async function cleanupTempImages(options: RecallOptions = {}, now = Date.now()): Promise<number> {
  const root = imageTempRoot(options)
  const ttl = DEFAULT_TEMP_TTL_MS
  let removed = 0
  try {
    const sessions = await readdir(root, { withFileTypes: true })
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const directory = path.join(root, session.name)
      const files = await readdir(directory, { withFileTypes: true })
      for (const file of files) {
        if (!file.isFile()) continue
        const target = path.join(directory, file.name)
        try {
          const info = await stat(target)
          if (now - info.mtimeMs > ttl) {
            await unlink(target)
            removed++
          }
        } catch {
          // File disappeared between listing and stat.
        }
      }
    }
  } catch {
    // No temp directory yet.
  }
  return removed
}
