/**
 * Test d'integrazione: crawl completo con Chromium vero su un piccolo sito servito in locale.
 * Verifica ciò che i test unitari non possono: contenuti creati dal JavaScript, codifica dei
 * caratteri, PDF, redirect, robots.txt e sitemap letti davvero via HTTP.
 * Richiede Chromium di Playwright (`bunx playwright install chromium --only-shell`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CRAWLER_USER_AGENT,
  CRAWLER_USER_AGENT_TOKEN,
  type CrawledPage,
  crawlSite,
  createCrawlRules,
  createHttpTextClient,
  createPlaywrightFetcher,
  loadRobotsPolicy,
  loadSitemapUrls,
  type PageFetcher,
} from "../../src/modules/sources";

let server: Server;
let base = "";
let fetcher: PageFetcher;

const PDF = Buffer.from("%PDF-1.4\n% menu degustazione\n%%EOF\n");

beforeAll(async () => {
  server = createServer((req, res) => {
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Trattoria Test</title></head><body>${body}</body></html>`,
      );
    };
    switch (req.url) {
      case "/robots.txt":
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`User-agent: *\nDisallow: /privato\nSitemap: ${base}/sitemap.xml\n`);
        return;
      case "/sitemap.xml":
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<urlset><url><loc>${base}/orari</loc></url></urlset>`);
        return;
      case "/":
        // Il link al menu e il testo esistono solo dopo l'esecuzione del JavaScript.
        return html(`<div id="app"></div>
          <a href="/privato">Area riservata</a>
          <a href="/blog/ricetta">Blog</a>
          <a href="/menu.pdf">Menu PDF</a>
          <a href="/vecchio-menu">Vecchio menu</a>
          <script>
            document.getElementById("app").innerHTML =
              '<h1>Benvenuti</h1><a href="/menu">Il nostro menu</a>';
          </script>`);
      case "/menu": {
        // Pagina in ISO-8859-1, come molti siti vecchi: "ragù" deve restare "ragù".
        res.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" });
        res.end(Buffer.from("<html><body><p>Tagliatelle al ragù</p></body></html>", "latin1"));
        return;
      }
      case "/vecchio-menu":
        res.writeHead(301, { location: "/menu" });
        res.end();
        return;
      case "/orari":
        return html("<p>Aperti dal martedì alla domenica</p>");
      case "/menu.pdf":
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(PDF);
        return;
      default:
        res.writeHead(404);
        res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fetcher = await createPlaywrightFetcher({ userAgent: CRAWLER_USER_AGENT });
});

afterAll(async () => {
  await fetcher?.close();
  server?.close();
});

describe("crawl di un sito locale con Chromium", () => {
  test("scarica le pagine giuste con il contenuto giusto", async () => {
    const http = createHttpTextClient({ userAgent: CRAWLER_USER_AGENT });
    const pages: CrawledPage[] = [];

    const report = await crawlSite({
      rootUrl: base,
      rules: createCrawlRules({ excludePatterns: [], includePatterns: [] }),
      limits: { maxPages: 50, maxDepth: 3, minDelayMs: 0, maxDelayMs: 0 },
      env: {
        fetcher,
        loadRobots: (origin) => loadRobotsPolicy(origin, http, CRAWLER_USER_AGENT_TOKEN),
        loadSitemapUrls: (candidates) => loadSitemapUrls(candidates, http),
        sleep: async () => {},
      },
      onPage: async (page) => {
        pages.push(page);
      },
    });

    expect([...report.pageUrls].sort()).toEqual(
      [`${base}/`, `${base}/menu`, `${base}/menu.pdf`, `${base}/orari`].sort(),
    );
    expect(report.skipped.robots).toBe(1); // /privato
    expect(report.skipped.rules).toBe(1); // /blog/ricetta
    expect(report.failures).toEqual([]);

    const text = (url: string) =>
      new TextDecoder().decode(pages.find((p) => p.url === url)?.body ?? new Uint8Array());

    // Il contenuto generato dal JavaScript è nel file salvato.
    expect(text(`${base}/`)).toContain("Il nostro menu");
    // La codifica originale è stata convertita in UTF-8 senza perdere caratteri.
    expect(text(`${base}/menu`)).toContain("Tagliatelle al ragù");
    // Il PDF arriva come file binario, intatto.
    const pdf = pages.find((p) => p.url === `${base}/menu.pdf`);
    expect(pdf?.kind).toBe("pdf");
    expect(Buffer.from(pdf?.body ?? new Uint8Array()).equals(PDF)).toBe(true);
  }, 60_000);
});
