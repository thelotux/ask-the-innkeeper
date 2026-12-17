import type { Logger } from "@platform/observability/logger";
import { withTimeout } from "@platform/process/with-timeout";
import Fastify from "fastify";
import { type BullBoardOptions, bullBoardPlugin } from "./bull-board";

/** Un controllo di prontezza: deve completarsi senza errori se la dipendenza è raggiungibile. */
export type ReadinessCheck = () => Promise<void>;

export interface ApiDependencies {
  logger: Logger;
  readinessChecks: Record<string, ReadinessCheck>;
  /** Oltre questo tempo un controllo conta come fallito. Default 2000 ms. */
  readinessTimeoutMs?: number;
  /** Se presente, monta la dashboard delle code su /admin/queues. */
  bullBoard?: BullBoardOptions;
}

/**
 * Costruisce l'app Fastify senza avviarla: i test la usano con `app.inject()`,
 * main.ts la collega alle dipendenze reali e la mette in ascolto.
 */
export function buildApi(deps: ApiDependencies) {
  const app = Fastify({ loggerInstance: deps.logger });
  const readinessTimeoutMs = deps.readinessTimeoutMs ?? 2000;

  if (deps.bullBoard) app.register(bullBoardPlugin, deps.bullBoard);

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
