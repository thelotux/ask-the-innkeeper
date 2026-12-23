import TurndownService from "turndown";
import { tables } from "turndown-plugin-gfm";

/** Elements that carry no useful text (or no text at all). */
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

/** Cookie banners and third-party booking widgets, recognised by id and class. */
const NOISE =
  /cookie|consent|gdpr|iubenda|cookiebot|onetrust|cmplz|thefork|quandoo|opentable|covermanager/i;

/** Content containers: a header or footer inside one is part of the page's text. */
const CONTENT_CONTAINERS = new Set(["MAIN", "ARTICLE", "SECTION"]);

/**
 * Text of links that only move within the page. Other internal links are kept: many sites write the
 * menu's dishes inside `<a href="#">`.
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
   * The home page keeps its footer: it often holds the phone number, address or hours. On other
   * pages the footer is the same and is removed, so that information appears only once.
   */
  isHomepage: boolean;
}

/**
 * The text of an HTML page as Markdown, without the noise repeated across the site.
 * A simple rule, one page at a time:
 * - navigation, page header, cookie banners, widgets, forms and media are always removed;
 * - the page footer is kept only on the home page;
 * - headers and footers inside `main`, `article` or `section` are content and stay (e.g. the
 *   heading of a menu section).
 * Links become plain text: URLs don't help the search. Only links that move within the page are
 * removed ("vai al contenuto", "torna su").
 */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions): string {
  const service = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
  });
  service.use(tables);

  // A heading broken by <br> stays on one line: otherwise its second part would end up in the text
  // and the section heading would be cut short.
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

  // This rule is added last: turndown gives priority to rules added later, and its own rules
  // (images, links) would win over `remove()`.
  service.addRule("noise", {
    filter: (node) => isNoise(node as unknown as DomElement, options),
    replacement: () => "",
  });

  return tidy(service.turndown(html));
}

/** Extra blank lines, trailing spaces, headings and list items left with no text. */
export function tidy(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => !/^(#{1,6}|\s*-)$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
