import type { Db } from "@platform/db/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { documents, documentVersions } from "../infra/schema";

/**
 * Ciclo di vita di una versione:
 *   fetched → processing → ready → active → superseded
 *   fetched | processing → failed
 * Solo `documents` scrive queste tabelle: l'ingestion chiama queste funzioni.
 */

export class VersionStateError extends Error {}

/**
 * L'ingestion inizia a elaborare la versione. Accetta anche `processing`, perché un job
 * ripreso dopo un crash riparte dallo stesso stato. Restituisce `false` se la versione è già
 * oltre (ready, active, …): il job è un doppione e non deve fare nulla.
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
 * L'ingestion ha finito: la versione può essere attivata. In M2 vuol dire testo pulito salvato;
 * da M3 anche chunk ed embedding pronti.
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

/** L'elaborazione è fallita in modo definitivo (ritentativi esauriti). */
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
 * Rende interrogabile una versione `ready`: l'unico modo per cambiare ciò che il RAG vede.
 * In una transazione: la versione attiva precedente diventa `superseded`, questa `active`,
 * e la pagina punta a questa.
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

    // Prima si spegne la vecchia: l'indice unico ammette una sola versione active per pagina.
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
 * Se il sito ha versioni ancora da elaborare (`fetched` o `processing`). Quando non ne ha più,
 * l'ingestion di un crawl è finita: si possono rifare le sedi del sito.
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
