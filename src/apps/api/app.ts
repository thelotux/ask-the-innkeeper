import { authPlugin } from "@platform/http/auth";
import type { Logger } from "@platform/observability/logger";
import { withTimeout } from "@platform/process/with-timeout";
import Fastify from "fastify";
import { type BullBoardOptions, bullBoardPlugin } from "./bull-board";
import { chatPageRoute } from "./routes/chat-page";
import { type ConversationsRoutesOptions, conversationsRoutes } from "./routes/conversations";
import { type SourcesRoutesOptions, sourcesRoutes } from "./routes/sources";

/** A readiness check: it must complete without errors if the dependency is reachable. */
export type ReadinessCheck = () => Promise<void>;

export interface ApiDependencies {
  logger: Logger;
  readinessChecks: Record<string, ReadinessCheck>;
  /** A check that takes longer than this counts as failed. Default 2000 ms. */
  readinessTimeoutMs?: number;
  /** If present, mounts the queue dashboard on /admin/queues. */
  bullBoard?: BullBoardOptions;
  /** Temporary admin token (until M6). Without it, admin routes always return 401. */
  adminToken?: string;
  /** If present, mounts the website routes. */
  sources?: SourcesRoutesOptions;
  /** If present, mounts the chat routes. */
  chat?: ConversationsRoutesOptions;
}

/**
 * Builds the Fastify app without starting it: tests use it through `app.inject()`, main.ts wires it
 * to the real dependencies and starts listening.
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

  // Liveness: the process responds. It doesn't touch the dependencies.
  app.get("/health/live", async () => ({ status: "ok" }));

  // Readiness: the process can serve requests (database and Redis are reachable).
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
