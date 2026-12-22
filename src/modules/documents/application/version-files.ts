import type { Db } from "@platform/db/client";
import { and, eq } from "drizzle-orm";
import { documents, documentVersions } from "../infra/schema";

/**
 * Chiave del testo pulito di una versione (Markdown), accanto al file originale:
 * `<sourceId>/<versionId>.html` → `<sourceId>/<versionId>.md`. Lo scrive l'ingestion; la pulizia
 * delle versioni vecchie cancella entrambi i file.
 */
export function cleanTextKeyOf(storageKey: string): string {
  return storageKey.replace(/\.[^./]+$/, "") + ".md";
}

export interface VersionToProcess {
  versionId: string;
  documentId: string;
  sourceId: string;
  url: string;
  title: string | null;
  storageKey: string;
  contentType: string;
}

/** Quello che serve all'ingestion per elaborare una versione, o `undefined` se non esiste. */
export async function getVersionToProcess(
  db: Db,
  versionId: string,
): Promise<VersionToProcess | undefined> {
  const [row] = await db
    .select({
      versionId: documentVersions.id,
      documentId: documentVersions.documentId,
      sourceId: documentVersions.sourceId,
      url: documents.url,
      title: documents.title,
      storageKey: documentVersions.storageKey,
      contentType: documentVersions.contentType,
    })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(eq(documentVersions.id, versionId))
    .limit(1);
  return row;
}

/** Le versioni attive di un sito: quelle che la ricerca vede. */
export async function listActiveVersions(
  db: Db,
  sourceId: string,
): Promise<{ versionId: string; url: string }[]> {
  return db
    .select({ versionId: documentVersions.id, url: documents.url })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(and(eq(documentVersions.sourceId, sourceId), eq(documentVersions.status, "active")))
    .orderBy(documents.url);
}
