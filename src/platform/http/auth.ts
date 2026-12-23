import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { safeEqual } from "./safe-equal";

export type Role = "admin" | "user";

/** Who is making the request. `userId` is null for the temporary admin token. */
export interface RequestContext {
  userId: string | null;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    /** null if the request is not authenticated. */
    auth: RequestContext | null;
  }
}

export interface AuthOptions {
  /**
   * Temporary admin token, until there is a real login (M6): whoever sends `Authorization: Bearer
   * <token>` is an admin. Without a token nobody is.
   */
  adminToken?: string;
}

/**
 * Resolves the RequestContext of every request. Routes only check the role (`requireRole`), so in
 * M6 only this hook changes.
 */
export const authPlugin = fp<AuthOptions>(async (app: FastifyInstance, options) => {
  app.decorateRequest("auth", null);
  app.addHook("onRequest", async (request) => {
    const header = request.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
    if (token && options.adminToken && safeEqual(token, options.adminToken)) {
      request.auth = { userId: null, role: "admin" };
    }
  });
});

/** preHandler: 401 if not authenticated, 403 if the role is not enough. */
export function requireRole(role: Role) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth) {
      return reply
        .code(401)
        .header("www-authenticate", "Bearer")
        .send({ error: "unauthorized", message: "Autenticazione richiesta" });
    }
    if (request.auth.role !== role) {
      return reply.code(403).send({ error: "forbidden", message: "Permessi insufficienti" });
    }
  };
}
