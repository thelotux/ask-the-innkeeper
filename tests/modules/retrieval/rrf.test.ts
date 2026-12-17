import { describe, expect, test } from "bun:test";
import { reciprocalRankFusion } from "@modules/retrieval";

describe("Reciprocal Rank Fusion", () => {
  test("chi compare in alto in entrambe le liste vince", () => {
    const fused = reciprocalRankFusion([
      ["a", "b", "c"],
      ["b", "d", "a"],
    ]);
    expect(fused.map((f) => f.id)).toEqual(["b", "a", "d", "c"]);
  });

  test("il punteggio è la somma di 1 / (k + posizione)", () => {
    const [first] = reciprocalRankFusion([["a"], ["x", "a"]], 60);
    expect(first?.id).toBe("a");
    expect(first?.score).toBeCloseTo(1 / 61 + 1 / 62, 10);
  });

  test("con una sola lista l'ordine non cambia", () => {
    expect(reciprocalRankFusion([["c", "a", "b"]]).map((f) => f.id)).toEqual(["c", "a", "b"]);
  });
});
