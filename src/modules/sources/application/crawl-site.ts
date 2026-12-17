import { createHash } from "node:crypto";
import type { CrawlRules } from "../domain/crawl-rules";
import { isSameSite, normalizeUrl } from "../domain/url";
import type { FetchedPage, PageFetcher, RobotsPolicy } from "./ports";

export interface CrawlLimits {
  maxPages: number;
  /** Profondità massima dei link seguiti: 0 = homepage, 1 = link della homepage, … */
  maxDepth: number;
  /** Pausa minima tra due richieste allo stesso sito. */
  minDelayMs: number;
  /** Tetto alla pausa chiesta da robots.txt (Crawl-delay), per non bloccare il worker. */
  maxDelayMs: number;
}

export const DEFAULT_CRAWL_LIMITS: CrawlLimits = {
  maxPages: 50,
  maxDepth: 3,
  minDelayMs: 1_000,
  maxDelayMs: 10_000,
};

/** Una pagina scaricata con successo, pronta per essere salvata come versione. */
export interface CrawledPage {
  /** URL canonico (dopo i redirect e la normalizzazione): identifica la pagina. */
  url: string;
  kind: "html" | "pdf";
  status: number;
  contentType: string;
  title: string | null;
  body: Uint8Array;
  /** Impronta del contenuto: se non cambia tra due crawl, la pagina non è cambiata. */
  contentHash: string;
  depth: number;
}

export interface CrawlFailure {
  url: string;
  reason: string;
  /** Codice HTTP, se il server ha risposto con un errore; assente per errori di rete o timeout. */
  status?: number;
}

export interface CrawlReport {
  /** URL canonici delle pagine scaricate con successo. */
  pageUrls: string[];
  failures: CrawlFailure[];
  skipped: { robots: number; rules: number; offSite: number; notAPage: number };
  /**
   * `true` se il crawl si è fermato per il limite di pagine con altri URL ancora da visitare.
   * In quel caso le pagine non viste non vanno considerate sparite.
   */
  truncated: boolean;
  /** Valorizzato se robots.txt del sito non era leggibile: il crawl non ha scaricato nulla. */
  robotsUnavailable: string | null;
}

export interface CrawlEnvironment {
  fetcher: PageFetcher;
  /** robots.txt di un'origine (schema + host). Chiamato una volta per origine. */
  loadRobots(origin: string): Promise<RobotsPolicy>;
  /** URL delle pagine elencate nelle sitemap candidate. */
  loadSitemapUrls(candidates: string[]): Promise<string[]>;
  sleep(ms: number): Promise<void>;
}

export interface CrawlSiteInput {
  rootUrl: string;
  rules: CrawlRules;
  limits?: CrawlLimits;
  env: CrawlEnvironment;
  /** Chiamato per ogni pagina scaricata. Se lancia un errore, il crawl si interrompe. */
  onPage(page: CrawledPage): Promise<void>;
  signal?: AbortSignal;
}

/** Impronta del contenuto: testo visibile per l'HTML (ignora markup e script), byte per i PDF. */
export function contentHash(page: Pick<FetchedPage, "kind" | "text" | "body">): string {
  const hash = createHash("sha256");
  if (page.kind === "html") {
    hash.update((page.text ?? "").replace(/\s+/g, " ").trim());
  } else {
    hash.update(page.body);
  }
  return hash.digest("hex");
}

/**
 * Visita un sito in ampiezza (prima la homepage e le pagine delle sitemap, poi i loro link),
 * una richiesta alla volta e con una pausa tra le richieste, rispettando robots.txt,
 * le regole di esclusione e i limiti. Non salva nulla: consegna le pagine a `onPage`.
 */
export async function crawlSite(input: CrawlSiteInput): Promise<CrawlReport> {
  const limits = input.limits ?? DEFAULT_CRAWL_LIMITS;
  const { env, rules } = input;
  const rootUrl = normalizeUrl(input.rootUrl);
  if (!rootUrl) throw new Error(`URL del sito non valido: ${input.rootUrl}`);

  const report: CrawlReport = {
    pageUrls: [],
    failures: [],
    skipped: { robots: 0, rules: 0, offSite: 0, notAPage: 0 },
    truncated: false,
    robotsUnavailable: null,
  };

  const robotsByOrigin = new Map<string, Promise<RobotsPolicy>>();
  const robotsFor = (url: string) => {
    const origin = new URL(url).origin;
    let robots = robotsByOrigin.get(origin);
    if (!robots) {
      robots = env.loadRobots(origin);
      robotsByOrigin.set(origin, robots);
    }
    return robots;
  };

  const rootRobots = await robotsFor(rootUrl);
  if (rootRobots.unavailableReason) {
    report.robotsUnavailable = rootRobots.unavailableReason;
    return report;
  }

  // URL già messi in coda o già scaricati, in forma canonica: ognuno si visita una volta sola.
  const seen = new Set<string>();
  const queue: { url: string; depth: number }[] = [];
  // URL canonici già consegnati a onPage.
  const delivered = new Set<string>();

  const enqueue = (candidate: string, depth: number, base?: string) => {
    const url = normalizeUrl(candidate, base);
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (!isSameSite(url, rootUrl)) {
      report.skipped.offSite++;
      return;
    }
    if (rules.skipReason(url)) {
      report.skipped.rules++;
      return;
    }
    queue.push({ url, depth });
  };

  enqueue(rootUrl, 0);
  const sitemapCandidates =
    rootRobots.sitemaps.length > 0
      ? rootRobots.sitemaps
      : [new URL("/sitemap.xml", rootUrl).toString()];
  for (const url of await env.loadSitemapUrls(sitemapCandidates)) enqueue(url, 1);

  const delayMs = Math.min(
    Math.max(limits.minDelayMs, rootRobots.crawlDelayMs ?? 0),
    limits.maxDelayMs,
  );
  let requests = 0;

  while (queue.length > 0) {
    // Anche le richieste fallite hanno un tetto: un sito pieno di link rotti non deve
    // tenere impegnato il worker all'infinito.
    if (report.pageUrls.length >= limits.maxPages || requests >= limits.maxPages * 2) {
      report.truncated = true;
      break;
    }
    input.signal?.throwIfAborted();
    const item = queue.shift();
    if (!item) break;

    if (!(await robotsFor(item.url)).isAllowed(item.url)) {
      report.skipped.robots++;
      continue;
    }

    if (requests > 0) await env.sleep(delayMs);
    requests++;

    let fetched: FetchedPage;
    try {
      fetched = await env.fetcher.fetch(item.url);
    } catch (error) {
      report.failures.push({ url: item.url, reason: (error as Error).message });
      continue;
    }

    // Dopo un redirect la pagina va identificata con l'URL finale.
    const finalUrl = normalizeUrl(fetched.finalUrl) ?? item.url;
    if (finalUrl !== item.url) {
      if (!isSameSite(finalUrl, rootUrl)) {
        report.skipped.offSite++;
        continue;
      }
      seen.add(finalUrl);
    }
    // La stessa pagina può arrivare da due strade: un link diretto e un redirect.
    if (delivered.has(finalUrl)) continue;

    if (fetched.status >= 400) {
      report.failures.push({
        url: item.url,
        reason: `HTTP ${fetched.status}`,
        status: fetched.status,
      });
      continue;
    }
    if (fetched.kind === "other") {
      report.skipped.notAPage++;
      continue;
    }

    delivered.add(finalUrl);
    report.pageUrls.push(finalUrl);
    await input.onPage({
      url: finalUrl,
      kind: fetched.kind,
      status: fetched.status,
      contentType: fetched.contentType,
      title: fetched.title,
      body: fetched.body,
      contentHash: contentHash(fetched),
      depth: item.depth,
    });

    if (fetched.kind === "html" && item.depth < limits.maxDepth) {
      for (const link of fetched.links) enqueue(link, item.depth + 1, finalUrl);
    }
  }

  return report;
}
