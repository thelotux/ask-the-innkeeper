/** Quota di sequenze di tre parole in comune, sul testo più lungo, per dire che è lo stesso. */
const SAME_TEXT = 0.85;

interface Comparable {
  sourceId: string;
  locationName: string | null;
  content: string;
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function fingerprint(text: string) {
  const words = wordsOf(text);
  const shingles = new Set<string>();
  for (let i = 0; i < Math.max(1, words.length - 2); i++) {
    shingles.add(words.slice(i, i + 3).join(" "));
  }
  const numbers = (text.match(/\d+/g) ?? []).sort().join(" ");
  return { shingles, numbers };
}

/**
 * Toglie i testi quasi uguali a uno già visto dello stesso sito: molti siti ripetono contatti e
 * recensioni su ogni pagina, e quelle copie occuperebbero i posti di informazioni diverse.
 * Resta il primo, cioè il più pertinente. Non sono copie due testi di sedi diverse o con numeri
 * diversi: lo stesso menu può avere altri prezzi.
 */
export function withoutDuplicates<T extends Comparable>(items: readonly T[]): T[] {
  const kept: { item: T; print: ReturnType<typeof fingerprint> }[] = [];
  for (const item of items) {
    const print = fingerprint(item.content);
    const isCopy = kept.some(
      (k) =>
        k.item.sourceId === item.sourceId &&
        k.item.locationName === item.locationName &&
        k.print.numbers === print.numbers &&
        similarity(k.print.shingles, print.shingles) >= SAME_TEXT,
    );
    if (!isCopy) kept.push({ item, print });
  }
  return kept.map(({ item }) => item);
}

/**
 * In comune sul più lungo, non sul più corto: un testo breve contenuto in uno lungo non è una
 * copia, e tenere solo il breve perderebbe il resto.
 */
function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let common = 0;
  for (const shingle of a) if (b.has(shingle)) common++;
  return common / Math.max(a.size, b.size);
}
