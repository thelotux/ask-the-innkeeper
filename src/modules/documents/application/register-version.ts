import { randomUUID } from "node:crypto";
import type { Db, Tx } from "@platform/db/client";
import type { FileStorage } from "@platform/storage/file-storage";
import { and, desc, eq, max, ne, sql } from "drizzle-orm";
import { documents, documentVersions } from "../infra/schema";
import type { VersionNotifier } from "./ports";

export interface RegisterVersionInput {
  sourceId: string;
  crawlRunId: string | null;
  /** The page's canonical URL (as the crawler produces it). */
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
  /** Non-blocking errors (e.g. a failed notification: reconciliation recovers it). */
  onWarning?: (message: string, error: unknown) => void;
}

/**
 * Hash of a page's latest version that has not failed. A `failed` version doesn't count: if the
 * content is unchanged, the next crawl creates a new version and ingestion is retried on its own.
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
 * Registers a downloaded page. If the content is unchanged it only updates "last seen"; otherwise
 * it saves the file to storage, creates a `fetched` version and, after the commit, notifies
 * ingestion. A page marked as gone that comes back becomes visible again.
 */
export async function registerVersion(
  deps: DocumentsDeps,
  input: RegisterVersionInput,
): Promise<RegisterVersionResult> {
  const { db } = deps;

  // Fast path, without a transaction: the most common case is "page unchanged".
  const [existing] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.sourceId, input.sourceId), eq(documents.url, input.url)))
    .limit(1);
  if (existing && (await lastGoodHash(db, existing.id)) === input.contentHash) {
    await markSeen(db, existing.id, input);
    return { outcome: "unchanged", documentId: existing.id };
  }

  // 1. The file first: if the transaction then fails an orphan file is left, which is harmless.
  const versionId = randomUUID();
  const storageKey = `${input.sourceId}/${versionId}.${input.kind}`;
  await deps.storage.put(storageKey, input.body, input.contentType);

  // 2. Page and version in a single transaction.
  const result = await db.transaction(async (tx): Promise<RegisterVersionResult> => {
    // The upsert locks the page row until the commit: two parallel registrations of the same page
    // are serialised and don't produce duplicate version numbers.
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

    // Check again inside the transaction: another registration may have saved the same content in
    // the meantime.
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

  // 3. After the commit: if the notification fails, the version stays `fetched` and reconciliation
  //    queues it again.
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
