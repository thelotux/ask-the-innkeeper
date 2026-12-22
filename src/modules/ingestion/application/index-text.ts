import type { VersionToProcess } from "@modules/documents";
import { locationOfChunk, lockLocations } from "@modules/sources";
import type { Db } from "@platform/db/client";
import { eq } from "drizzle-orm";
import { chunkMarkdown, contextHeaderOf, type MarkdownChunk } from "../domain/chunk-markdown";
import { htmlToMarkdown } from "../domain/html-to-markdown";
import { chunkEmbeddings, chunks } from "../infra/schema";

/** I passi comuni alla prima elaborazione (`ingestVersion`) e alla rielaborazione (`reindexVersion`). */

export interface Piece extends MarkdownChunk {
  contextHeader: string;
}

/** La homepage è la pagina dell'URL radice del sito: tiene il footer (vedi htmlToMarkdown). */
function isHomepage(url: string, rootUrl: string): boolean {
  const path = (u: string) => new URL(u).pathname.replace(/\/+$/, "");
  return path(url) === path(rootUrl);
}

export function htmlPageToMarkdown(body: Uint8Array, url: string, rootUrl: string): string {
  return htmlToMarkdown(new TextDecoder().decode(body), { isHomepage: isHomepage(url, rootUrl) });
}

/** I chunk di un testo pulito, ciascuno con l'intestazione ristorante · pagina · sezione. */
export function piecesOf(
  markdown: string,
  page: { restaurantName: string; pageTitle: string | null },
): Piece[] {
  return chunkMarkdown(markdown).map((chunk) => ({
    ...chunk,
    contextHeader: contextHeaderOf({ ...page, heading: chunk.heading }),
  }));
}

/** Il testo che va al modello di embedding. */
export const embeddingTextOf = (piece: Piece) => `${piece.contextHeader}\n\n${piece.content}`;

/** Sostituisce chunk e vettori di una versione in una transazione breve. */
export async function replaceChunks(
  db: Db,
  input: { version: VersionToProcess; indexId: string; pieces: Piece[]; vectors: number[][] },
): Promise<void> {
  const { version, pieces, vectors } = input;
  await db.transaction(async (tx) => {
    // La sede di ogni chunk, con le sedi note del sito. A ogni estrazione si riassegnano tutte.
    const locations = await lockLocations(tx, version.sourceId);
    await tx.delete(chunks).where(eq(chunks.versionId, version.versionId));
    const saved = await tx
      .insert(chunks)
      .values(
        pieces.map((piece) => ({
          sourceId: version.sourceId,
          documentId: version.documentId,
          versionId: version.versionId,
          ordinal: piece.ordinal,
          locationId: locationOfChunk(
            { url: version.url, pageTitle: version.title, heading: piece.heading },
            locations,
          ),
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
        embeddingIndexId: input.indexId,
        embedding: vectors[row.ordinal] ?? [],
      })),
    );
  });
}
