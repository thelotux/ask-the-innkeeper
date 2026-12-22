/**
 * Sceglie al massimo `total` risultati e non più di `maxPerSource` per sito. I posti si danno a
 * giri: prima il migliore di ogni sito, poi il secondo di ognuno, e così via; quindi un sito con
 * molte pagine non toglie il posto agli altri. L'ordine di partenza (per pertinenza) resta.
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
