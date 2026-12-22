/**
 * Riconoscere una sede in un testo: nell'URL, nel titolo e nella sezione di un chunk
 * (a quale sede appartiene) o in una domanda (quale città nomina).
 * Confronto per parole intere su testo normalizzato: minuscole, senza accenti né punteggiatura.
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
  // Termini di una o due lettere darebbero troppi falsi positivi.
  if (normalizedTerm.length < 3) return false;
  return ` ${normalizedText} `.includes(` ${normalizedTerm} `);
}

/** Parole dei nomi che da sole non dicono quale ristorante è. */
const GENERIC_NAME_WORDS = new Set(
  "ristorante trattoria osteria pizzeria braceria da di del della la il lo e".split(" "),
);

/** "pizza (alla) margherita", "una margherita", "le margherite": il piatto, non un nome. */
const PIZZA_NAMED_DISH = /\b(pizz[ae]|una|la|le|alla) (alla )?(margherit|marinar|diavol)[ae]\b/g;

/**
 * Se il testo nomina il ristorante, anche senza le parole generiche: "da Marinara" per
 * "Trattoria Marinara". La pizza marinara non è il ristorante.
 */
export function mentionsRestaurant(text: string, restaurantName: string): boolean {
  const distinctive = normalizePlaceText(restaurantName)
    .split(" ")
    .filter((word) => !GENERIC_NAME_WORDS.has(word))
    .join(" ");
  return mentions(normalizePlaceText(text).replace(PIZZA_NAMED_DISH, " "), distinctive);
}

/** Le sedi nominate nel testo, per città o per uno dei loro altri nomi. */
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
 * La sede di un chunk, o null se vale per tutto il ristorante. Si guardano percorso dell'URL,
 * titolo della pagina e titolo della sezione, non il contenuto (una home che elenca tutte le
 * sedi non è di nessuna). Un altro nome ("Stella Polare") vince sulla città. Se più sedi
 * hanno la città nominata, vince quella senza altri nomi: il sito chiama per nome le altre
 * ("Menu Pescara" è la sede di Pescara, non la Stella Polare che sta a Pescara).
 * Se resta più di una sede, il chunk non è di una sola: null.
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
    // URL non valido: si usa così com'è.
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
 * Il testo senza i nomi dei luoghi ("arrosticini a Chieti" → "arrosticini"). Quando la ricerca è
 * già limitata alla città, cercarne anche il nome premia le pagine dei contatti sui menu.
 * Se non resta quasi niente si tiene il testo intero.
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
