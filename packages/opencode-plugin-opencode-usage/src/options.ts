// The session-cost footer is on by default once the plugin is installed.
// The master `enabled: false` switch disables the whole plugin; the
// sessionCost switch (or features.sessionCost) disables only the footer.
export function sessionCostEnabled(options: Readonly<Record<string, unknown>>) {
  if (options.enabled === false) return false
  if (options.sessionCost === false) return false
  const features = options.features
  return !(isRecord(features) && features.sessionCost === false)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
