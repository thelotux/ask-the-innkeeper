import { describe, expect, test } from "bun:test";
import type { LlmProvider } from "@platform/ai/llm";
import { chatCasesSchema, checkAnswer, mentions } from "../../src/apps/eval/checks";
import { judgeAnswer } from "../../src/apps/eval/judge";

describe("termini cercati nella risposta", () => {
  test.each([
    ["Tiramisù: 4,00 €", "€4", true],
    ["Costa 14,00 €", "€4", false],
    ["Costa 4,50 €", "€4", false],
    ["1.5 euro", "€1,50", true],
    ["1,55 €", "€1,50", false],
    ["Chiama lo +39 0871 000-137", "tel:0871000137", true],
    ["Osteria **Lumè** è chiusa", "lume", true],
    ["Da Nilo, a Chieti", "nil", false],
    ["Chiusi il lunedì", "chius*", true],
    ["l’Abruzzo’n", "abruzzo'n", true],
  ])("%s / %s → %p", (answer, term, expected) => {
    expect(mentions(answer, term)).toBe(expected);
  });

  test("dice cosa manca e cosa non doveva esserci", () => {
    const expected = { all: ["Nilo", ["chiuso", "chiusa"]], none: ["Zefiro"] };
    expect(checkAnswer("Nilo è chiuso.", expected)).toEqual([]);
    expect(checkAnswer("Zefiro è aperto.", expected)).toEqual([
      "manca: Nilo",
      "manca: chiuso / chiusa",
      "non doveva esserci: Zefiro",
    ]);
  });

  test("il set di domande è valido", async () => {
    const file = await Bun.file("eval/chat/cases.json").json();
    expect(chatCasesSchema.safeParse(file).success).toBe(true);
  });
});

test("il giudice: si scarta una segnalazione che cita parole assenti dalla risposta", async () => {
  const real = { type: "inventato", quote: "costa 9 €", reason: "il menu dice 8 €" };
  const fake = { type: "inventato", quote: "costa 12 €", reason: "?" };
  let seen = "";
  const llm = {
    model: "giudice-finto",
    generateObject: async (request: { messages: { content: string }[] }) => {
      seen = request.messages[0]?.content ?? "";
      return { value: { problems: [real, fake] } };
    },
  } as unknown as LlmProvider;
  const verdict = await judgeAnswer(llm, {
    history: [{ role: "user", content: "ciao" }],
    material: "Chili 8 €",
    answer: "Il **chili** costa 9 €.",
  });
  expect(verdict.problems).toEqual([real] as never);
  expect(verdict.discarded).toEqual([fake] as never);
  expect(seen).toContain("Chili 8 €");
  expect(seen).toContain("Utente: ciao");
});
