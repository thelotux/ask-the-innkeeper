import { describe, expect, test } from "bun:test";
import { answerHasSources, stripCitationMarkers } from "@modules/chat";

describe("risposte senza numeri di citazione", () => {
  test("i marker delle risposte vecchie si tolgono dallo storico", () => {
    expect(stripCitationMarkers("Pizza 4,50 € [2]. Pecora 10 € [1][2], vedi [1, 3].")).toBe(
      "Pizza 4,50 €. Pecora 10 €, vedi.",
    );
    expect(stripCitationMarkers("Nessun marker qui.")).toBe("Nessun marker qui.");
  });

  test("le fonti si mostrano solo se il modello ha risposto qualcosa", () => {
    expect(answerHasSources("La pecora costa 10 €.")).toBe(true);
    expect(answerHasSources("Non trovo questa informazione sul sito del ristorante.")).toBe(false);
    expect(answerHasSources("  ")).toBe(false);
  });
});
