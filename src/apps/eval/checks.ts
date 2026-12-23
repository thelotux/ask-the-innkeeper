import { z } from "zod";

/**
 * Checks on the chat answers that don't need a model: what must appear and what must not. A term
 * can be:
 * - text: whole words, ignoring case and accents; with a trailing `*` it also matches the start of
 *   a word ("chius*");
 * - a price, "€9" or "€6,50": also matches "9,00 €" and "6.5";
 * - a phone number, "tel:0871000137": only the sequence of digits counts.
 */
const termSchema = z.string().min(1);

export const chatCaseSchema = z.object({
  id: z.string().min(1),
  category: z.enum(["fatti", "orari", "elenchi", "confronti", "conversazioni", "senza risposta"]),
  /** The questions of a conversation, in order; the answer to the last one is evaluated. */
  turns: z.array(z.string().min(1)).min(1),
  /** All of these must appear; a list means "at least one of these". */
  all: z.array(z.union([termSchema, z.array(termSchema).min(1)])).min(1),
  /** None of these may appear. */
  none: z.array(termSchema).default([]),
});
export type ChatCase = z.infer<typeof chatCaseSchema>;

export const chatCasesSchema = z
  .object({ description: z.string().optional(), cases: z.array(chatCaseSchema).min(1) })
  .refine(({ cases }) => new Set(cases.map((c) => c.id)).size === cases.length, "id ripetuti");

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘`´]/g, "'")
    .replace(/[*_]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function mentions(answer: string, term: string): boolean {
  if (term.startsWith("tel:")) {
    return answer.replace(/[^\d\p{L}\n]/gu, "").includes(term.slice(4));
  }
  if (term.startsWith("€")) {
    const [units = "", cents = ""] = term.slice(1).split(/[.,]/);
    const decimals = cents.replace(/0+$/, "");
    const pattern = decimals ? `[.,]${decimals}0?` : "(?:[.,]00?)?";
    return new RegExp(`(?<![\\d.,])${units}${pattern}(?![.,]?\\d)`).test(answer);
  }
  const prefix = term.endsWith("*");
  const text = escapeRegExp(plain(prefix ? term.slice(0, -1) : term));
  return new RegExp(`(?<![\\p{L}\\p{N}])${text}${prefix ? "" : "(?![\\p{L}\\p{N}])"}`, "u").test(
    plain(answer),
  );
}

/** What is wrong with an answer; empty if it passes. */
export function checkAnswer(answer: string, expected: Pick<ChatCase, "all" | "none">): string[] {
  const missing = expected.all
    .map((term) => (Array.isArray(term) ? term : [term]))
    .filter((options) => !options.some((term) => mentions(answer, term)))
    .map((options) => `manca: ${options.join(" / ")}`);
  const unwanted = expected.none
    .filter((term) => mentions(answer, term))
    .map((term) => `non doveva esserci: ${term}`);
  return [...missing, ...unwanted];
}
