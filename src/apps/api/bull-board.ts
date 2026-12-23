import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { FastifyAdapter } from "@bull-board/fastify";
import basicAuth from "@fastify/basic-auth";
import { safeEqual } from "@platform/http/safe-equal";
import type { Queue } from "bullmq";
import type { FastifyPluginAsync } from "fastify";

export const BULL_BOARD_PATH = "/admin/queues";

export interface BullBoardOptions {
  queues: Queue[];
  username: string;
  password: string;
}

/**
 * BullMQ queue dashboard (Bull Board) on /admin/queues, protected by basic auth.
 * It is a Fastify plugin: registered with `app.register` it lives in a child context, so the
 * authentication applies to the dashboard only, not to the rest of the API.
 */
export const bullBoardPlugin: FastifyPluginAsync<BullBoardOptions> = async (scope, options) => {
  await scope.register(basicAuth, {
    validate: async (username, password) => {
      // Always compare both, so the response doesn't reveal which one is wrong.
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
