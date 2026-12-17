/**
 * I marker `[n]` presenti nel testo, senza ripetizioni, nell'ordine in cui compaiono.
 * Accetta anche le forme `[1, 3]` e `[1][3]`. Si tengono solo i numeri tra 1 e `max`
 * (le fonti date al modello): un marker inventato non diventa una citazione.
 */
export function citedMarkers(text: string, max: number): number[] {
  const found: number[] = [];
  for (const group of text.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const part of (group[1] ?? "").split(",")) {
      const marker = Number(part.trim());
      if (Number.isInteger(marker) && marker >= 1 && marker <= max && !found.includes(marker)) {
        found.push(marker);
      }
    }
  }
  return found;
}
