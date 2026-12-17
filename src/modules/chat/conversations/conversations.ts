import type { Db } from "@platform/db/client";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { stripCitationMarkers } from "../domain/citations";
import {
  conversations,
  type MessageModels,
  type MessageTimings,
  type MessageUsage,
  messageCitations,
  messages,
  type SearchRequest,
} from "../infra/schema";

export class ConversationNotFoundError extends Error {}

export async function createConversation(
  db: Db,
  input: { userId: string | null; title?: string | null } = { userId: null },
): Promise<{ id: string }> {
  const [row] = await db
    .insert(conversations)
    .values({ userId: input.userId, title: input.title ?? null })
    .returning({ id: conversations.id });
  if (!row) throw new Error("conversazione non creata");
  return row;
}

/** La conversazione, se esiste, non è eliminata e appartiene all'utente (null = admin, fino a M6). */
async function findConversation(db: Db, conversationId: string, userId: string | null) {
  const [row] = await db
    .select({ id: conversations.id, title: conversations.title })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        isNull(conversations.deletedAt),
        userId === null ? isNull(conversations.userId) : eq(conversations.userId, userId),
      ),
    )
    .limit(1);
  return row;
}

export interface ConversationView {
  id: string;
  title: string | null;
  messages: {
    id: string;
    seq: number;
    role: "user" | "assistant";
    content: string;
    status: "streaming" | "completed" | "interrupted" | "failed";
    createdAt: Date;
    /** Diagnosi della risposta: richiesta di ricerca e tempi (null per le domande). */
    searchRequest: SearchRequest | null;
    timings: MessageTimings | null;
    citations: { marker: number; url: string; heading: string | null; available: boolean }[];
  }[];
}

export async function getConversation(
  db: Db,
  conversationId: string,
  userId: string | null,
): Promise<ConversationView | undefined> {
  const conversation = await findConversation(db, conversationId, userId);
  if (!conversation) return undefined;
  const rows = await db
    .select({
      id: messages.id,
      seq: messages.seq,
      role: messages.role,
      content: messages.content,
      status: messages.status,
      createdAt: messages.createdAt,
      searchRequest: messages.searchRequest,
      timings: messages.timings,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.seq));
  const citations = rows.length
    ? await db
        .select()
        .from(messageCitations)
        .where(
          inArray(
            messageCitations.messageId,
            rows.map((r) => r.id),
          ),
        )
        .orderBy(asc(messageCitations.marker))
    : [];
  return {
    ...conversation,
    messages: rows.map((row) => ({
      ...row,
      citations: citations
        .filter((c) => c.messageId === row.id)
        .map((c) => ({
          marker: c.marker,
          url: c.url,
          heading: c.heading,
          // Il chunk non c'è più (pagina cambiata o eliminata): la citazione resta, segnalata.
          available: c.chunkId !== null,
        })),
    })),
  };
}

/** Gli ultimi messaggi completati (domande e risposte), dal più vecchio, per lo storico. */
export async function recentHistory(
  db: Db,
  conversationId: string,
  limit: number,
): Promise<{ role: "user" | "assistant"; content: string }[]> {
  const rows = await db
    .select({ role: messages.role, content: messages.content, status: messages.status })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.seq))
    .limit(limit * 2);
  // Le risposte non completate (interrotte, fallite) e le domande rimaste senza risposta
  // non entrano nello storico: confonderebbero la riscrittura e il modello.
  const usable = rows
    .reverse()
    .filter((r) => r.role === "user" || r.status === "completed")
    .filter((r, i, all) => r.role === "assistant" || all[i + 1]?.role === "assistant");
  return usable.slice(-limit).map(({ role, content }) => ({
    role,
    content: role === "assistant" ? stripCitationMarkers(content) : content,
  }));
}

/**
 * Registra la domanda e la risposta vuota in `streaming`, con numeri di sequenza consecutivi.
 * Il lock sulla riga della conversazione serializza due domande inviate insieme.
 */
export async function startExchange(
  db: Db,
  input: { conversationId: string; userId: string | null; question: string },
): Promise<{ userMessageId: string; assistantMessageId: string; isFirst: boolean }> {
  return db.transaction(async (tx) => {
    const [conversation] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, input.conversationId),
          isNull(conversations.deletedAt),
          input.userId === null
            ? isNull(conversations.userId)
            : eq(conversations.userId, input.userId),
        ),
      )
      .for("update");
    if (!conversation) throw new ConversationNotFoundError(input.conversationId);

    const [last] = await tx
      .select({ seq: sql<number>`coalesce(max(${messages.seq}), 0)` })
      .from(messages)
      .where(eq(messages.conversationId, input.conversationId));
    const seq = Number(last?.seq ?? 0);

    const inserted = await tx
      .insert(messages)
      .values([
        {
          conversationId: input.conversationId,
          seq: seq + 1,
          role: "user",
          content: input.question,
          status: "completed",
          completedAt: sql`now()`,
        },
        {
          conversationId: input.conversationId,
          seq: seq + 2,
          role: "assistant",
          status: "streaming",
        },
      ])
      .returning({ id: messages.id, role: messages.role });
    await tx
      .update(conversations)
      .set({
        updatedAt: sql`now()`,
        // Il titolo è la prima domanda, accorciata.
        ...(seq === 0 ? { title: input.question.slice(0, 80) } : {}),
      })
      .where(eq(conversations.id, input.conversationId));

    const userMessage = inserted.find((m) => m.role === "user");
    const assistantMessage = inserted.find((m) => m.role === "assistant");
    if (!userMessage || !assistantMessage) throw new Error("messaggi non creati");
    return {
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
      isFirst: seq === 0,
    };
  });
}

export interface FinishMessageInput {
  status: "completed" | "interrupted" | "failed";
  content: string;
  error?: string;
  searchRequest?: SearchRequest;
  prompt?: { id: string; version: number };
  models?: MessageModels;
  usage?: MessageUsage;
  timings?: MessageTimings;
  citations?: {
    marker: number;
    chunkId: string;
    url: string;
    heading: string | null;
    score: number | null;
  }[];
}

/**
 * Chiude la risposta: testo, stato, dati di diagnosi e citazioni in una transazione.
 * Agisce solo su un messaggio ancora `streaming`: se la riconciliazione l'ha già chiuso
 * come fallito, non lo si riscrive.
 */
export async function finishMessage(
  db: Db,
  messageId: string,
  input: FinishMessageInput,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(messages)
      .set({
        status: input.status,
        content: input.content,
        error: input.error ?? null,
        searchRequest: input.searchRequest ?? null,
        promptId: input.prompt?.id ?? null,
        promptVersion: input.prompt?.version ?? null,
        models: input.models ?? null,
        usage: input.usage ?? null,
        timings: input.timings ?? null,
        completedAt: sql`now()`,
      })
      .where(and(eq(messages.id, messageId), eq(messages.status, "streaming")))
      .returning({ id: messages.id });
    if (updated.length === 0) return false;
    if (input.citations && input.citations.length > 0) {
      await tx.insert(messageCitations).values(input.citations.map((c) => ({ ...c, messageId })));
    }
    return true;
  });
}

/** Ripara i messaggi rimasti `streaming` per un crash del server: diventano `failed`. */
export const STALE_STREAMING_MS = 5 * 60_000;

export async function failStaleStreamingMessages(db: Db): Promise<number> {
  const rows = await db
    .update(messages)
    .set({
      status: "failed",
      error: "risposta rimasta in streaming: processo interrotto",
      completedAt: sql`now()`,
    })
    .where(
      and(
        eq(messages.status, "streaming"),
        lt(messages.createdAt, sql`now() - make_interval(secs => ${STALE_STREAMING_MS / 1000})`),
      ),
    )
    .returning({ id: messages.id });
  return rows.length;
}
