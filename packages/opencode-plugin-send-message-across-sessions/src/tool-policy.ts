/**
 * Official OpenCode cross-session tools that overlap this plugin's send/list tools.
 * Other official session utilities (rename, move, search, read, interrupt) stay enabled.
 */
export const OFFICIAL_CROSS_SESSION_TOOL_IDS = [
  "opencode_session_create",
  "opencode_session_prompt",
] as const

const OWN_TOOL_IDS = new Set(["send_message_across_sessions", "list_online_sessions"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Effective tool ID: namespaces use underscores and names keep only [A-Za-z0-9_-]. */
export function normalizeToolID(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9_-]/g, "_")
}

/**
 * Tools this plugin removes from the shared registry while it is enabled.
 * Defaults to the two official cross-session tools; additional IDs can target built-ins, other
 * plugins, or MCP tools. This plugin never removes its own two tools.
 */
export function resolveDisabledTools(options: unknown): string[] {
  const config = isRecord(options) ? options : {}
  const result = new Set<string>()
  if (config.disableOfficialCrossSessionTools !== false) {
    for (const id of OFFICIAL_CROSS_SESSION_TOOL_IDS) result.add(id)
  }
  if (Array.isArray(config.disabledTools)) {
    for (const value of config.disabledTools) {
      if (typeof value !== "string") continue
      const id = normalizeToolID(value)
      if (!id || OWN_TOOL_IDS.has(id)) continue
      result.add(id)
    }
  }
  return [...result]
}
