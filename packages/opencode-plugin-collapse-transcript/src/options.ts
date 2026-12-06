export const FEATURE_KEY = "collapseTranscript" as const

/** Enabled by default; `features.collapseTranscript: false` or `enabled: false` disables it. */
export function collapseTranscriptEnabled(raw: Readonly<Record<string, unknown>>): boolean {
  if (raw.enabled === false) return false
  const features = raw.features
  return !(isRecord(features) && features[FEATURE_KEY] === false)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
