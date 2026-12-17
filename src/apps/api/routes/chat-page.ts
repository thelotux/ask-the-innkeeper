import { readFileSync } from "node:fs";
import type { FastifyPluginAsync } from "fastify";

/**
 * Pagina di prova della chat (fino a M6): un file HTML senza build, servito dall'API così
 * pagina e rotte stanno sulla stessa origine (niente CORS). La pagina è pubblica; le rotte
 * che chiama vogliono il token admin, che si inserisce nella pagina.
 */
export const chatPageRoute: FastifyPluginAsync = async (app) => {
  const html = readFileSync(new URL("../web/chat.html", import.meta.url), "utf8");
  app.get("/chat", async (_request, reply) =>
    reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header(
        "content-security-policy",
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      )
      .header("referrer-policy", "no-referrer")
      .send(html),
  );
};
