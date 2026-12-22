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
 * Dimensione dei vettori di `chunk_embeddings`. pgvector ha colonne a dimensione fissa:
 * un modello con un'altra dimensione avrà una tabella sua (punto aperto di M3, cambio modello).
 * 1536 = openai/text-embedding-3-small. L'indice HNSW su `vector` arriva a 2000 dimensioni.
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

/** Un modello di embedding con cui è costruito un indice. Al massimo uno `active`. */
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
 * Un pezzo di una versione di pagina, l'unità che la ricerca restituisce.
 * `context_header` (ristorante · pagina · sezione) si antepone al contenuto per l'embedding e
 * per la ricerca testuale: da solo "Pizza fritta 4,50 €" non dice di quale ristorante parla.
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
     * La sede di cui parla il chunk; null = vale per tutto il ristorante (storia, home
     * generica, siti con una sola sede). Assegnata confrontando URL, titolo e sezione con
     * le sedi del sito.
     */
    locationId: uuid().references(() => sourceLocations.id, { onDelete: "set null" }),
    ordinal: integer().notNull(),
    /** Percorso dei titoli della sezione, es. "Il menù › Antipasti". */
    heading: text(),
    content: text().notNull(),
    contextHeader: text().notNull(),
    tokenCount: integer().notNull(),
    /** Ricerca testuale in italiano su intestazione e contenuto. */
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

/** Il vettore di un chunk in un indice: lo stesso chunk ha un vettore per ogni indice. */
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
