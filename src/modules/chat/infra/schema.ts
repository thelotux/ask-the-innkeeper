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
 * A conversation with the guide.
 * `userId` is empty until M6: for now the chat only works with the temporary admin token.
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

/** Search request produced by the rewriting step (or the question as it is). */
export interface SearchRequest {
  query: string;
  keywords: string[];
  properNouns: string[];
  /**
   * The locations named in the question ("RIVA9 · RIVA9 Pescara"): the search is limited to them.
   * Absent if the question names no known city or location.
   */
  locations?: string[];
  /** Limit on excerpts per restaurant; absent if the question is about a single one. */
  maxPerRestaurant?: number;
  /**
   * Where it comes from: the rewriting model, the original question, or the fallback after an
   * error.
   */
  source: "rewrite" | "original" | "fallback";
}

/** Milliseconds for each step up to the first token, and the total. */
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
 * A message. The assistant's starts as `streaming` and is written only once, at the end
 * (`completed`, `interrupted` if the client disconnects or the model stops before the end, `failed`
 * if something breaks): tokens are not saved one by one.
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid().primaryKey().defaultRandom(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** Order within the conversation, from 1. */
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
 * A page the answer comes from: those of the excerpts given to the model, with their position in
 * the ranking (`marker`). The text itself has no citation numbers.
 * `url` and `heading` are copied when the answer is written: if the chunk goes away (a new version
 * of the page) `chunkId` becomes null but the source stays readable.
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
