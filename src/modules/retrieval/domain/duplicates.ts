/**
 * Share of three-word sequences in common, relative to the longer text, to call two texts the same.
 */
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
 * Removes texts nearly identical to one already seen from the same site: many sites repeat contacts
 * and reviews on every page, and those copies would take the place of other information.
 * The first one stays, which is the most relevant. Two texts from different locations or with
 * different numbers are not copies: the same menu can have other prices.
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
 * Relative to the longer text, not the shorter: a short text contained in a long one is not a copy,
 * and keeping only the short one would lose the rest.
 */
function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let common = 0;
  for (const shingle of a) if (b.has(shingle)) common++;
  return common / Math.max(a.size, b.size);
}
