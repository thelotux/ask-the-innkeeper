import { authPlugin } from "@platform/http/auth";
import type { Logger } from "@platform/observability/logger";
import { withTimeout } from "@platform/process/with-timeout";
import Fastify from "fastify";
import { type BullBoardOptions, bullBoardPlugin } from "./bull-board";
import { chatPageRoute } from "./routes/chat-page";
import { type ConversationsRoutesOptions, conversationsRoutes } from "./routes/conversations";
import { type SourcesRoutesOptions, sourcesRoutes } from "./routes/sources";

/** Un controllo di prontezza: deve completarsi senza errori se la dipendenza è raggiungibile. */
export type ReadinessCheck = () => Promise<void>;

export interface ApiDependencies {
  logger: Logger;
  readinessChecks: Record<string, ReadinessCheck>;
  /** Oltre questo tempo un controllo conta come fallito. Default 2000 ms. */
  readinessTimeoutMs?: number;
  /** Se presente, monta la dashboard delle code su /admin/queues. */
  bullBoard?: BullBoardOptions;
  /** Token admin temporaneo (fino a M6). Senza, le rotte admin rispondono sempre 401. */
  adminToken?: string;
  /** Se presente, monta le rotte dei siti. */
  sources?: SourcesRoutesOptions;
  /** Se presente, monta le rotte della chat. */
  chat?: ConversationsRoutesOptions;
}

/**
 * Costruisce l'app Fastify senza avviarla: i test la usano con `app.inject()`,
 * main.ts la collega alle dipendenze reali e la mette in ascolto.
 */
export function buildApi(deps: ApiDependencies) {
  const app = Fastify({ loggerInstance: deps.logger });
  const readinessTimeoutMs = deps.readinessTimeoutMs ?? 2000;

  app.register(authPlugin, deps.adminToken ? { adminToken: deps.adminToken } : {});
  if (deps.bullBoard) app.register(bullBoardPlugin, deps.bullBoard);
  if (deps.sources) app.register(sourcesRoutes, deps.sources);
  if (deps.chat) {
    app.register(conversationsRoutes, deps.chat);
    app.register(chatPageRoute);
  }

  // Liveness: il processo risponde. Non tocca le dipendenze.
  app.get("/health/live", async () => ({ status: "ok" }));

  // Readiness: il processo può servire richieste (database e Redis raggiungibili).
  app.get("/health/ready", async (_request, reply) => {
    const entries = await Promise.all(
      Object.entries(deps.readinessChecks).map(async ([name, check]) => {
        try {
          await withTimeout(check, readinessTimeoutMs, name);
          return [name, "ok"] as const;
        } catch (error) {
          deps.logger.warn({ err: error, check: name }, "readiness check fallito");
          return [name, "error"] as const;
        }
      }),
    );
    const checks = Object.fromEntries(entries);
    const ready = entries.every(([, result]) => result === "ok");
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ok" : "error", checks });
  });

  return app;
}
