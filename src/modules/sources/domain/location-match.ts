/**
 * Recognises a location in a text: in a chunk's URL, title and section (which location it belongs
 * to) or in a question (which city it names).
 * Whole-word comparison on normalised text: lower case, no accents or punctuation.
 */

export interface LocationTerms {
  id: string;
  city: string;
  aliases: readonly string[];
}

/** "L'Aquila – Menù" → "l aquila menu". */
export function normalizePlaceText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function mentions(normalizedText: string, term: string): boolean {
  const normalizedTerm = normalizePlaceText(term);
  // One- or two-letter terms would give too many false positives.
  if (normalizedTerm.length < 3) return false;
  return ` ${normalizedText} `.includes(` ${normalizedTerm} `);
}

/** Words in names that on their own don't say which restaurant it is. */
const GENERIC_NAME_WORDS = new Set(
  "ristorante trattoria osteria pizzeria braceria da di del della la il lo e".split(" "),
);

/** "pizza (alla) margherita", "una margherita", "le margherite": the dish, not a name. */
const PIZZA_NAMED_DISH = /\b(pizz[ae]|una|la|le|alla) (alla )?(margherit|marinar|diavol)[ae]\b/g;

/**
 * Whether the text names the restaurant, even without the generic words: "da Marinara" for
 * "Trattoria Marinara". The marinara pizza is not the restaurant.
 */
export function mentionsRestaurant(text: string, restaurantName: string): boolean {
  const distinctive = normalizePlaceText(restaurantName)
    .split(" ")
    .filter((word) => !GENERIC_NAME_WORDS.has(word))
    .join(" ");
  return mentions(normalizePlaceText(text).replace(PIZZA_NAMED_DISH, " "), distinctive);
}

/** The locations named in the text, by city or by one of their other names. */
export function mentionedLocations<T extends LocationTerms>(
  text: string,
  locations: readonly T[],
): T[] {
  const normalized = normalizePlaceText(text);
  return locations.filter(
    (l) => mentions(normalized, l.city) || l.aliases.some((alias) => mentions(normalized, alias)),
  );
}

/**
 * A chunk's location, or null if it applies to the whole restaurant. It looks at the URL path, page
 * title and section heading, not at the content (a home page listing every location belongs to none
 * of them). Another name ("Stella Polare") wins over the city. If several locations are in the
 * named city, the one without other names wins: the site calls the others by name ("Menu Pescara"
 * is the Pescara location, not Stella Polare, which is also in Pescara).
 * If more than one location is left, the chunk doesn't belong to a single one: null.
 */
export function locationOfChunk(
  chunk: { url: string; pageTitle: string | null; heading: string | null },
  locations: readonly LocationTerms[],
): string | null {
  if (locations.length < 2) return null;
  let path = chunk.url;
  try {
    path = decodeURIComponent(new URL(chunk.url).pathname);
  } catch {
    // Invalid URL: use it as it is.
  }
  const text = normalizePlaceText(`${path} ${chunk.pageTitle ?? ""} ${chunk.heading ?? ""}`);
  const byAlias = locations.filter((l) => l.aliases.some((alias) => mentions(text, alias)));
  if (byAlias.length === 1) return byAlias[0]?.id ?? null;
  const byCity = locations.filter((l) => mentions(text, l.city));
  if (byCity.length === 1) return byCity[0]?.id ?? null;
  const plain = byCity.filter((l) => l.aliases.length === 0);
  return plain.length === 1 ? (plain[0]?.id ?? null) : null;
}

/**
 * The text without the place names ("arrosticini a Chieti" → "arrosticini"). When the search is
 * already limited to the city, searching for its name too favours contact pages over menus.
 * If almost nothing is left, the full text is kept.
 */
export function withoutPlaces(text: string, places: readonly string[]): string {
  let result = text;
  for (const place of [...places].sort((a, b) => b.length - a.length)) {
    const escaped = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(
      new RegExp(`(?<!\\p{L})(?:(?:a|ad|di|in|da|al|alla|alle) )?${escaped}(?!\\p{L})`, "giu"),
      " ",
    );
  }
  result = result
    .replace(/\s+/g, " ")
    .replace(/ ([?!.,])/g, "$1")
    .trim();
  return normalizePlaceText(result).split(" ").length >= 2 ? result : text;
}
