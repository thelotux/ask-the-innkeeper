import { describe, expect, test } from "bun:test";
import {
  cleanCuisine,
  locationExtractionInput,
  withDistinctAliases,
  withRestaurantName,
} from "@modules/ingestion";

const place = (name: string, city: string, aliases: string[] = []) => ({ name, city, aliases });

describe("nome di una sede", () => {
  test("solo il comune: si aggiunge il ristorante", () => {
    expect(withRestaurantName("Ristorante Zefiro", place("Pescara", "Pescara"))).toEqual(
      place("Ristorante Zefiro Pescara", "Pescara"),
    );
  });

  test("un nome proprio diventa anche alias, una volta sola", () => {
    const expected = place("RIVA9 Stella Polare", "Pescara", ["Stella Polare"]);
    expect(withRestaurantName("RIVA9", place("Stella Polare", "Pescara"))).toEqual(expected);
    expect(
      withRestaurantName("RIVA9", place("Stella Polare", "Pescara", ["Stella Polare"])),
    ).toEqual(expected);
  });

  test("un nome che contiene già il ristorante non cambia", () => {
    for (const name of ["Osteria Lumè", "RIVA9 Vasto"]) {
      const location = place(name, "Chieti");
      expect(withRestaurantName("Osteria Lume RIVA9", location)).toBe(location);
    }
  });

  test("due sedi nello stesso comune: l'altro nome diventa alias se il modello lo dimentica", () => {
    const main = place("RIVA9 Pescara", "Pescara");
    const elsewhere = place("RIVA9 Griglieria Vasto", "Vasto");
    const other = place("RIVA9 Stella Polare Pescara", "Pescara");
    const expected = { ...other, aliases: ["Stella Polare"] };
    expect(withDistinctAliases("RIVA9", [main, elsewhere, other])).toEqual([
      main,
      elsewhere,
      expected,
    ]);
    expect(withDistinctAliases("RIVA9", [main, expected])).toEqual([main, expected]);
  });
});

test("pesce resta solo se è la cucina principale", () => {
  expect(cleanCuisine(["pesce", "abruzzese"])).toEqual(["pesce", "abruzzese"]);
  expect(cleanCuisine(["abruzzese", "pizza", "pesce"])).toEqual(["abruzzese", "pizza"]);
});

test("le sezioni in fondo a un menu lungo arrivano al modello anche se la pagina è tagliata", () => {
  const text = `## Menù › Primi\n${"Pasta 9 €\n".repeat(400)}\n## Menù › PIZZE ROSSE\nMargherita 6 €`;
  const input = locationExtractionInput("Nilo", [{ url: "https://a.example/", title: null, text }]);
  expect(input).toContain("https://a.example/: Primi · PIZZE ROSSE");
  expect(input).not.toContain("Margherita 6 €");
});
