import { z } from "zod";

/**
 * Controlli sulle risposte della chat che non hanno bisogno di un modello: cosa deve comparire
 * e cosa no. Un termine può essere:
 * - un testo: parole intere, senza distinguere maiuscole e accenti; con `*` in fondo vale
 *   anche come inizio di parola ("chius*");
 * - un prezzo, "€9" o "€6,50": trova anche "9,00 €" e "6.5";
 * - un telefono, "tel:0871000137": conta solo la sequenza di cifre.
 */
const termSchema = z.string().min(1);

export const chatCaseSchema = z.object({
  id: z.string().min(1),
  category: z.enum(["fatti", "orari", "elenchi", "confronti", "conversazioni", "senza risposta"]),
  /** Le domande di una conversazione, in ordine; si valuta la risposta all'ultima. */
  turns: z.array(z.string().min(1)).min(1),
  /** Devono comparire tutti; un elenco vuol dire "almeno uno di questi". */
  all: z.array(z.union([termSchema, z.array(termSchema).min(1)])).min(1),
  /** Non devono comparire. */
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

/** Cosa non va in una risposta; vuoto se passa. */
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
