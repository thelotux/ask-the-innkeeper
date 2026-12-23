import type { Db } from "@platform/db/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { documents, documentVersions } from "../infra/schema";

/**
 * Life cycle of a version:
 *   fetched → processing → ready → active → superseded
 *   fetched | processing → failed
 * Only `documents` writes these tables: ingestion calls these functions.
 */

export class VersionStateError extends Error {}

/**
 * Ingestion starts processing the version. It also accepts `processing`, because a job resumed
 * after a crash restarts from the same state. Returns `false` if the version is already past that
 * (ready, active, …): the job is a duplicate and must do nothing.
 */
export async function startProcessing(db: Db, versionId: string): Promise<boolean> {
  const updated = await db
    .update(documentVersions)
    .set({ status: "processing" })
    .where(
      and(
        eq(documentVersions.id, versionId),
        inArray(documentVersions.status, ["fetched", "processing"]),
      ),
    )
    .returning({ id: documentVersions.id });
  return updated.length > 0;
}

/**
 * Ingestion is done: clean text, chunks and embeddings are saved and the version can be activated.
 */
export async function markReady(db: Db, versionId: string): Promise<void> {
  const updated = await db
    .update(documentVersions)
    .set({ status: "ready" })
    .where(and(eq(documentVersions.id, versionId), eq(documentVersions.status, "processing")))
    .returning({ id: documentVersions.id });
  if (updated.length === 0) {
    throw new VersionStateError(`La versione ${versionId} non è in elaborazione`);
  }
}

/** Processing failed for good (retries exhausted). */
export async function markFailed(db: Db, versionId: string, error: string): Promise<void> {
  await db
    .update(documentVersions)
    .set({ status: "failed", error })
    .where(
      and(
        eq(documentVersions.id, versionId),
        inArray(documentVersions.status, ["fetched", "processing"]),
      ),
    );
}

/**
 * Makes a `ready` version searchable: the only way to change what the RAG sees.
 * In one transaction: the previously active version becomes `superseded`, this one `active`, and
 * the page points to it.
 */
export async function activateVersion(db: Db, versionId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [version] = await tx
      .select({ documentId: documentVersions.documentId, status: documentVersions.status })
      .from(documentVersions)
      .where(eq(documentVersions.id, versionId))
      .for("update");
    if (!version) throw new VersionStateError(`Versione ${versionId} inesistente`);
    if (version.status === "active") return;
    if (version.status !== "ready") {
      throw new VersionStateError(
        `Solo una versione ready si può attivare: ${versionId} è ${version.status}`,
      );
    }

    // Turn the old one off first: the unique index allows a single active version per page.
    await tx
      .update(documentVersions)
      .set({ status: "superseded" })
      .where(
        and(
          eq(documentVersions.documentId, version.documentId),
          eq(documentVersions.status, "active"),
        ),
      );
    await tx
      .update(documentVersions)
      .set({ status: "active", activatedAt: sql`now()` })
      .where(eq(documentVersions.id, versionId));
    await tx
      .update(documents)
      .set({ activeVersionId: versionId, updatedAt: sql`now()` })
      .where(eq(documents.id, version.documentId));
  });
}

/**
 * Whether the site still has versions to process (`fetched` or `processing`). When none are left,
 * the ingestion of a crawl is over and the site's locations can be extracted again.
 */
export async function hasPendingVersions(db: Db, sourceId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: documentVersions.id })
    .from(documentVersions)
    .where(
      and(
        eq(documentVersions.sourceId, sourceId),
        inArray(documentVersions.status, ["fetched", "processing"]),
      ),
    )
    .limit(1);
  return row !== undefined;
}
