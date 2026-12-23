import { describe, expect, test } from "bun:test";
import {
  locationOfChunk,
  mentionedLocations,
  normalizePlaceText,
  withoutPlaces,
} from "@modules/sources";

const locations = [
  { id: "pe", city: "Pescara", aliases: [] },
  { id: "csp", city: "Castel San Pietro", aliases: [] },
  { id: "sp", city: "Castel di Sangro", aliases: ["Stella Polare"] },
];

describe("sedi in un testo", () => {
  test("normalizza maiuscole, accenti e punteggiatura", () => {
    expect(normalizePlaceText("L'Aquila – Menù_Cena")).toBe("l aquila menu cena");
  });

  test("una domanda nomina una sede per città o per altro nome, a parole intere", () => {
    expect(mentionedLocations("dove mangio a PESCARA?", locations).map((l) => l.id)).toEqual([
      "pe",
    ]);
    expect(mentionedLocations("orari della stella polare", locations).map((l) => l.id)).toEqual([
      "sp",
    ]);
    // "Pescarese" is not Pescara; "Castel" alone is not a location.
    expect(mentionedLocations("cucina pescarese a Castel", locations)).toEqual([]);
  });

  test("un chunk è della sede nominata nell'URL, nel titolo o nella sezione", () => {
    const of = (url: string, pageTitle: string | null, heading: string | null) =>
      locationOfChunk({ url, pageTitle, heading }, locations);
    expect(of("https://x.it/menu-castel-san-pietro", "Menu", "Secondi")).toBe("csp");
    expect(of("https://x.it/wp-content/uploads/Carta-Pescara.pdf", null, "Menu › Antipasti")).toBe(
      "pe",
    );
    expect(of("https://x.it/", "Home", "Le nostre sedi › Pescara")).toBe("pe");
    // The other name wins: "Cena Stella Polare" is the Castel di Sangro location.
    expect(of("https://x.it/cena-stella-polare", "Menu Cena", null)).toBe("sp");
    // Two locations in Pescara: "Menu Pescara" is the one without other names.
    const twoInPescara = [...locations, { id: "sp-pe", city: "Pescara", aliases: ["Riviera"] }];
    expect(
      locationOfChunk(
        { url: "https://x.it/menu-pescara", pageTitle: "Menu Pescara", heading: null },
        twoInPescara,
      ),
    ).toBe("pe");
    expect(
      locationOfChunk(
        { url: "https://x.it/riviera", pageTitle: "Menu Riviera", heading: null },
        twoInPescara,
      ),
    ).toBe("sp-pe");
    // No location or more than one: it applies to the whole restaurant.
    expect(of("https://x.it/chi-siamo", "Chi siamo", "La storia")).toBeNull();
    expect(of("https://x.it/contatti", "Contatti", "Pescara e Castel San Pietro")).toBeNull();
  });

  test("con una sola sede (o nessuna) i chunk valgono per tutto il ristorante", () => {
    const only = [{ id: "pe", city: "Pescara", aliases: [] }];
    expect(
      locationOfChunk({ url: "https://x.it/pescara", pageTitle: null, heading: null }, only),
    ).toBeNull();
  });
});

describe("ricerca già limitata a una città", () => {
  test.each([
    [
      "Dove trovo gli arrosticini a Chieti e quanto costano?",
      "Dove trovo gli arrosticini e quanto costano?",
    ],
    ["orari alle Betulle", "orari alle Betulle"],
    ["pesce a Francavilla al Mare?", "pesce a Francavilla al Mare?"],
    ["buon pesce a Francavilla al Mare?", "buon pesce?"],
  ])("%s → %s", (text, expected) => {
    expect(withoutPlaces(text, ["Chieti", "Betulle", "Francavilla al Mare"])).toBe(expected);
  });
});
