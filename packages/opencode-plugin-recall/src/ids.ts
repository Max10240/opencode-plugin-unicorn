/**
 * IDs explicitly shown by a rendered recall block or a paged recall result.
 * Header examples such as A12/U12 are intentionally ignored.
 */
export function exposedIDs(text: string): Set<string> {
  const ids = new Set<string>()
  for (const match of text.matchAll(/^--- \[U(\d+)\] \d{4}-\d{2}-\d{2}T/gm)) ids.add(`U${match[1]}`)
  for (const match of text.matchAll(/^AGENT: A(\d+)/gm)) ids.add(`A${match[1]}`)
  for (const match of text.matchAll(/^(?:Image IDs:|Images kept verbatim.*available by ID:)\s*(.+)$/gm)) {
    for (const image of match[1].matchAll(/U(\d+)\.(\d+)/g)) ids.add(`U${image[1]}.${image[2]}`)
  }
  return ids
}
