import {
  type CreateSourceDeps,
  createSource,
  InvalidSourceError,
  SourceAlreadyExistsError,
} from "@modules/sources";
import { requireRole } from "@platform/http/auth";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

const createSourceBody = z.object({
  restaurantName: z.string().trim().min(1).max(200),
  rootUrl: z.string().min(1).max(2000),
  excludePatterns: z.array(z.string().min(1).max(200)).max(50).optional(),
  includePatterns: z.array(z.string().min(1).max(200)).max(50).optional(),
  /** From 1 hour to 1 year; default 168 (one week). */
  crawlIntervalHours: z.number().int().min(1).max(8760).optional(),
});

export type SourcesRoutesOptions = CreateSourceDeps;

/** Admin routes for the websites. */
export const sourcesRoutes: FastifyPluginAsync<SourcesRoutesOptions> = async (app, deps) => {
  // Adds a site and queues its first crawl. Responds right away: the crawl takes minutes.
  app.post("/sources", { preHandler: requireRole("admin") }, async (request, reply) => {
    const body = createSourceBody.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: body.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    try {
      const result = await createSource(deps, {
        ...body.data,
        createdBy: request.auth?.userId ?? null,
      });
      return reply.code(202).send(result);
    } catch (error) {
      if (error instanceof SourceAlreadyExistsError) {
        return reply.code(409).send({
          error: "source_exists",
          message: "Il sito è già nella guida",
          sourceId: error.sourceId,
        });
      }
      if (error instanceof InvalidSourceError) {
        return reply.code(400).send({ error: "invalid_request", message: error.message });
      }
      throw error;
    }
  });
};
