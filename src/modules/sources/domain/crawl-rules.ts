/**
 * Esclusioni valide per tutti i siti: espressioni regolari sul percorso dell'URL, in minuscolo.
 * Ci interessano le informazioni del ristorante, non blog, archivi o aree tecniche.
 * Un sito può riattivare una sezione con `includePatterns` (es. orari pubblicati in /news).
 */
export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  // blog e articoli, anche sotto un prefisso di lingua (/en/blog)
  "/(blog|news|notizie|articoli|magazine|press|stampa)(/|$)",
  // archivi dei CMS
  "/(tag|tags|category|categoria|categorie|author|autore)/",
  "/page/\\d+(/|$)",
  // date nel percorso, tipiche degli articoli: /2024/05/... Non negli upload di WordPress
  // (/wp-content/uploads/2025/03/menu.pdf): lì l'anno e il mese sono la cartella del file.
  "^(?!/wp-content/uploads/).*/(19|20)\\d{2}/\\d{1,2}(/|$)",
  // pagine legali: cookie, privacy, termini e condizioni d'uso. Sono lunghe, uguali da un sito
  // all'altro e finivano tra gli estratti di domande pratiche ("che orari fate?").
  "/[^/]*(cookie|privacy|gdpr|informativa|note-legali|legal|termini-e-condizioni|terms|condizioni-d-?uso|condizioni-generali)[^/]*(/|$)",
  // aree tecniche o di commercio elettronico
  "/(wp-admin|wp-json|wp-login\\.php|feed|cart|carrello|checkout|account|login)(/|$)",
];

/** File che non contengono testo utile (senza OCR) o che non sono pagine. */
const SKIPPED_EXTENSION =
  /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|mp4|mov|avi|webm|mp3|wav|zip|rar|7z|gz|tar|css|js|json|xml|ics|docx?|xlsx?|pptx?)$/;

export type SkipReason = "extension" | "excluded";

export interface CrawlRules {
  /** `null` se l'URL va scaricato, altrimenti il motivo per cui si salta. */
  skipReason(url: string): SkipReason | null;
}

export interface SiteCrawlPatterns {
  excludePatterns: readonly string[];
  includePatterns: readonly string[];
}

function compile(patterns: readonly string[]): RegExp[] {
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern, "i");
    } catch {
      throw new Error(`Espressione regolare non valida nelle regole di crawl: ${pattern}`);
    }
  });
}

/** Le regole di un sito: esclusioni di default + esclusioni del sito; le inclusioni vincono. */
export function createCrawlRules(site: SiteCrawlPatterns): CrawlRules {
  const exclude = compile([...DEFAULT_EXCLUDE_PATTERNS, ...site.excludePatterns]);
  const include = compile(site.includePatterns);

  return {
    skipReason(url) {
      const path = new URL(url).pathname.toLowerCase();
      if (SKIPPED_EXTENSION.test(path)) return "extension";
      if (include.some((re) => re.test(path))) return null;
      if (exclude.some((re) => re.test(path))) return "excluded";
      return null;
    },
  };
}

/** Controlla le regole inserite da un admin prima di salvarle. */
export function validatePatterns(patterns: readonly string[]): void {
  compile(patterns);
}
