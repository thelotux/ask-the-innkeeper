import { withTimeout } from "@platform/process/with-timeout";
import { type Browser, type BrowserContext, chromium } from "playwright";
import type { FetchedPage, PageFetcher } from "../application/ports";
import { viaProxy } from "./public-proxy";

export interface PlaywrightFetcherOptions {
  userAgent: string;
  /** Maximum time to load a page. */
  navigationTimeoutMs?: number;
  /**
   * Extra wait for the JavaScript to finish filling the page (e.g. menus loaded through an API).
   */
  settleTimeoutMs?: number;
  /** Maximum total time for a page, from opening it to reading its content. */
  pageTimeoutMs?: number;
  /** Maximum time to start the browser. */
  launchTimeoutMs?: number;
  /** Larger files are discarded. */
  maxBytes?: number;
  /** Proxy for every request, by the browser too (see `startPublicProxy`). */
  proxyUrl?: string;
  /** How to start the browser (default: headless Chromium). Tests use their own. */
  launch?: () => Promise<Browser>;
}

/** Resources not needed to read the text: blocking them makes loading much faster. */
const BLOCKED_RESOURCES = new Set(["image", "media", "font"]);

/** Maximum wait for the browser to close. */
const CLOSE_TIMEOUT_MS = 10_000;

const isPdfUrl = (url: string) => new URL(url).pathname.toLowerCase().endsWith(".pdf");

/**
 * Downloads the pages with a real browser (headless Chromium), so that sites built in JavaScript
 * (Wix, Squarespace, …) return their visible content too.
 * PDFs are downloaded with `fetch`: headless Chromium doesn't open them as pages.
 */
export async function createPlaywrightFetcher(
  options: PlaywrightFetcherOptions,
): Promise<PageFetcher> {
  const navigationTimeoutMs = options.navigationTimeoutMs ?? 30_000;
  const settleTimeoutMs = options.settleTimeoutMs ?? 5_000;
  const pageTimeoutMs = options.pageTimeoutMs ?? navigationTimeoutMs + settleTimeoutMs + 15_000;
  const launchTimeoutMs = options.launchTimeoutMs ?? 20_000;
  const maxBytes = options.maxBytes ?? 20_000_000;

  // By default Playwright installs its own SIGINT/SIGTERM/SIGHUP handlers, which end the process
  // before our orderly shutdown (and the worker doesn't wait for the running crawl).
  // The process manages its own shutdown; the browser is closed with close().
  const launch =
    options.launch ??
    (() =>
      chromium.launch({
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        // Playwright sends requests to localhost through the proxy too.
        ...(options.proxyUrl ? { proxy: { server: options.proxyUrl } } : {}),
      }));

  // On Bun, Playwright sometimes loses a browser response and the wait (including the ones for
  // starting and closing it) never ends: the crawl would hang and occupy a worker slot.
  // So every wait has a limit, and a browser that doesn't respond is replaced.
  async function open(attemptsLeft = 1): Promise<{ browser: Browser; context: BrowserContext }> {
    const launched = launch();
    try {
      return await withTimeout(
        async () => {
          const browser = await launched;
          const context = await browser.newContext({ userAgent: options.userAgent });
          await context.route("**/*", (route) =>
            BLOCKED_RESOURCES.has(route.request().resourceType())
              ? route.abort()
              : route.continue(),
          );
          return { browser, context };
        },
        launchTimeoutMs,
        "avvio del browser",
      );
    } catch (error) {
      // If it starts later, nobody will use it: close it.
      launched.then((browser) => browser.close()).catch(() => {});
      if (attemptsLeft <= 0) throw error;
      return open(attemptsLeft - 1);
    }
  }

  let current: { browser: Browser; context: BrowserContext } | undefined = await open();
  const discard = async () => {
    const old = current;
    current = undefined;
    if (old)
      await withTimeout(() => old.browser.close(), CLOSE_TIMEOUT_MS, "browser").catch(() => {});
  };

  async function fetchBinary(url: string): Promise<FetchedPage> {
    // Standard `fetch` and not `context.request`: on Bun, Playwright's HTTP client can't connect to
    // sites with a domain name (ECONNREFUSED even on example.com).
    const response = await fetch(url, {
      headers: { "user-agent": options.userAgent, accept: "*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(navigationTimeoutMs),
      ...viaProxy(options.proxyUrl),
    });
    const body = await readLimited(response, maxBytes);
    const contentType = response.headers.get("content-type") ?? "";
    const looksLikePdf =
      contentType.includes("application/pdf") ||
      (body !== null && new TextDecoder().decode(body.subarray(0, 5)) === "%PDF-");
    return {
      requestedUrl: url,
      finalUrl: response.url || url,
      status: response.status,
      contentType: looksLikePdf ? "application/pdf" : contentType,
      kind: looksLikePdf && body !== null ? "pdf" : "other",
      body: body ?? new Uint8Array(),
      text: null,
      title: null,
      links: [],
    };
  }

  async function fetchHtml(url: string): Promise<FetchedPage> {
    current ??= await open();
    const page = await current.context.newPage();
    try {
      let response: Awaited<ReturnType<typeof page.goto>>;
      try {
        response = await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: navigationTimeoutMs,
        });
      } catch (error) {
        // A URL with no extension can still be a file to download (often a PDF).
        if (/Download is starting|net::ERR_ABORTED/.test((error as Error).message)) {
          return fetchBinary(url);
        }
        throw error;
      }
      if (!response) throw new Error("nessuna risposta dal server");

      const contentType = response.headers()["content-type"] ?? "";
      if (!contentType.includes("html")) return fetchBinary(url);

      // Waits for the JavaScript to finish, without getting stuck on sites that never stop making
      // requests (analytics, chat): past the limit, take what is there.
      await page.waitForLoadState("networkidle", { timeout: settleTimeoutMs }).catch(() => {});

      // Code run in the browser, passed as a string: the project doesn't include the DOM types.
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
        // The browser has already decoded the page: always save it as UTF-8, whatever the original
        // encoding was.
        contentType: "text/html; charset=utf-8",
        kind: "html",
        body: new TextEncoder().encode(html),
        text,
        title: title || null,
        links,
      };
    } finally {
      // Not awaited: a hanging close must not block a page that has already been read.
      page.close().catch(() => {});
    }
  }

  const isBrowserGone = (error: unknown) =>
    // No current browser: it was closed on purpose, with close().
    current !== undefined &&
    (!current.browser.isConnected() ||
      /browser has been closed|Target crashed|Page crashed/.test((error as Error).message));

  async function fetchHtmlInTime(url: string, attemptsLeft = 1): Promise<FetchedPage> {
    let settled = false;
    try {
      return await withTimeout(
        () =>
          fetchHtml(url).finally(() => {
            settled = true;
          }),
        pageTimeoutMs,
        "pagina",
      );
    } catch (error) {
      // Two cases call for another browser: the limit was reached with the page still in progress
      // (the browser isn't responding), or the browser died. Any other error is about the page.
      // Both are intermittent: retry once with the new browser.
      if (settled && !isBrowserGone(error)) throw error;
      await discard();
      if (attemptsLeft <= 0) throw error;
      return fetchHtmlInTime(url, attemptsLeft - 1);
    }
  }

  return {
    fetch: (url) => (isPdfUrl(url) ? fetchBinary(url) : fetchHtmlInTime(url)),
    close: discard,
  };
}

/** The response body, or null if it exceeds `maxBytes` (reading stops right away). */
async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > maxBytes) {
      await response.body.cancel().catch(() => {});
      return null;
    }
    parts.push(part);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}
