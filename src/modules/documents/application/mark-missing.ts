import type { Db } from "@platform/db/client";
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { documents } from "../infra/schema";

/**
 * Segna come sparite le pagine di un sito che il crawl non ha più trovato: il retrieval
 * smette di usarle. I contenuti restano, e la pagina torna visibile se ricompare.
 *
 * Va chiamata **solo dopo un crawl completo e non troncato dal limite di pagine**:
 * altrimenti una pagina semplicemente non visitata verrebbe scambiata per una rimossa.
 * Restituisce il numero di pagine segnate.
 */
export async function markMissingPages(
  db: Db,
  input: { sourceId: string; seenUrls: readonly string[] },
): Promise<number> {
  // Un crawl che non trova nessuna pagina è quasi sempre un errore (sito giù, blocco),
  // non un sito vuoto: non si cancella tutto.
  if (input.seenUrls.length === 0) return 0;

  const removed = await db
    .update(documents)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(documents.sourceId, input.sourceId),
        isNull(documents.deletedAt),
        notInArray(documents.url, [...input.seenUrls]),
      ),
    )
    .returning({ id: documents.id });
  return removed.length;
}
