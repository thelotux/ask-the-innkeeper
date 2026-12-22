import TurndownService from "turndown";
import { tables } from "turndown-plugin-gfm";

/** Elementi che non portano testo utile (o non ne portano affatto). */
const ALWAYS_REMOVED = new Set([
  "HEAD",
  "TITLE",
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "IFRAME",
  "SVG",
  "CANVAS",
  "FORM",
  "BUTTON",
  "INPUT",
  "SELECT",
  "TEXTAREA",
  "IMG",
  "PICTURE",
  "VIDEO",
  "AUDIO",
  "OBJECT",
  "EMBED",
  "NAV",
]);

/** Banner dei cookie e widget di prenotazione di terze parti, riconosciuti da id e classi. */
const NOISE =
  /cookie|consent|gdpr|iubenda|cookiebot|onetrust|cmplz|thefork|quandoo|opentable|covermanager/i;

/** Contenitori di contenuto: un header o un footer qui dentro fa parte del testo della pagina. */
const CONTENT_CONTAINERS = new Set(["MAIN", "ARTICLE", "SECTION"]);

/**
 * Testo dei link che spostano solo nella pagina. Gli altri link interni si tengono: molti siti
 * scrivono i piatti del menu dentro `<a href="#">`.
 */
const PAGE_JUMP =
  /^\W*(vai|salta|passa|torna|skip|jump|back|scroll|go)\s+(al|alla|ai|all|a|su|in|to|down)\b.{0,40}$/i;

interface DomElement {
  nodeName: string;
  textContent: string | null;
  parentNode: DomElement | null;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
}

function attr(node: DomElement, name: string): string {
  return node.getAttribute?.(name) ?? "";
}

function insideContent(node: DomElement): boolean {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (CONTENT_CONTAINERS.has(parent.nodeName)) return true;
  }
  return false;
}

function isNoise(element: DomElement, options: HtmlToMarkdownOptions): boolean {
  if (ALWAYS_REMOVED.has(element.nodeName)) return true;
  if (
    element.nodeName === "A" &&
    attr(element, "href").startsWith("#") &&
    PAGE_JUMP.test((element.textContent ?? "").replace(/\s+/g, " ").trim())
  ) {
    return true;
  }
  if (element.hasAttribute?.("hidden") || attr(element, "aria-hidden") === "true") return true;
  const role = attr(element, "role");
  if (role === "navigation" || role === "search" || role === "dialog") return true;
  if (NOISE.test(`${attr(element, "id")} ${attr(element, "class")}`)) return true;
  if (insideContent(element)) return false;
  if (element.nodeName === "HEADER" || role === "banner") return true;
  if (element.nodeName === "FOOTER" || role === "contentinfo") return !options.isHomepage;
  return false;
}

export interface HtmlToMarkdownOptions {
  /**
   * La homepage tiene il footer: spesso contiene telefono, indirizzo o orari. Nelle altre pagine
   * il footer è lo stesso e si toglie, così quelle informazioni restano una volta sola.
   */
  isHomepage: boolean;
}

/**
 * Testo di una pagina HTML in Markdown, senza il rumore che si ripete su tutto il sito.
 * Regola semplice, una pagina alla volta:
 * - navigazione, header della pagina, banner dei cookie, widget, form e media si tolgono sempre;
 * - il footer della pagina si tiene solo nella homepage;
 * - header e footer dentro `main`, `article` o `section` sono contenuto e restano
 *   (es. il titolo di una sezione del menu).
 * I link diventano testo semplice: gli URL non aiutano la ricerca. Si tolgono solo quelli che
 * spostano nella pagina ("vai al contenuto", "torna su").
 */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions): string {
  const service = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
  });
  service.use(tables);

  // Un titolo che va a capo con <br> resta su una riga: altrimenti la seconda parte del titolo
  // finirebbe nel testo e il titolo della sezione sarebbe monco.
  service.addRule("singleLineHeadings", {
    filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
    replacement: (content, node) => {
      const level = Number(node.nodeName.charAt(1));
      const text = content.replace(/\s+/g, " ").trim();
      return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "";
    },
  });

  service.addRule("plainLinks", {
    filter: "a",
    replacement: (content) => content,
  });

  // Regola aggiunta per ultima: turndown dà la precedenza alle regole aggiunte dopo, e le sue
  // regole interne (immagini, link) vincerebbero su `remove()`.
  service.addRule("noise", {
    filter: (node) => isNoise(node as unknown as DomElement, options),
    replacement: () => "",
  });

  return tidy(service.turndown(html));
}

/** Righe vuote in eccesso, spazi a fine riga, titoli e voci di elenco rimasti senza testo. */
export function tidy(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => !/^(#{1,6}|\s*-)$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
