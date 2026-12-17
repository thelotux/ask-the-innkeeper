import {
  activateVersion,
  cleanTextKeyOf,
  getVersionToProcess,
  markFailed,
  markReady,
  startProcessing,
} from "@modules/documents";
import { getSourceProfile } from "@modules/sources";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { Db } from "@platform/db/client";
import type { FileStorage } from "@platform/storage/file-storage";
import { eq } from "drizzle-orm";
import { chunkMarkdown, contextHeaderOf } from "../domain/chunk-markdown";
import { htmlToMarkdown } from "../domain/html-to-markdown";
import { pdfToMarkdown } from "../domain/pdf-to-markdown";
import { chunkEmbeddings, chunks } from "../infra/schema";
import { resolveActiveIndex } from "./embedding-index";

export interface IngestionDeps {
  db: Db;
  storage: FileStorage;
  embedder: EmbeddingProvider;
}

export type IngestVersionResult =
  | { outcome: "skipped"; reason: string }
  | { outcome: "failed"; reason: string }
  | { outcome: "active"; chunks: number; tokens: number; characters: number };

const shorten = (text: string) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);

/** La homepage è la pagina dell'URL radice del sito: tiene il footer (vedi htmlToMarkdown). */
function isHomepage(url: string, rootUrl: string): boolean {
  const path = (u: string) => new URL(u).pathname.replace(/\/+$/, "");
  return path(url) === path(rootUrl);
}

/**
 * Elabora una versione scaricata e la rende interrogabile:
 * 1. estrae il testo (HTML o PDF), toglie il rumore e salva il Markdown accanto all'originale;
 * 2. lo divide in chunk per sezione, ciascuno con l'intestazione ristorante · pagina · sezione;
 * 3. calcola gli embedding (fuori da ogni transazione: è la parte lenta);
 * 4. in una transazione breve sostituisce chunk e vettori della versione;
 * 5. la versione diventa `ready` e poi `active`: da qui il RAG vede questa e non la precedente.
 * Idempotente per versionId: una versione già oltre `processing` non si rielabora.
 * Una pagina senza testo fallisce subito (ritentare non cambierebbe nulla); un errore
 * temporaneo (storage, database) si rilancia, e all'ultimo tentativo la versione diventa `failed`.
 */
export async function ingestVersion(
  deps: IngestionDeps,
  versionId: string,
  options: { isLastAttempt: boolean },
): Promise<IngestVersionResult> {
  if (!(await startProcessing(deps.db, versionId))) {
    return { outcome: "skipped", reason: "versione già elaborata o inesistente" };
  }
  try {
    const version = await getVersionToProcess(deps.db, versionId);
    if (!version) return { outcome: "skipped", reason: "versione inesistente" };
    const source = await getSourceProfile(deps.db, version.sourceId);
    if (!source) return { outcome: "skipped", reason: "sito inesistente" };
    const indexId = await resolveActiveIndex(deps.db, deps.embedder);

    const body = await deps.storage.get(version.storageKey);
    const markdown = version.contentType.includes("pdf")
      ? await pdfToMarkdown(body)
      : htmlToMarkdown(new TextDecoder().decode(body), {
          isHomepage: isHomepage(version.url, source.rootUrl),
        });

    if (!markdown) {
      const reason = "nessun testo dopo la pulizia (pagina vuota, solo immagini o solo JavaScript)";
      await markFailed(deps.db, versionId, reason);
      return { outcome: "failed", reason };
    }

    const textKey = cleanTextKeyOf(version.storageKey);
    await deps.storage.put(
      textKey,
      new TextEncoder().encode(markdown),
      "text/markdown; charset=utf-8",
    );

    const pieces = chunkMarkdown(markdown).map((chunk) => ({
      ...chunk,
      contextHeader: contextHeaderOf({
        restaurantName: source.restaurantName,
        pageTitle: version.title,
        heading: chunk.heading,
      }),
    }));
    const vectors = await deps.embedder.embedDocuments(
      pieces.map((piece) => `${piece.contextHeader}\n\n${piece.content}`),
    );

    await deps.db.transaction(async (tx) => {
      // Un tentativo precedente può aver salvato una parte: si riparte da zero.
      await tx.delete(chunks).where(eq(chunks.versionId, versionId));
      const saved = await tx
        .insert(chunks)
        .values(
          pieces.map((piece) => ({
            sourceId: version.sourceId,
            documentId: version.documentId,
            versionId,
            ordinal: piece.ordinal,
            heading: piece.heading,
            content: piece.content,
            contextHeader: piece.contextHeader,
            tokenCount: piece.tokenCount,
          })),
        )
        .returning({ id: chunks.id, ordinal: chunks.ordinal });
      await tx.insert(chunkEmbeddings).values(
        saved.map((row) => ({
          chunkId: row.id,
          embeddingIndexId: indexId,
          embedding: vectors[row.ordinal] ?? [],
        })),
      );
    });

    await markReady(deps.db, versionId);
    await activateVersion(deps.db, versionId);
    return {
      outcome: "active",
      chunks: pieces.length,
      tokens: pieces.reduce((sum, piece) => sum + piece.tokenCount, 0),
      characters: markdown.length,
    };
  } catch (error) {
    if (options.isLastAttempt) {
      await markFailed(deps.db, versionId, shorten((error as Error).message));
    }
    throw error;
  }
}
