import type { InjectionStrategy, Snapshot, Turn } from "./types.js"

/**
 * the default `recent` policy keeps the newest N turns (summarized), even when the same
 * turns were curated into Important memories. The renderer may still omit whole turns once
 * the character budget is exceeded. `important`
 * is an opt-in mode that injects only curated turns.
 */
export function selectInjectedTurns(
  snapshot: Snapshot,
  important: ReadonlySet<number>,
  strategy: InjectionStrategy,
  limit: number,
): Turn[] {
  const turns = strategy === "important"
    ? snapshot.turns.filter((turn) => important.has(turn.seq))
    : [...snapshot.turns]
  return turns.slice(0, Math.max(1, limit))
}
