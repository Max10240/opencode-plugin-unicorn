/** Drops the oldest blocks first until the rendered instruction fits the character budget. */
export function fitBlocks(blocks: readonly string[], maxChars: number, header: string): { blocks: string[]; omitted: number } {
  let kept = [...blocks]
  let omitted = 0
  const size = () => `${header}${kept.join("\n\n---\n\n")}\n`.length
  // Reserve room for the omission notice appended after fitting.
  while (kept.length > 0 && size() + 100 > maxChars) {
    const oldestIndex = kept.findIndex((block) => block.includes("### Memory "))
    if (oldestIndex < 0) break
    kept.splice(oldestIndex, 1)
    omitted++
  }
  return { blocks: kept, omitted }
}
