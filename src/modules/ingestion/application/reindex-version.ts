import { cleanTextKeyOf, getVersionToProcess } from "@modules/documents";
import { getSourceProfile } from "@modules/sources";
import { eq } from "drizzle-orm";
import { chunks } from "../infra/schema";
import { resolveActiveIndex } from "./embedding-index";
import { embeddingTextOf, htmlPageToMarkdown, piecesOf, replaceChunks } from "./index-text";
import type { IngestionDeps } from "./ingest-version";

export type ReindexVersionResult =
  | { outcome: "skipped"; reason: string }
  | { outcome: "unchanged" }
  | {
      outcome: "changed";
      chunksBefore: number;
      chunksAfter: number;
      /** Lines of text added and removed, to check the effect of a change. */
      added: string[];
      removed: string[];
    };

/** Lines of `a` that are not in `b`, counting repetitions. */
function linesMissingFrom(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const line of b) left.set(line, (left.get(line) ?? 0) + 1);
  return a.filter((line) => {
    const count = left.get(line) ?? 0;
    left.set(line, count - 1);
    return count <= 0;
  });
}

const linesOf = (rows: { content: string }[]) =>
  rows.flatMap((row) => row.content.split("\n").map((line) => line.trim())).filter(Boolean);

/**
 * Rebuilds the clean text, chunks and vectors of an active version from the saved original file.
 * Needed when the cleaning or chunking rules change, because an unchanged page is never processed
 * again. The version stays active and the chunks are replaced in a single transaction: the chat
 * sees the old ones or the new ones, never an empty page.
 * PDFs are not transcribed again (it costs money and the result can change): the saved
 * transcription is split again.
 */
export async function reindexVersion(
  deps: Pick<IngestionDeps, "db" | "storage" | "embedder">,
  versionId: string,
  options: { dryRun?: boolean } = {},
): Promise<ReindexVersionResult> {
  const version = await getVersionToProcess(deps.db, versionId);
  if (!version) return { outcome: "skipped", reason: "versione inesistente" };
  const source = await getSourceProfile(deps.db, version.sourceId);
  if (!source) return { outcome: "skipped", reason: "sito inesistente" };

  const textKey = cleanTextKeyOf(version.storageKey);
  const isPdf = version.contentType.includes("pdf");
  const markdown = isPdf
    ? new TextDecoder().decode(await deps.storage.get(textKey))
    : htmlPageToMarkdown(await deps.storage.get(version.storageKey), version.url, source.rootUrl);
  const pieces = piecesOf(markdown, {
    restaurantName: source.restaurantName,
    pageTitle: version.title,
  });
  // Better the previous chunks than a page with no text.
  if (pieces.length === 0) return { outcome: "skipped", reason: "nessun testo da indicizzare" };

  const before = await deps.db
    .select({ content: chunks.content, contextHeader: chunks.contextHeader })
    .from(chunks)
    .where(eq(chunks.versionId, versionId))
    .orderBy(chunks.ordinal);
  const same =
    before.length === pieces.length &&
    pieces.every(
      (p, i) => p.content === before[i]?.content && p.contextHeader === before[i]?.contextHeader,
    );
  if (same) return { outcome: "unchanged" };

  if (!options.dryRun) {
    const indexId = await resolveActiveIndex(deps.db, deps.embedder);
    const vectors = await deps.embedder.embedDocuments(pieces.map(embeddingTextOf));
    if (!isPdf) {
      await deps.storage.put(
        textKey,
        new TextEncoder().encode(markdown),
        "text/markdown; charset=utf-8",
      );
    }
    await replaceChunks(deps.db, { version, indexId, pieces, vectors });
  }
  const [oldLines, newLines] = [linesOf(before), linesOf(pieces)];
  return {
    outcome: "changed",
    chunksBefore: before.length,
    chunksAfter: pieces.length,
    added: linesMissingFrom(newLines, oldLines),
    removed: linesMissingFrom(oldLines, newLines),
  };
}
