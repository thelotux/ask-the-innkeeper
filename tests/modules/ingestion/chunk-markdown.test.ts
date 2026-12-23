import { describe, expect, test } from "bun:test";
import { chunkMarkdown, contextHeaderOf, shortPageTitle } from "@modules/ingestion";

const words = (n: number, word = "parola") => Array.from({ length: n }, () => word).join(" ");

describe("chunk per sezione", () => {
  test("un chunk per sezione, con il percorso dei titoli", () => {
    const md = `## Il menù\n\n### Antipasti\n\n#### Pizza fritta\n\n${words(10)} **4,50 €**\n\n### Primi\n\n#### Carbonara\n\n${words(10)} **12,00 €**`;
    const chunks = chunkMarkdown(md, { maxTokens: 400, minTokens: 5 });
    expect(chunks.map((c) => c.heading)).toEqual(["Il menù › Antipasti", "Il menù › Primi"]);
    // The dish stays attached to its price.
    expect(chunks[0]?.content).toContain("#### Pizza fritta");
    expect(chunks[0]?.content).toContain("4,50 €");
  });

  test("un titolo dello stesso livello sostituisce il precedente", () => {
    const md = `# A\n\n${words(20)}\n\n## B\n\n${words(20)}\n\n## C\n\n${words(20)}`;
    const chunks = chunkMarkdown(md, { maxTokens: 400, minTokens: 5 });
    expect(chunks.map((c) => c.heading)).toEqual(["A", "A › B", "A › C"]);
  });

  test("una sezione lunga si divide tra i blocchi, senza sovrapposizione", () => {
    const blocks = Array.from({ length: 6 }, (_, i) => `blocco${i} ${words(60)}`);
    const md = `## Storia\n\n${blocks.join("\n\n")}`;
    const chunks = chunkMarkdown(md, { maxTokens: 200, minTokens: 5 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.heading).toBe("Storia");
      expect(chunk.tokenCount).toBeLessThanOrEqual(200);
    }
    const joined = chunks.map((c) => c.content).join("\n\n");
    expect(joined).toBe(blocks.join("\n\n"));
  });

  test("un blocco enorme senza separatori si taglia comunque", () => {
    const chunks = chunkMarkdown(`## X\n\n${"a".repeat(5000)}`, { maxTokens: 100, minTokens: 5 });
    expect(chunks.every((c) => c.tokenCount <= 100)).toBe(true);
    expect(chunks.map((c) => c.content).join("")).toBe("a".repeat(5000));
  });

  test("una sezione troppo corta si unisce alla successiva", () => {
    const md = `# Chieti\n\nDal 1950\n\n## Storia\n\n${words(30)}`;
    const chunks = chunkMarkdown(md, { maxTokens: 400, minTokens: 10 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.heading).toBe("Chieti › Storia");
    // The merged section's heading stays in the text, so it can still be searched.
    expect(chunks[0]?.content.startsWith("**Chieti**\n\nDal 1950\n\n**Storia**\n\n")).toBe(true);
  });

  test("le voci della sezione corta restano sotto il suo titolo, non sotto quello di chi la riceve", () => {
    const md = `## Calici\n\n- Montepulciano 4 €\n\n## Antipasti\n\n- Chili 9 €\n\n${words(30)}`;
    const [chunk] = chunkMarkdown(md, { maxTokens: 400, minTokens: 10 });
    expect(chunk?.content).toStartWith(
      "**Calici**\n\n- Montepulciano 4 €\n\n**Antipasti**\n\n- Chili 9 €",
    );
  });

  test("una pagina con una sola sezione corta tiene il suo titolo", () => {
    const chunks = chunkMarkdown("# Menu\n\nCarbonara 12 €", { maxTokens: 400, minTokens: 30 });
    expect(chunks).toMatchObject([{ heading: "Menu", content: "Carbonara 12 €" }]);
  });

  test("gli ordinali sono consecutivi", () => {
    const md = `# A\n\n${words(30)}\n\n# B\n\n${words(30)}`;
    expect(chunkMarkdown(md, { maxTokens: 400, minTokens: 5 }).map((c) => c.ordinal)).toEqual([
      0, 1,
    ]);
  });

  test("un testo vuoto non produce chunk", () => {
    expect(chunkMarkdown("")).toEqual([]);
  });
});

describe("intestazione di contesto", () => {
  test("il titolo della pagina perde il nome del sito", () => {
    const name = "Trattoria Del Pozzo";
    expect(shortPageTitle("Il menù | Trattoria Del Pozzo", name)).toBe("Il menù");
    expect(shortPageTitle("La nostra storia - Trattoria Del Pozzo", name)).toBe("La nostra storia");
    // Home page: the restaurant's name comes before the separator, a slogan after it.
    expect(
      shortPageTitle("Trattoria Del Pozzo | Trattoria e Griglieria dal 1950", name),
    ).toBeNull();
    // A hyphen inside a word is not a separator.
    expect(shortPageTitle("Menu à-la-carte", name)).toBe("Menu à-la-carte");
    expect(shortPageTitle(null, name)).toBeNull();
  });

  test("intestazione completa con un titolo reale", () => {
    expect(
      contextHeaderOf({
        restaurantName: "Trattoria Del Pozzo",
        pageTitle: "Il menù | Trattoria Del Pozzo",
        heading: "Il menù. › Antipasti",
      }),
    ).toBe("Trattoria Del Pozzo · Il menù · Antipasti");
  });

  test("ristorante · pagina · sezione, saltando le parti mancanti", () => {
    expect(
      contextHeaderOf({ restaurantName: "Del Pozzo", pageTitle: "Menu", heading: "Primi" }),
    ).toBe("Del Pozzo · Menu · Primi");
    expect(contextHeaderOf({ restaurantName: "Del Pozzo", pageTitle: null, heading: null })).toBe(
      "Del Pozzo",
    );
  });

  test("non ripete il titolo della pagina all'inizio della sezione", () => {
    expect(
      contextHeaderOf({
        restaurantName: "Del Pozzo",
        pageTitle: "Il menù",
        heading: "Il menù. › Primi",
      }),
    ).toBe("Del Pozzo · Il menù · Primi");
  });
});
