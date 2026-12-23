import type { Db } from "@platform/db/client";
import { and, eq } from "drizzle-orm";
import { documents, documentVersions } from "../infra/schema";

/**
 * Key of a version's clean text (Markdown), next to the original file:
 * `<sourceId>/<versionId>.html` → `<sourceId>/<versionId>.md`. Ingestion writes it; pruning old
 * versions deletes both files.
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

/** What ingestion needs to process a version, or `undefined` if it doesn't exist. */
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

/** A site's active versions: the ones search can see. */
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
