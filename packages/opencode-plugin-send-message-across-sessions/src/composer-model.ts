export interface PickableSession {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly status: "idle" | "running"
  readonly createdAt: number
  readonly updatedAt: number
}

export function sortByUpdated<T extends PickableSession>(sessions: readonly T[]): T[] {
  return [...sessions].sort(compareUpdated)
}

/** Template inserted into the current Agent prompt for the selected session IDs. */
export function buildTargetSessionTemplate(ids: readonly string[]): string {
  return `Target Session ID(s): ${ids.join(", ")}\n---\n`
}

function compareUpdated(left: PickableSession, right: PickableSession): number {
  return right.updatedAt - left.updatedAt || right.createdAt - left.createdAt || right.id.localeCompare(left.id)
}

/** Filter by title, directory, or session ID. Newest-updated first is preserved. */
export function filterSessions<T extends PickableSession>(sessions: readonly T[], query: string): T[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const sorted = sortByUpdated(sessions) as T[]
  if (tokens.length === 0) return sorted
  return sorted.filter((session) => {
    const haystack = [session.title ?? "", session.directory ?? "", session.id].join("\n").toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

export interface DirectorySummary {
  readonly directory: string
  readonly workspaceID?: string
  readonly sessionCount: number
  readonly latestUpdatedAt: number
  readonly latestTitle?: string
  readonly titles: readonly string[]
}

/** Build the complete directory catalog from every root session in the snapshot. O(S). */
export function buildDirectoryCatalog(
  sessions: readonly (PickableSession & { readonly workspaceID?: string })[],
  currentDirectory?: string,
): DirectorySummary[] {
  const map = new Map<string, { workspaceID?: string; sessionCount: number; latestUpdatedAt: number; latestTitle?: string; titles: string[] }>()
  for (const session of sessions) {
    const directory = session.directory?.trim()
    if (!directory) continue
    let entry = map.get(directory)
    if (!entry) {
      entry = { workspaceID: session.workspaceID, sessionCount: 0, latestUpdatedAt: 0, titles: [] }
      map.set(directory, entry)
    }
    entry.sessionCount += 1
    if (entry.workspaceID === undefined && session.workspaceID !== undefined) entry.workspaceID = session.workspaceID
    if (session.updatedAt >= entry.latestUpdatedAt) {
      entry.latestUpdatedAt = session.updatedAt
      entry.latestTitle = session.title?.trim() || undefined
    }
    const title = session.title?.trim()
    if (title) entry.titles.push(title)
  }
  if (currentDirectory && !map.has(currentDirectory)) {
    map.set(currentDirectory, { sessionCount: 0, latestUpdatedAt: 0, titles: [] })
  }
  return [...map.entries()]
    .map(([directory, entry]) => ({ directory, ...entry, titles: [...entry.titles] }))
    .sort((left, right) => right.latestUpdatedAt - left.latestUpdatedAt || right.sessionCount - left.sessionCount || left.directory.localeCompare(right.directory))
}

/** Current/selected directories stay pinned first; the rest are the newest distinct directories. */
export function recentDirectories(catalog: readonly DirectorySummary[], pinnedDirectories: readonly (string | undefined)[], limit = 10): DirectorySummary[] {
  const byDirectory = new Map(catalog.map((entry) => [entry.directory, entry]))
  const result: DirectorySummary[] = []
  const seen = new Set<string>()
  for (const directory of pinnedDirectories) {
    if (!directory || seen.has(directory)) continue
    const entry = byDirectory.get(directory)
    if (!entry) continue
    seen.add(directory)
    result.push(entry)
    if (result.length >= limit) return result
  }
  for (const entry of catalog) {
    if (seen.has(entry.directory)) continue
    seen.add(entry.directory)
    result.push(entry)
    if (result.length >= limit) break
  }
  return result
}

/** Empty query returns no rows here; callers choose the recent list. Non-empty searches every directory and its titles. */
export function searchDirectories(catalog: readonly DirectorySummary[], query: string): DirectorySummary[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []
  const needle = tokens.join(" ")
  const pathMatches: Array<{ entry: DirectorySummary; rank: number }> = []
  const titleMatches: DirectorySummary[] = []
  for (const entry of catalog) {
    const path = entry.directory.toLowerCase()
    if (tokens.every((token) => path.includes(token))) {
      const base = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
      const rank = base.startsWith(needle) || base.includes(needle) ? 0 : path.includes(needle) ? 1 : 2
      pathMatches.push({ entry, rank })
      continue
    }
    const haystack = [path, ...entry.titles.map((title) => title.toLowerCase())].join("\n")
    if (tokens.every((token) => haystack.includes(token))) titleMatches.push(entry)
  }
  pathMatches.sort((left, right) => left.rank - right.rank || right.entry.latestUpdatedAt - left.entry.latestUpdatedAt)
  titleMatches.sort((left, right) => right.latestUpdatedAt - left.latestUpdatedAt)
  return [...pathMatches.map((item) => item.entry), ...titleMatches]
}

export interface RawModel {
  readonly id: string
  readonly providerID: string
  readonly name: string
  readonly status?: string
  readonly cost?: ReadonlyArray<{ readonly input?: number }>
  readonly variants?: ReadonlyArray<unknown>
}

export interface RawProvider {
  readonly id: string
  readonly name?: string
}

export interface ModelChoice {
  readonly key: string
  readonly providerID: string
  readonly modelID: string
  readonly name: string
  readonly providerName: string
  readonly variants: readonly string[]
  readonly free: boolean
}

export function modelKey(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`
}

/** Same catalog, grouping preference, and provider ordering as the official /models picker. */
export function buildModelOptions(models: readonly RawModel[], providers: readonly RawProvider[]): ModelChoice[] {
  const providerNames = new Map(providers.map((provider) => [provider.id, provider.name ?? provider.id]))
  return models
    .filter((model) => model && typeof model.id === "string" && typeof model.providerID === "string" && model.status !== "deprecated")
    .map((model) => {
      const cost = model.cost
      const free = Array.isArray(cost) && cost.length > 0 && cost.every((item) => item.input === 0)
      return {
        key: modelKey(model.providerID, model.id),
        providerID: model.providerID,
        modelID: model.id,
        name: model.name || model.id,
        providerName: providerNames.get(model.providerID) ?? model.providerID,
        variants: Array.isArray(model.variants) ? model.variants.map(String) : [],
        free,
      }
    })
    .toSorted((left, right) => {
      const providerRank =
        Number(right.providerID === "opencode-go") - Number(left.providerID === "opencode-go") ||
        Number(right.providerID === "opencode") - Number(left.providerID === "opencode")
      if (providerRank !== 0) return providerRank
      const providerName = left.providerName.localeCompare(right.providerName)
      if (providerName !== 0) return providerName
      const free = Number(right.free) - Number(left.free)
      if (free !== 0) return free
      return left.name.localeCompare(right.name)
    })
}

/** Case-insensitive substring or ordered-subsequence fuzzy match. Returns undefined when it does not match. */
export function fuzzyScore(text: string, query: string): number | undefined {
  const haystack = text.toLowerCase()
  const needle = query.toLowerCase()
  if (!needle) return 0
  if (!haystack) return undefined
  const direct = haystack.indexOf(needle)
  if (direct !== -1) return 1000 - direct - haystack.length * 0.01
  let position = 0
  let gaps = 0
  let last = -1
  for (const character of needle) {
    const next = haystack.indexOf(character, position)
    if (next === -1) return undefined
    if (last !== -1) gaps += next - last - 1
    last = next
    position = next + 1
  }
  return 500 - gaps - haystack.length * 0.01
}

export function searchModels(options: readonly ModelChoice[], query: string): ModelChoice[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...options]
  const scored: Array<{ option: ModelChoice; score: number; index: number }> = []
  options.forEach((option, index) => {
    const fields = [option.name, option.providerName, option.providerID, option.modelID, option.key]
    let total = 0
    for (const token of tokens) {
      let best: number | undefined
      for (const field of fields) {
        const score = fuzzyScore(field, token)
        if (score !== undefined && (best === undefined || score > best)) best = score
      }
      if (best === undefined) return
      total += best
    }
    scored.push({ option, score: total, index })
  })
  return scored.sort((left, right) => right.score - left.score || left.index - right.index).map((item) => item.option)
}

export function formatRelative(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "no sessions yet"
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  const weeks = Math.floor(days / 7)
  if (weeks < 5) return `${weeks}w ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo ago`
  return `${Math.floor(days / 365)}y ago`
}

export function formatDirectory(directory: string, home?: string): string {
  if (!directory) return ""
  let value = directory
  const normalizedHome = home?.replace(/[\\/]+$/, "")
  if (normalizedHome && (directory === normalizedHome || directory.startsWith(normalizedHome + "/") || directory.startsWith(normalizedHome + "\\"))) {
    value = "~" + directory.slice(normalizedHome.length)
  }
  if (value.length <= 46) return value
  return "…" + value.slice(-45)
}
