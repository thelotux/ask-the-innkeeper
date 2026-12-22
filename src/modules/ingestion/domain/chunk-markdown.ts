/**
 * Divisione del Markdown di una pagina in chunk che seguono le sezioni.
 *
 * - Una sezione inizia a un titolo di livello 1–3 (`#`, `##`, `###`): sul menu sono le portate.
 *   Il percorso dei titoli ("Il menù › Antipasti") diventa l'intestazione del chunk.
 * - I titoli più piccoli (`####`…) restano dentro la sezione, attaccati ai paragrafi che li
 *   seguono: un piatto non si separa mai dal suo prezzo.
 * - Una sezione oltre `maxTokens` si divide tra un blocco e l'altro, senza sovrapposizione;
 *   ogni pezzo tiene lo stesso titolo.
 * - Una sezione troppo corta (sotto `minTokens`) si unisce alla successiva, così non nascono
 *   chunk come "01" o "Chieti · Dal 1950" da soli.
 */

export interface ChunkOptions {
  maxTokens: number;
  minTokens: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxTokens: 400, minTokens: 30 };

export interface MarkdownChunk {
  ordinal: number;
  /** Percorso dei titoli, es. "Il menù › Antipasti"; null prima del primo titolo. */
  heading: string | null;
  content: string;
  tokenCount: number;
}

/**
 * Stima dei token dai caratteri (circa 4 per token in italiano). Il tokenizer del modello
 * di embedding non esiste in JavaScript; per decidere dove dividere basta una stima.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface Section {
  path: string[];
  /** Blocchi: un paragrafo, oppure un titolo piccolo con i suoi paragrafi. */
  blocks: string[];
}

const SECTION_HEADING = /^(#{1,3})\s+(.*)$/;
const MINOR_HEADING = /^#{4,6}\s+/;

function parseSections(markdown: string): Section[] {
  const sections: Section[] = [];
  // Titolo corrente per livello (1–3): un titolo azzera quelli dei livelli sotto di lui.
  const byLevel: (string | undefined)[] = [];
  let current: Section = { path: [], blocks: [] };
  let paragraph: string[] = [];
  let unit: string[] | null = null; // titolo piccolo + i suoi paragrafi

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join("\n");
    paragraph = [];
    if (unit) unit.push(text);
    else current.blocks.push(text);
  };
  const flushUnit = () => {
    flushParagraph();
    if (unit) current.blocks.push(unit.join("\n\n"));
    unit = null;
  };
  const flushSection = () => {
    flushUnit();
    if (current.blocks.length > 0) sections.push(current);
  };

  for (const line of markdown.split("\n")) {
    const heading = SECTION_HEADING.exec(line);
    if (heading) {
      flushSection();
      const level = heading[1]?.length ?? 1;
      byLevel.length = level - 1;
      byLevel[level - 1] = (heading[2] ?? "").trim();
      current = { path: byLevel.filter((title): title is string => Boolean(title)), blocks: [] };
    } else if (MINOR_HEADING.test(line)) {
      flushUnit();
      unit = [line.trim()];
    } else if (line.trim() === "") {
      flushParagraph();
    } else {
      paragraph.push(line);
    }
  }
  flushSection();
  return sections;
}

/** Divide un blocco troppo lungo per righe, e una riga troppo lunga per frasi. */
function splitOversized(block: string, maxTokens: number): string[] {
  if (estimateTokens(block) <= maxTokens) return [block];
  const separators = [/\n\n/, /\n/, /(?<=[.!?])\s+/];
  for (const separator of separators) {
    const parts = block.split(separator).filter((part) => part.trim());
    if (parts.length > 1) return parts.flatMap((part) => splitOversized(part, maxTokens));
  }
  // Una "frase" enorme senza punteggiatura: si taglia a misura.
  const size = maxTokens * 4;
  const pieces: string[] = [];
  for (let i = 0; i < block.length; i += size) pieces.push(block.slice(i, i + size));
  return pieces;
}

/** Riempie i chunk con i blocchi in ordine, senza superare `maxTokens`. */
function pack(blocks: string[], maxTokens: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let tokens = 0;
  for (const block of blocks.flatMap((b) => splitOversized(b, maxTokens))) {
    const size = estimateTokens(block);
    if (current.length > 0 && tokens + size > maxTokens) {
      chunks.push(current.join("\n\n"));
      current = [];
      tokens = 0;
    }
    current.push(block);
    tokens += size;
  }
  if (current.length > 0) chunks.push(current.join("\n\n"));
  return chunks;
}

export function chunkMarkdown(
  markdown: string,
  options: ChunkOptions = DEFAULT_CHUNK_OPTIONS,
): MarkdownChunk[] {
  // Una sezione corta si porta dietro nella successiva, con il suo titolo in grassetto come
  // prima riga: il titolo della sezione unita ("Vini") resta cercabile. Anche quella che la
  // riceve ripete il suo titolo, altrimenti le voci della prima sembrerebbero sue (un vino in
  // cima agli antipasti). Se è corta l'ultima,
  // si unisce alla precedente; se tutta la pagina è corta, tiene il titolo della prima sezione.
  const withTitle = (section: Section): string[] => {
    const title = section.path.at(-1);
    return title ? [`**${title}**`, ...section.blocks] : section.blocks;
  };
  const merged: Section[] = [];
  let carry: Section[] = [];
  for (const section of parseSections(markdown)) {
    const carried = carry.flatMap(withTitle);
    if (estimateTokens([...carried, ...section.blocks].join("\n\n")) < options.minTokens) {
      carry.push(section);
      continue;
    }
    const blocks = carried.length > 0 ? [...carried, ...withTitle(section)] : section.blocks;
    carry = [];
    merged.push({ path: section.path, blocks });
  }
  const [firstCarried, ...otherCarried] = carry;
  if (firstCarried) {
    const last = merged.at(-1);
    if (last) last.blocks.push(...carry.flatMap(withTitle));
    else {
      merged.push({
        path: firstCarried.path,
        blocks: [...firstCarried.blocks, ...otherCarried.flatMap(withTitle)],
      });
    }
  }

  const result: MarkdownChunk[] = [];
  for (const section of merged) {
    for (const content of pack(section.blocks, options.maxTokens)) {
      result.push({
        ordinal: result.length,
        heading: section.path.length > 0 ? section.path.join(" › ") : null,
        content,
        tokenCount: estimateTokens(content),
      });
    }
  }
  return result;
}

const normalize = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[.:]+$/, "");

/** Separatori tra il titolo della pagina e il nome del sito nel <title>. */
const TITLE_SEPARATOR = /\s+[|–—-]\s+/;

/**
 * Il titolo della pagina senza il nome del sito: si tiene solo la parte prima del primo
 * separatore ("Il menù | Trattoria Del Pozzo" → "Il menù"). Se quella parte è il nome del
 * ristorante (homepage: "Trattoria Del Pozzo | slogan") non resta nessun titolo.
 * Limite: in un titolo come "Trattoria Del Pozzo | Menu" si perde "Menu"; di solito lo dice
 * già il titolo della sezione.
 */
export function shortPageTitle(pageTitle: string | null, restaurantName: string): string | null {
  const first = pageTitle?.split(TITLE_SEPARATOR)[0]?.trim();
  if (!first || normalize(first) === normalize(restaurantName)) return null;
  return first;
}

/**
 * Intestazione di contesto: ristorante · pagina · sezione. Il titolo della pagina si accorcia
 * (vedi shortPageTitle); se la sezione comincia con lo stesso titolo (spesso l'h1 ripete il
 * <title>) non lo si ripete.
 */
export function contextHeaderOf(input: {
  restaurantName: string;
  pageTitle: string | null;
  heading: string | null;
}): string {
  const title = shortPageTitle(input.pageTitle, input.restaurantName);
  let headingParts = input.heading ? input.heading.split(" › ") : [];
  if (title && headingParts[0] && normalize(headingParts[0]) === normalize(title)) {
    headingParts = headingParts.slice(1);
  }
  return [input.restaurantName, title, headingParts.join(" › ")]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(" · ");
}
