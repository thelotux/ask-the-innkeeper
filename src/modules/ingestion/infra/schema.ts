import { type SQL, sql } from "drizzle-orm";
import {
  customType,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { documents, documentVersions } from "../../documents/infra/schema";
import { sourceLocations, sources } from "../../sources/infra/schema";

/**
 * Size of the vectors in `chunk_embeddings`. pgvector columns have a fixed size: a model with a
 * different size will get its own table (open point from M3, changing model).
 * 1536 = openai/text-embedding-3-small. The HNSW index on `vector` supports up to 2000 dimensions.
 */
export const EMBEDDING_DIMENSION = 1536;

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

export const embeddingIndexStatus = pgEnum("embedding_index_status", [
  "building",
  "active",
  "retired",
]);

/** An embedding model an index is built with. At most one is `active`. */
export const embeddingIndexes = pgTable(
  "embedding_indexes",
  {
    id: uuid().primaryKey().defaultRandom(),
    provider: text().notNull(),
    model: text().notNull(),
    dimension: integer().notNull(),
    status: embeddingIndexStatus().notNull().default("building"),
    activatedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("embedding_indexes_one_active").on(t.status).where(sql`${t.status} = 'active'`),
    unique("embedding_indexes_model_unique").on(t.provider, t.model, t.dimension),
  ],
);

/**
 * A piece of a page version, the unit search returns.
 * `context_header` (restaurant · page · section) is prepended to the content for embedding and
 * full-text search: on its own, "Pizza fritta 4,50 €" doesn't say which restaurant it is about.
 */
export const chunks = pgTable(
  "chunks",
  {
    id: uuid().primaryKey().defaultRandom(),
    sourceId: uuid()
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    documentId: uuid()
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    versionId: uuid()
      .notNull()
      .references(() => documentVersions.id, { onDelete: "cascade" }),
    /**
     * The location the chunk is about; null = applies to the whole restaurant (history, generic
     * home page, sites with a single location). Assigned by comparing URL, title and section with
     * the site's locations.
     */
    locationId: uuid().references(() => sourceLocations.id, { onDelete: "set null" }),
    ordinal: integer().notNull(),
    /** The section's heading path, e.g. "Il menù › Antipasti". */
    heading: text(),
    content: text().notNull(),
    contextHeader: text().notNull(),
    tokenCount: integer().notNull(),
    /** Italian full-text search over header and content. */
    searchText: tsvector()
      .notNull()
      .generatedAlwaysAs(
        (): SQL => sql`to_tsvector('italian', ${chunks.contextHeader} || ' ' || ${chunks.content})`,
      ),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("chunks_version_ordinal_unique").on(t.versionId, t.ordinal),
    index("chunks_version_id_idx").on(t.versionId),
    index("chunks_location_id_idx").on(t.locationId),
    index("chunks_search_text_idx").using("gin", t.searchText),
  ],
);

/** A chunk's vector in an index: the same chunk has one vector per index. */
export const chunkEmbeddings = pgTable(
  "chunk_embeddings",
  {
    chunkId: uuid().notNull(),
    embeddingIndexId: uuid().notNull(),
    embedding: vector({ dimensions: EMBEDDING_DIMENSION }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chunkId, t.embeddingIndexId] }),
    foreignKey({ columns: [t.chunkId], foreignColumns: [chunks.id] }).onDelete("cascade"),
    foreignKey({
      columns: [t.embeddingIndexId],
      foreignColumns: [embeddingIndexes.id],
    }).onDelete("cascade"),
    index("chunk_embeddings_hnsw_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);
