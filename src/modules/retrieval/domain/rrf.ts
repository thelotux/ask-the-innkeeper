/**
 * Reciprocal Rank Fusion: merges several rankings using positions only.
 * An item at position r (from 1) in a list gets 1 / (k + r); the scores are added up.
 * Needed because cosine similarity and full-text rank can't be compared with each other.
 * k = 60 is the value from the original paper: it softens the weight of the very first positions.
 */
export const RRF_K = 60;

export function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  k: number = RRF_K,
): { id: string; score: number }[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, position) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + position + 1));
    });
  }
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
