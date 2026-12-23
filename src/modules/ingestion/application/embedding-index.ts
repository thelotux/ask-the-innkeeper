import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { Db } from "@platform/db/client";
import { isUniqueViolation } from "@platform/db/errors";
import { eq, sql } from "drizzle-orm";
import { EMBEDDING_DIMENSION, embeddingIndexes } from "../infra/schema";

export class EmbeddingIndexMismatchError extends Error {}

/**
 * The index to write vectors to: the `active` one, which must belong to the configured model.
 * On first run there is none: it is created already active (there is nothing to replace).
 * If the active index belongs to another model it stops: changing model means building a new index
 * next to the old one and then swapping them (re-indexing), not mixing vectors.
 */
export async function resolveActiveIndex(db: Db, embedder: EmbeddingProvider): Promise<string> {
  if (embedder.dimension !== EMBEDDING_DIMENSION) {
    throw new EmbeddingIndexMismatchError(
      `Il modello ${embedder.model} ha ${embedder.dimension} dimensioni, la tabella dei vettori ${EMBEDDING_DIMENSION}`,
    );
  }
  const findActive = async () =>
    (
      await db.select().from(embeddingIndexes).where(eq(embeddingIndexes.status, "active")).limit(1)
    )[0];

  let active = await findActive();
  if (!active) {
    try {
      await db.insert(embeddingIndexes).values({
        provider: embedder.provider,
        model: embedder.model,
        dimension: embedder.dimension,
        status: "active",
        activatedAt: sql`now()`,
      });
    } catch (error) {
      // Another job created it at the same moment.
      if (!isUniqueViolation(error)) throw error;
    }
    active = await findActive();
  }
  if (!active) throw new Error("Nessun indice di embedding attivo");
  if (
    active.provider !== embedder.provider ||
    active.model !== embedder.model ||
    active.dimension !== embedder.dimension
  ) {
    throw new EmbeddingIndexMismatchError(
      `L'indice attivo è ${active.provider}/${active.model} (${active.dimension}), ` +
        `il worker è configurato con ${embedder.provider}/${embedder.model} (${embedder.dimension})`,
    );
  }
  return active.id;
}
