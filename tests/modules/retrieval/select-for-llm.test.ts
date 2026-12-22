import { describe, expect, test } from "bun:test";
import { type SearchHit, selectForLlm } from "@modules/retrieval";

const hit = (id: string, rerankScore: number): SearchHit => ({
  id,
  sourceId: "s",
  restaurantName: "R",
  url: "https://r.example/",
  locationName: null,
  heading: null,
  contextHeader: "R",
  content: id,
  denseRank: 1,
  sparseRank: null,
  rrfScore: 0,
  rerankScore,
});

const ids = (hits: SearchHit[]) => hits.map((h) => h.id);

describe("scelta dei chunk per l'LLM", () => {
  test("passano quelli con almeno metà del punteggio del migliore", () => {
    const { selected, discarded } = selectForLlm([
      hit("a", 0.8),
      hit("b", 0.4),
      hit("c", 0.39),
      hit("d", 0.02),
    ]);
    expect(ids(selected)).toEqual(["a", "b"]);
    expect(ids(discarded)).toEqual(["c", "d"]);
  });

  test("la soglia segue la domanda: con un migliore basso passano punteggi bassi", () => {
    const { selected } = selectForLlm([hit("birra", 0.2), hit("bevande", 0.1), hit("x", 0.04)]);
    expect(ids(selected)).toEqual(["birra", "bevande"]);
  });

  test("se anche il migliore è sotto il minimo non passa nulla", () => {
    const { selected, discarded } = selectForLlm([hit("a", 0.09), hit("b", 0.08)]);
    expect(selected).toEqual([]);
    expect(ids(discarded)).toEqual(["a", "b"]);
  });

  test("nessun candidato, nessun chunk", () => {
    expect(selectForLlm([])).toEqual({ selected: [], discarded: [] });
  });
});
