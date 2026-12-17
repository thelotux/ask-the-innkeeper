import { timingSafeEqual } from "node:crypto";
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { FastifyAdapter } from "@bull-board/fastify";
import basicAuth from "@fastify/basic-auth";
import type { Queue } from "bullmq";
import type { FastifyPluginAsync } from "fastify";

export const BULL_BOARD_PATH = "/admin/queues";

export interface BullBoardOptions {
  queues: Queue[];
  username: string;
  password: string;
}

/** Confronto a tempo costante: il tempo di risposta non rivela quanti caratteri sono giusti. */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Dashboard delle code BullMQ (Bull Board) su /admin/queues, protetta da basic auth.
 * È un plugin Fastify: registrato con `app.register` vive in un contesto figlio, quindi
 * l'autenticazione vale solo per la dashboard, non per il resto dell'API.
 */
export const bullBoardPlugin: FastifyPluginAsync<BullBoardOptions> = async (scope, options) => {
  await scope.register(basicAuth, {
    validate: async (username, password) => {
      // Si confrontano entrambi in ogni caso, per non rivelare quale dei due è sbagliato.
      const userOk = safeEqual(username, options.username);
      const passwordOk = safeEqual(password, options.password);
      if (!userOk || !passwordOk) throw new Error("Credenziali non valide");
    },
    authenticate: { realm: "Bull Board" },
  });
  scope.addHook("onRequest", scope.basicAuth);

  const serverAdapter = new FastifyAdapter();
  serverAdapter.setBasePath(BULL_BOARD_PATH);
  createBullBoard({
    queues: options.queues.map((queue) => new BullMQAdapter(queue)),
    serverAdapter,
  });
  await scope.register(serverAdapter.registerPlugin(), { prefix: BULL_BOARD_PATH });
};
