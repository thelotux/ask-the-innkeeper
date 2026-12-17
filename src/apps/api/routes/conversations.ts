import {
  answerQuestion,
  type ChatDeps,
  type ChatEvent,
  ConversationNotFoundError,
  createConversation,
  getConversation,
} from "@modules/chat";
import { requireRole } from "@platform/http/auth";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

const idParams = z.object({ id: z.uuid() });
const messageBody = z.object({ question: z.string().trim().min(1).max(2000) });

export type ConversationsRoutesOptions = ChatDeps;

/**
 * Rotte della chat. Fino a M6 servono il token admin (ogni domanda costa chiamate a
 * pagamento: una chat aperta a chiunque spenderebbe soldi) e le conversazioni non hanno utente.
 * In M6 diventano `requireRole("user")` e ogni utente vede solo le sue.
 */
export const conversationsRoutes: FastifyPluginAsync<ConversationsRoutesOptions> = async (
  app,
  deps,
) => {
  const guard = { preHandler: requireRole("admin") };

  app.post("/conversations", guard, async (request, reply) => {
    const { id } = await createConversation(deps.db, { userId: request.auth?.userId ?? null });
    return reply.code(201).send({ conversationId: id });
  });

  app.get("/conversations/:id", guard, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "not_found" });
    const conversation = await getConversation(
      deps.db,
      params.data.id,
      request.auth?.userId ?? null,
    );
    if (!conversation) return reply.code(404).send({ error: "not_found" });
    return conversation;
  });

  /**
   * Invia una domanda e riceve la risposta in streaming (Server-Sent Events):
   * `start` → `sources` → `delta`… → `done`. Chiudere la connessione interrompe la risposta.
   */
  app.post("/conversations/:id/messages", guard, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "not_found" });
    const body = messageBody.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: body.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    const userId = request.auth?.userId ?? null;
    if (!(await getConversation(deps.db, params.data.id, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }

    // Da qui la risposta la scriviamo noi, un evento alla volta.
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const controller = new AbortController();
    raw.on("close", () => {
      if (!raw.writableFinished) controller.abort();
    });
    const send = (event: ChatEvent) => {
      if (raw.writableEnded || raw.destroyed) return;
      const { type, ...data } = event;
      raw.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      await answerQuestion(
        deps,
        {
          conversationId: params.data.id,
          userId,
          question: body.data.question,
          signal: controller.signal,
        },
        send,
      );
    } catch (error) {
      // Conversazione eliminata tra il controllo e l'inizio, o errore prima della risposta.
      const status = error instanceof ConversationNotFoundError ? "not_found" : "failed";
      if (status === "failed") request.log.error({ err: error }, "chat non riuscita");
      send({ type: "done", status: "failed", citations: [], timings: {}, error: status });
    } finally {
      raw.end();
    }
  });
};
