/**
 * Le dipendenze esterne del crawl, come interfacce: il ciclo di crawl si testa con implementazioni
 * finte, le implementazioni vere (Playwright, fetch) stanno in infra/.
 */

export type PageKind = "html" | "pdf" | "other";

export interface FetchedPage {
  requestedUrl: string;
  /** URL dopo i redirect. */
  finalUrl: string;
  status: number;
  contentType: string;
  kind: PageKind;
  /** Il file da conservare: HTML dopo l'esecuzione del JavaScript (UTF-8), oppure il PDF. */
  body: Uint8Array;
  /** Testo visibile della pagina (solo HTML). */
  text: string | null;
  title: string | null;
  /** Link assoluti trovati nella pagina (solo HTML). */
  links: string[];
}

export interface PageFetcher {
  fetch(url: string): Promise<FetchedPage>;
  close(): Promise<void>;
}

export interface HttpTextResponse {
  status: number;
  body: string;
}

/** GET semplice per i file di servizio (robots.txt, sitemap), che non richiedono un browser. */
export type HttpGetText = (url: string) => Promise<HttpTextResponse>;

export interface RobotsPolicy {
  isAllowed(url: string): boolean;
  /** Pausa richiesta dal sito tra due richieste, se dichiarata. */
  crawlDelayMs: number | null;
  sitemaps: string[];
  /** Valorizzato se robots.txt non era leggibile e quindi tutto è vietato. */
  unavailableReason: string | null;
}

/** Coda dei crawl. `apps` la collega a BullMQ; il job usa `crawlRunId` come id, quindi
 * accodare due volte lo stesso crawl non lo esegue due volte. */
export interface CrawlQueue {
  enqueueCrawl(job: { crawlRunId: string }): Promise<void>;
}
