import { describe, expect, test } from "bun:test";
import { citedMarkers } from "@modules/chat";

describe("marker citati nella risposta", () => {
  test("in ordine di comparsa, senza ripetizioni", () => {
    expect(citedMarkers("Pizza 4,50 € [2]. Pecora 10 € [1][2].", 5)).toEqual([2, 1]);
  });

  test("accetta [1, 3] e ignora marker fuori dalle fonti date", () => {
    expect(citedMarkers("Vedi [1, 3] e [7] e [0].", 3)).toEqual([1, 3]);
  });

  test("senza marker nessuna citazione", () => {
    expect(citedMarkers("Non trovo questa informazione.", 3)).toEqual([]);
  });
});
