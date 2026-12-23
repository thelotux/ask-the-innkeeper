/**
 * Picks at most `total` results and no more than `maxPerSource` per site. Places are handed out in
 * rounds: first each site's best, then each one's second, and so on, so a site with many pages
 * doesn't push the others out. The original order (by relevance) is kept.
 */
export function diversify<T extends { sourceId: string }>(
  items: readonly T[],
  limits: { maxPerSource: number; total: number },
): T[] {
  const seen = new Map<string, number>();
  const chosen = items
    .map((item, index) => {
      const round = seen.get(item.sourceId) ?? 0;
      seen.set(item.sourceId, round + 1);
      return { item, index, round };
    })
    .filter(({ round }) => round < limits.maxPerSource)
    .sort((a, b) => a.round - b.round || a.index - b.index)
    .slice(0, limits.total);
  return chosen.sort((a, b) => a.index - b.index).map(({ item }) => item);
}
