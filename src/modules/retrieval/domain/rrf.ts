/**
 * Reciprocal Rank Fusion: unisce più classifiche usando solo le posizioni.
 * Un elemento in posizione r (da 1) di una lista prende 1 / (k + r); i punteggi si sommano.
 * Serve perché similarità coseno e rango della ricerca testuale non sono confrontabili tra loro.
 * k = 60 è il valore dell'articolo originale: smorza il peso delle primissime posizioni.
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
