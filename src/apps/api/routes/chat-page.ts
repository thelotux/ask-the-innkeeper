import { readFileSync } from "node:fs";
import type { FastifyPluginAsync } from "fastify";

/**
 * Chat test page (until M6): a single HTML file with no build step, served by the API so that page
 * and routes share an origin (no CORS). The page is public; the routes it calls require the admin
 * token, which is entered in the page.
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
