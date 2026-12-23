import type { VersionToProcess } from "@modules/documents";
import { locationOfChunk, lockLocations } from "@modules/sources";
import type { Db } from "@platform/db/client";
import { eq } from "drizzle-orm";
import { chunkMarkdown, contextHeaderOf, type MarkdownChunk } from "../domain/chunk-markdown";
import { htmlToMarkdown } from "../domain/html-to-markdown";
import { chunkEmbeddings, chunks } from "../infra/schema";

/** The steps shared by first processing (`ingestVersion`) and reprocessing (`reindexVersion`). */

export interface Piece extends MarkdownChunk {
  contextHeader: string;
}

/** The home page is the page at the site's root URL: it keeps its footer (see htmlToMarkdown). */
function isHomepage(url: string, rootUrl: string): boolean {
  const path = (u: string) => new URL(u).pathname.replace(/\/+$/, "");
  return path(url) === path(rootUrl);
}

export function htmlPageToMarkdown(body: Uint8Array, url: string, rootUrl: string): string {
  return htmlToMarkdown(new TextDecoder().decode(body), { isHomepage: isHomepage(url, rootUrl) });
}

/** The chunks of a clean text, each with the header restaurant · page · section. */
export function piecesOf(
  markdown: string,
  page: { restaurantName: string; pageTitle: string | null },
): Piece[] {
  return chunkMarkdown(markdown).map((chunk) => ({
    ...chunk,
    contextHeader: contextHeaderOf({ ...page, heading: chunk.heading }),
  }));
}

/** The text sent to the embedding model. */
export const embeddingTextOf = (piece: Piece) => `${piece.contextHeader}\n\n${piece.content}`;

/** Replaces a version's chunks and vectors in one short transaction. */
export async function replaceChunks(
  db: Db,
  input: { version: VersionToProcess; indexId: string; pieces: Piece[]; vectors: number[][] },
): Promise<void> {
  const { version, pieces, vectors } = input;
  await db.transaction(async (tx) => {
    // Each chunk's location, using the site's known locations. Every extraction reassigns them all.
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
