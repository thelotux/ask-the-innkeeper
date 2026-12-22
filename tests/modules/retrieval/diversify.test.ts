import { describe, expect, test } from "bun:test";
import { diversify, withoutDuplicates } from "@modules/retrieval";
import { mentionsRestaurant } from "@modules/sources";

const items = (sources: string) => [...sources].map((sourceId, i) => ({ sourceId, id: i }));
const ids = (list: { id: number }[]) => list.map((i) => i.id);

describe("limite di chunk per ristorante", () => {
  test("al massimo tanti per sito, nell'ordine di partenza", () => {
    expect(ids(diversify(items("AAAABA"), { maxPerSource: 3, total: 10 }))).toEqual([0, 1, 2, 4]);
  });

  test("se i posti non bastano, prima il migliore di ogni sito", () => {
    expect(ids(diversify(items("AAABBC"), { maxPerSource: 3, total: 4 }))).toEqual([0, 1, 3, 5]);
  });
});

describe("doppioni", () => {
  const text = (content: string, sourceId = "s", locationName: string | null = null) => ({
    content,
    sourceId,
    locationName,
  });
  const contacts = "Viale Esempio 7, telefono 0871 00000, chiuso il lunedì";

  test("restano il primo e i testi diversi", () => {
    const review =
      "Antipasti ottimi, porzioni abbondanti, personale gentile e veloce a servire, prezzi onesti, torneremo presto con tutta la famiglia";
    const list = [text(review), text(`Locale. ${review}`), text(contacts), text(contacts)];
    expect(withoutDuplicates(list)).toEqual([text(review), text(contacts)]);
  });

  test("altri prezzi, altra sede o altro ristorante non sono doppioni", () => {
    const list = [
      text("Arrosticini di pecora alla griglia 1,30 euro"),
      text("Arrosticini di pecora alla griglia 1,50 euro"),
      text(contacts, "s", "Pescara"),
      text(contacts, "s", "Termoli"),
      text(contacts, "altro", "Pescara"),
    ];
    expect(withoutDuplicates(list)).toEqual(list);
  });
});

describe("ristorante nominato nella domanda", () => {
  test.each([
    ["quanto costano gli arrosticini da Marinara?", "Trattoria Marinara"],
    ["quanto costa la pizza marinara da Marinara?", "Trattoria Marinara"],
    ["che primi ha la Taverna 12?", "Taverna 12"],
    ["menu di Natale all'Osteria Lumè", "Osteria Lume"],
    ["orari di Nilo", "Nilo È Trattoria"],
    ["dov'è All'Ancora?", "All'Ancora"],
  ])("%s", (question, name) => {
    expect(mentionsRestaurant(question, name)).toBe(true);
  });

  test.each([
    "dove mangio una pizza marinara?",
    "quanto costa la marinara?",
    "chi fa la pizza alla marinara?",
  ])("la pizza non è il ristorante: %s", (question) => {
    expect(mentionsRestaurant(question, "Trattoria Marinara")).toBe(false);
  });

  test("le parole generiche e il verbo amare non bastano", () => {
    expect(mentionsRestaurant("un ristorante o una trattoria?", "Trattoria Del Pozzo")).toBe(false);
    expect(mentionsRestaurant("ancora pesce, dove vado?", "All'Ancora")).toBe(false);
  });
});
