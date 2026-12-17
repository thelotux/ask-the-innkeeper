import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { safeEqual } from "./safe-equal";

export type Role = "admin" | "user";

/** Chi sta facendo la richiesta. `userId` è null per il token admin temporaneo. */
export interface RequestContext {
  userId: string | null;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    /** null se la richiesta non è autenticata. */
    auth: RequestContext | null;
  }
}

export interface AuthOptions {
  /**
   * Token admin temporaneo, finché non c'è il login vero (M6): chi manda
   * `Authorization: Bearer <token>` è admin. Senza token nessuno è admin.
   */
  adminToken?: string;
}

/**
 * Risolve il RequestContext di ogni richiesta. Le rotte controllano solo il ruolo
 * (`requireRole`), quindi in M6 cambia solo questo hook.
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

/** preHandler: 401 se non autenticato, 403 se il ruolo non basta. */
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
