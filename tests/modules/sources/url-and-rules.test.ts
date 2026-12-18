import { describe, expect, test } from "bun:test";
import { createCrawlRules } from "../../../src/modules/sources/domain/crawl-rules";
import { isSameSite, normalizeUrl } from "../../../src/modules/sources/domain/url";
import { parseSitemap } from "../../../src/modules/sources/infra/sitemap";

describe("normalizeUrl", () => {
  test("toglie frammento, tracciamento e slash finale; ordina i parametri", () => {
    expect(normalizeUrl("HTTPS://Ristorante.IT/Menu/?utm_source=ig&b=2&a=1#cena")).toBe(
      "https://ristorante.it/Menu?a=1&b=2",
    );
  });

  test("senza parametri rimasti non lascia il punto interrogativo", () => {
    expect(normalizeUrl("https://x.it/menu?fbclid=abc")).toBe("https://x.it/menu");
  });

  test("risolve i link relativi rispetto alla pagina", () => {
    expect(normalizeUrl("../contatti", "https://x.it/menu/pranzo")).toBe("https://x.it/contatti");
  });

  test("scarta ciò che non è http(s)", () => {
    expect(normalizeUrl("mailto:info@x.it")).toBeNull();
    expect(normalizeUrl("tel:+39061234")).toBeNull();
    expect(normalizeUrl("javascript:void(0)")).toBeNull();
  });

  test("www e senza www sono lo stesso sito, un sottodominio no", () => {
    expect(isSameSite("https://www.x.it/a", "https://x.it")).toBe(true);
    expect(isSameSite("https://prenota.x.it/a", "https://x.it")).toBe(false);
  });
});

describe("regole di crawl", () => {
  const rules = createCrawlRules({ excludePatterns: [], includePatterns: [] });

  test.each([
    ["https://x.it/menu", null],
    ["https://x.it/chi-siamo", null],
    ["https://x.it/menu.pdf", null],
    ["https://x.it/blog/nuovo-piatto", "excluded"],
    ["https://x.it/en/news", "excluded"],
    ["https://x.it/category/eventi/", "excluded"],
    ["https://x.it/2024/05/titolo", "excluded"],
    ["https://x.it/it/2024/05/titolo", "excluded"],
    ["https://x.it/wp-content/uploads/2025/03/Carta-menu.pdf", null],
    ["https://x.it/page/2", "excluded"],
    ["https://x.it/cookie-policy", "excluded"],
    ["https://x.it/privacy-policy/", "excluded"],
    ["https://x.it/en/privacy", "excluded"],
    ["https://x.it/condizioni-duso-app", "excluded"],
    ["https://x.it/termini-e-condizioni", "excluded"],
    ["https://x.it/note-legali", "excluded"],
    ["https://x.it/condizioni-di-prenotazione", null],
    ["https://x.it/menu-degustazione", null],
    ["https://x.it/foto/sala.jpg", "extension"],
  ])("%s → %p", (url, expected) => {
    expect(rules.skipReason(url)).toBe(expected as never);
  });

  test("un sito può riattivare una sezione esclusa di default", () => {
    const site = createCrawlRules({ excludePatterns: [], includePatterns: ["^/news/orari"] });
    expect(site.skipReason("https://x.it/news/orari-estivi")).toBeNull();
    expect(site.skipReason("https://x.it/news/altro")).toBe("excluded");
  });

  test("un sito può aggiungere esclusioni proprie", () => {
    const site = createCrawlRules({ excludePatterns: ["^/shop"], includePatterns: [] });
    expect(site.skipReason("https://x.it/shop/vino")).toBe("excluded");
  });

  test("un'espressione regolare non valida viene rifiutata subito", () => {
    expect(() => createCrawlRules({ excludePatterns: ["(aperta"], includePatterns: [] })).toThrow(
      /non valida/,
    );
  });
});

describe("parseSitemap", () => {
  test("legge le pagine e decodifica le entità, ignorando le immagini", () => {
    const xml = `<?xml version="1.0"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://x.it/menu?a=1&amp;b=2</loc>
          <image:image><image:loc>https://x.it/foto.jpg</image:loc></image:image></url>
        <url><loc><![CDATA[ https://x.it/contatti ]]></loc></url>
      </urlset>`;
    expect(parseSitemap(xml)).toEqual({
      kind: "urlset",
      locs: ["https://x.it/menu?a=1&b=2", "https://x.it/contatti"],
    });
  });

  test("riconosce un indice di sitemap", () => {
    const xml = `<sitemapindex><sitemap><loc>https://x.it/page-sitemap.xml</loc></sitemap></sitemapindex>`;
    expect(parseSitemap(xml).kind).toBe("index");
  });
});
