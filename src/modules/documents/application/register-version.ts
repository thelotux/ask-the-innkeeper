import { randomUUID } from "node:crypto";
import type { Db, Tx } from "@platform/db/client";
import type { FileStorage } from "@platform/storage/file-storage";
import { and, desc, eq, max, ne, sql } from "drizzle-orm";
import { documents, documentVersions } from "../infra/schema";
import type { VersionNotifier } from "./ports";

export interface RegisterVersionInput {
  sourceId: string;
  crawlRunId: string | null;
  /** URL canonico della pagina (come lo produce il crawler). */
  url: string;
  title: string | null;
  kind: "html" | "pdf";
  contentType: string;
  httpStatus: number;
  contentHash: string;
  body: Uint8Array;
  fetchedAt: Date;
}

export type RegisterVersionResult =
  | { outcome: "unchanged"; documentId: string }
  | { outcome: "created"; documentId: string; versionId: string; versionNumber: number };

export interface DocumentsDeps {
  db: Db;
  storage: FileStorage;
  notifier: VersionNotifier;
  /** Errori non bloccanti (es. notifica fallita: la recupera la riconciliazione). */
  onWarning?: (message: string, error: unknown) => void;
}

/**
 * Impronta dell'ultima versione non fallita di una pagina. Una versione `failed` non conta:
 * se il contenuto è rimasto uguale, il crawl successivo crea una versione nuova e l'ingestion
 * viene ritentata da sola.
 */
async function lastGoodHash(db: Db | Tx, documentId: string): Promise<string | null> {
  const [row] = await db
    .select({ contentHash: documentVersions.contentHash })
    .from(documentVersions)
    .where(and(eq(documentVersions.documentId, documentId), ne(documentVersions.status, "failed")))
    .orderBy(desc(documentVersions.versionNumber))
    .limit(1);
  return row?.contentHash ?? null;
}

/**
 * Registra una pagina scaricata. Se il contenuto non è cambiato aggiorna solo "vista l'ultima
 * volta"; altrimenti salva il file nello storage, crea una versione `fetched` e, dopo il commit,
 * notifica l'ingestion. Una pagina segnata come sparita che ricompare torna visibile.
 */
export async function registerVersion(
  deps: DocumentsDeps,
  input: RegisterVersionInput,
): Promise<RegisterVersionResult> {
  const { db } = deps;

  // Percorso veloce, senza transazione: il caso più comune è "pagina non cambiata".
  const [existing] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.sourceId, input.sourceId), eq(documents.url, input.url)))
    .limit(1);
  if (existing && (await lastGoodHash(db, existing.id)) === input.contentHash) {
    await markSeen(db, existing.id, input);
    return { outcome: "unchanged", documentId: existing.id };
  }

  // 1. Prima il file: se poi la transazione fallisce resta un file orfano, che è innocuo.
  const versionId = randomUUID();
  const storageKey = `${input.sourceId}/${versionId}.${input.kind}`;
  await deps.storage.put(storageKey, input.body, input.contentType);

  // 2. Pagina e versione in una sola transazione.
  const result = await db.transaction(async (tx): Promise<RegisterVersionResult> => {
    // L'upsert blocca la riga della pagina fino al commit: due registrazioni della stessa
    // pagina in parallelo vengono serializzate e non producono numeri di versione duplicati.
    const [page] = await tx
      .insert(documents)
      .values({ sourceId: input.sourceId, url: input.url, title: input.title })
      .onConflictDoUpdate({
        target: [documents.sourceId, documents.url],
        set: {
          title: input.title,
          lastSeenAt: input.fetchedAt,
          deletedAt: null,
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: documents.id });
    if (!page) throw new Error("upsert della pagina senza risultato");

    // Ricontrollo dentro la transazione: nel frattempo un'altra registrazione può aver
    // già salvato lo stesso contenuto.
    if ((await lastGoodHash(tx, page.id)) === input.contentHash) {
      return { outcome: "unchanged", documentId: page.id };
    }

    const [last] = await tx
      .select({ value: max(documentVersions.versionNumber) })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, page.id));
    const versionNumber = (last?.value ?? 0) + 1;

    await tx.insert(documentVersions).values({
      id: versionId,
      documentId: page.id,
      sourceId: input.sourceId,
      crawlRunId: input.crawlRunId,
      versionNumber,
      status: "fetched",
      contentHash: input.contentHash,
      storageKey,
      contentType: input.contentType,
      httpStatus: input.httpStatus,
      fetchedAt: input.fetchedAt,
    });
    return { outcome: "created", documentId: page.id, versionId, versionNumber };
  });

  if (result.outcome === "unchanged") {
    await deps.storage.remove([storageKey]).catch((error) => {
      deps.onWarning?.("file di una versione non creata non cancellato", error);
    });
    return result;
  }

  // 3. Dopo il commit: se la notifica fallisce, la versione resta `fetched` e la
  //    riconciliazione la rimette in coda.
  await deps.notifier
    .versionFetched({ versionId, documentId: result.documentId, sourceId: input.sourceId })
    .catch((error) => deps.onWarning?.("notifica della nuova versione fallita", error));
  return result;
}

async function markSeen(db: Db, documentId: string, input: RegisterVersionInput): Promise<void> {
  await db
    .update(documents)
    .set({
      title: input.title,
      lastSeenAt: input.fetchedAt,
      deletedAt: null,
      updatedAt: sql`now()`,
    })
    .where(eq(documents.id, documentId));
}
