/**
 * Splits a page's Markdown into chunks that follow its sections.
 *
 * - A section starts at a level 1–3 heading (`#`, `##`, `###`): on a menu these are the courses.
 *   The heading path ("Il menù › Antipasti") becomes the chunk's heading.
 * - Smaller headings (`####`…) stay inside the section, attached to the paragraphs that follow
 *   them: a dish is never separated from its price.
 * - A section over `maxTokens` is split between blocks, with no overlap; every piece keeps the same
 *   heading.
 * - A section that is too short (under `minTokens`) is merged into the next one, so chunks such as
 *   "01" or "Chieti · Dal 1950" don't stand alone.
 */

export interface ChunkOptions {
  maxTokens: number;
  minTokens: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxTokens: 400, minTokens: 30 };

export interface MarkdownChunk {
  ordinal: number;
  /** Heading path, e.g. "Il menù › Antipasti"; null before the first heading. */
  heading: string | null;
  content: string;
  tokenCount: number;
}

/**
 * Estimates tokens from characters (about 4 per token in Italian). The embedding model's tokenizer
 * doesn't exist in JavaScript, and an estimate is enough to decide where to split.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface Section {
  path: string[];
  /** Blocks: a paragraph, or a small heading with its paragraphs. */
  blocks: string[];
}

const SECTION_HEADING = /^(#{1,3})\s+(.*)$/;
const MINOR_HEADING = /^#{4,6}\s+/;

function parseSections(markdown: string): Section[] {
  const sections: Section[] = [];
  // Current heading per level (1–3): a heading clears those of the levels below it.
  const byLevel: (string | undefined)[] = [];
  let current: Section = { path: [], blocks: [] };
  let paragraph: string[] = [];
  let unit: string[] | null = null; // small heading + its paragraphs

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

/** Splits an overlong block by lines, and an overlong line by sentences. */
function splitOversized(block: string, maxTokens: number): string[] {
  if (estimateTokens(block) <= maxTokens) return [block];
  const separators = [/\n\n/, /\n/, /(?<=[.!?])\s+/];
  for (const separator of separators) {
    const parts = block.split(separator).filter((part) => part.trim());
    if (parts.length > 1) return parts.flatMap((part) => splitOversized(part, maxTokens));
  }
  // A huge "sentence" with no punctuation: cut it to size.
  const size = maxTokens * 4;
  const pieces: string[] = [];
  for (let i = 0; i < block.length; i += size) pieces.push(block.slice(i, i + size));
  return pieces;
}

/** Fills the chunks with the blocks in order, without exceeding `maxTokens`. */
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
  // A short section is carried into the next one, with its heading in bold as the first line, so
  // the merged section's heading ("Vini") stays searchable. The section that receives it repeats
  // its own heading too, otherwise the first section's items would look like its own (a wine on top
  // of the starters). If the last section is the short one, it is merged into the previous one; if
  // the whole page is short, it keeps the first section's heading.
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

/** Separators between the page title and the site name in <title>. */
const TITLE_SEPARATOR = /\s+[|–—-]\s+/;

/**
 * The page title without the site name: only the part before the first separator is kept ("Il menù
 * | Trattoria Del Pozzo" → "Il menù"). If that part is the restaurant's name (home page: "Trattoria
 * Del Pozzo | slogan") no title is left.
 * Limitation: a title like "Trattoria Del Pozzo | Menu" loses "Menu"; the section heading usually
 * says it already.
 */
export function shortPageTitle(pageTitle: string | null, restaurantName: string): string | null {
  const first = pageTitle?.split(TITLE_SEPARATOR)[0]?.trim();
  if (!first || normalize(first) === normalize(restaurantName)) return null;
  return first;
}

/**
 * Context header: restaurant · page · section. The page title is shortened (see shortPageTitle); if
 * the section starts with the same title (the h1 often repeats the <title>) it is not repeated.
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
