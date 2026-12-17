import { type BrowserContext, chromium } from "playwright";
import type { FetchedPage, PageFetcher } from "../application/ports";

export interface PlaywrightFetcherOptions {
  userAgent: string;
  /** Tempo massimo per caricare una pagina. */
  navigationTimeoutMs?: number;
  /** Attesa extra perché il JavaScript finisca di riempire la pagina (es. menu caricati via API). */
  settleTimeoutMs?: number;
  /** I file più grandi vengono scartati. */
  maxBytes?: number;
}

/** Risorse che non servono a leggere il testo: bloccarle rende il caricamento molto più veloce. */
const BLOCKED_RESOURCES = new Set(["image", "media", "font"]);

const isPdfUrl = (url: string) => new URL(url).pathname.toLowerCase().endsWith(".pdf");

/**
 * Scarica le pagine con un browser vero (Chromium headless), così anche i siti costruiti
 * in JavaScript (Wix, Squarespace, …) restituiscono il contenuto visibile.
 * I PDF si scaricano con le API di rete del browser: Chromium headless non li apre come pagine.
 */
export async function createPlaywrightFetcher(
  options: PlaywrightFetcherOptions,
): Promise<PageFetcher> {
  const navigationTimeoutMs = options.navigationTimeoutMs ?? 30_000;
  const settleTimeoutMs = options.settleTimeoutMs ?? 5_000;
  const maxBytes = options.maxBytes ?? 20_000_000;

  // Playwright installa di default i suoi gestori di SIGINT/SIGTERM/SIGHUP, che chiudono il
  // processo prima della nostra chiusura ordinata (e il worker non aspetta il crawl in corso).
  // La chiusura la gestisce il processo; il browser si chiude con close().
  const browser = await chromium.launch({
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  const context: BrowserContext = await browser.newContext({ userAgent: options.userAgent });
  await context.route("**/*", (route) =>
    BLOCKED_RESOURCES.has(route.request().resourceType()) ? route.abort() : route.continue(),
  );

  async function fetchBinary(url: string): Promise<FetchedPage> {
    const response = await context.request.get(url, {
      timeout: navigationTimeoutMs,
      maxRedirects: 5,
    });
    const body = await response.body();
    const contentType = response.headers()["content-type"] ?? "";
    const looksLikePdf =
      contentType.includes("application/pdf") || body.subarray(0, 5).toString() === "%PDF-";
    const tooLarge = body.length > maxBytes;
    return {
      requestedUrl: url,
      finalUrl: response.url(),
      status: response.status(),
      contentType: looksLikePdf ? "application/pdf" : contentType,
      kind: looksLikePdf && !tooLarge ? "pdf" : "other",
      body: tooLarge ? new Uint8Array() : new Uint8Array(body),
      text: null,
      title: null,
      links: [],
    };
  }

  async function fetchHtml(url: string): Promise<FetchedPage> {
    const page = await context.newPage();
    try {
      let response: Awaited<ReturnType<typeof page.goto>>;
      try {
        response = await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: navigationTimeoutMs,
        });
      } catch (error) {
        // Un URL senza estensione può comunque essere un file da scaricare (spesso un PDF).
        if (/Download is starting|net::ERR_ABORTED/.test((error as Error).message)) {
          return fetchBinary(url);
        }
        throw error;
      }
      if (!response) throw new Error("nessuna risposta dal server");

      const contentType = response.headers()["content-type"] ?? "";
      if (!contentType.includes("html")) return fetchBinary(url);

      // Aspetta che il JavaScript finisca, ma senza bloccarsi su siti che non smettono mai
      // di fare richieste (analytics, chat): oltre il limite si prende quello che c'è.
      await page.waitForLoadState("networkidle", { timeout: settleTimeoutMs }).catch(() => {});

      // Codice eseguito nel browser, passato come stringa: il progetto non include i tipi del DOM.
      const [html, text, title, links] = await Promise.all([
        page.content(),
        page.evaluate("document.body ? document.body.innerText : ''") as Promise<string>,
        page.title(),
        page.evaluate("Array.from(document.querySelectorAll('a[href]'), (a) => a.href)") as Promise<
          string[]
        >,
      ]);

      return {
        requestedUrl: url,
        finalUrl: page.url(),
        status: response.status(),
        // Il browser ha già decodificato la pagina: la salviamo sempre in UTF-8,
        // qualunque fosse la codifica originale.
        contentType: "text/html; charset=utf-8",
        kind: "html",
        body: new TextEncoder().encode(html),
        text,
        title: title || null,
        links,
      };
    } finally {
      await page.close();
    }
  }

  return {
    fetch: (url) => (isPdfUrl(url) ? fetchBinary(url) : fetchHtml(url)),
    async close() {
      await context.close();
      await browser.close();
    },
  };
}
