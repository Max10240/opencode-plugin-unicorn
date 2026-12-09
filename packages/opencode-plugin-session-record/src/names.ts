import path from "node:path"

const MAX_SLUG = 40

/** A filesystem-safe, sortable recording id such as `2026-12-09t14-25-30-123z`. */
export function recordingID(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-").toLowerCase()
}

/** Opaque ids keep their characters; only separators and traversal are replaced. */
export function safeSegment(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[\\/:*?"<>|\0\r\n\t]/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
  return cleaned || fallback
}

/** Lowercase ASCII kebab text for exchange folder names. */
export function slug(text: string | undefined): string {
  const value = (text ?? "")
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, "")
  return value || "prompt"
}

export function exchangeFolder(number: number, text: string | undefined): string {
  return `${String(number).padStart(4, "0")}-${slug(text)}`
}

export function requestStem(seq: number): string {
  return String(seq).padStart(6, "0")
}

/** Resolve `relative` under `base` and reject anything that escapes it. */
export function safeJoin(base: string, relative: string): string {
  const resolved = path.resolve(base, relative)
  const root = path.resolve(base)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("Path escapes the recording directory")
  }
  return resolved
}

export function isInside(base: string, candidate: string): boolean {
  const root = path.resolve(base)
  const resolved = path.resolve(candidate)
  return resolved === root || resolved.startsWith(root + path.sep)
}
