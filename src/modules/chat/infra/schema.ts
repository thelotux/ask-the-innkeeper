import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../../identity/infra/schema";
import { chunks } from "../../ingestion/infra/schema";

export const messageRole = pgEnum("message_role", ["user", "assistant"]);
export const messageStatus = pgEnum("message_status", [
  "streaming",
  "completed",
  "interrupted",
  "failed",
]);

/**
 * Una conversazione con la guida.
 * `userId` è vuoto fino a M6: oggi la chat si usa solo con il token admin temporaneo.
 */
export const conversations = pgTable(
  "conversations",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().references(() => users.id, { onDelete: "cascade" }),
    title: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("conversations_user_id_idx").on(t.userId)],
);

/** Richiesta di ricerca prodotta dalla riscrittura (o la domanda così com'è). */
export interface SearchRequest {
  query: string;
  keywords: string[];
  properNouns: string[];
  /**
   * Le sedi nominate nella domanda ("RIVA9 · RIVA9 Pescara"): la ricerca si limita a loro.
   * Assente se la domanda non nomina città o sedi note.
   */
  locations?: string[];
  /** Limite di estratti per ristorante; assente se la domanda ne riguarda uno solo. */
  maxPerRestaurant?: number;
  /** Da dove viene: il modello di riscrittura, la domanda originale, il ripiego dopo un errore. */
  source: "rewrite" | "original" | "fallback";
}

/** Millisecondi di ogni passo fino al primo token, e il totale. */
export interface MessageTimings {
  rewriteMs?: number;
  embedMs?: number;
  dbMs?: number;
  rerankMs?: number;
  firstTokenMs?: number;
  totalMs?: number;
}

export interface MessageModels {
  rewrite?: string;
  answer?: string;
  rerank?: string;
  embedding?: string;
}

export interface MessageUsage {
  rewrite?: { promptTokens: number; completionTokens: number; cost?: number };
  answer?: { promptTokens: number; completionTokens: number; cost?: number };
}

/**
 * Un messaggio. Quello dell'assistente nasce `streaming` e si scrive una volta sola alla fine
 * (`completed`, `interrupted` se il client si disconnette, `failed` se qualcosa si rompe):
 * i token non si salvano uno per uno.
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid().primaryKey().defaultRandom(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** Ordine nella conversazione, da 1. */
    seq: integer().notNull(),
    role: messageRole().notNull(),
    content: text().notNull().default(""),
    status: messageStatus().notNull(),
    searchRequest: jsonb().$type<SearchRequest>(),
    promptId: text(),
    promptVersion: integer(),
    models: jsonb().$type<MessageModels>(),
    usage: jsonb().$type<MessageUsage>(),
    timings: jsonb().$type<MessageTimings>(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    unique("messages_conversation_seq_unique").on(t.conversationId, t.seq),
    index("messages_streaming_idx").on(t.createdAt).where(sql`${t.status} = 'streaming'`),
  ],
);

/**
 * Una pagina di origine della risposta: quelle degli estratti dati al modello, con la posizione
 * nel ranking (`marker`). Nel testo non ci sono numeri di citazione.
 * `url` e `heading` si copiano al momento della risposta: se il chunk sparisce (nuova versione
 * della pagina) `chunkId` diventa null ma la fonte resta leggibile.
 */
export const messageCitations = pgTable(
  "message_citations",
  {
    id: uuid().primaryKey().defaultRandom(),
    messageId: uuid()
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    chunkId: uuid().references(() => chunks.id, { onDelete: "set null" }),
    marker: integer().notNull(),
    url: text().notNull(),
    heading: text(),
    score: real(),
  },
  (t) => [unique("message_citations_message_marker_unique").on(t.messageId, t.marker)],
);
