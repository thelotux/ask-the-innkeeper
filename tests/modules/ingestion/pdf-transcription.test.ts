import { describe, expect, test } from "bun:test";
import { pricesMissingFromText, unwrapMarkdown } from "@modules/ingestion";

describe("trascrizione dei PDF", () => {
  test("toglie il blocco di codice attorno al Markdown", () => {
    expect(unwrapMarkdown("```markdown\n# Menu\n\n- **A** — 5,00 €\n```")).toBe(
      "# Menu\n\n- **A** — 5,00 €",
    );
    expect(unwrapMarkdown("# Menu\n")).toBe("# Menu");
  });

  test("segnala i prezzi trascritti che il testo del PDF non contiene", () => {
    // "7\\.50": the PDF's text goes through the Markdown cleaning, which escapes dots.
    const pdfText = "Pallotte 15,00 € 7,00 €\nCostata\n7\\.50 € l'etto 9l'etto .50 €";
    const transcription =
      "- **Pallotte** — 7,00 €\n- **Costata** — 7.50 € l'etto\n- **Fiorentina** — 9.50 € l'etto\n- **Inventato** — 21,00 €";
    expect(pricesMissingFromText(transcription, pdfText)).toEqual(["9.50", "21.00"]);
  });

  test("un PDF senza testo (solo immagini) non ha niente da confrontare", () => {
    expect(pricesMissingFromText("- **A** — 5,00 €", "")).toEqual([]);
  });
});
