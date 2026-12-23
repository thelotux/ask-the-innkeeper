import { describe, expect, test } from "bun:test";
import {
  askedTime,
  asksVenueByCuisine,
  type DayHours,
  type OpeningHours,
  openAt,
  withAskedCuisine,
} from "@modules/sources";

/** Tuesday 22 December 2026, 12:44 in Italy. */
const NOW = new Date("2026-12-22T11:44:00Z");
const slot = (open: string, close: string | null) => ({ open, close });
const open = (...slots: DayHours["slots"]): DayHours => ({ status: "open", slots });
const closed: DayHours = { status: "closed", slots: [] };
const unknown: DayHours = { status: "unknown", slots: [] };
const week: OpeningHours = {
  lun: open(slot("07:00", "19:30")),
  mar: open(slot("12:00", "15:00"), slot("19:00", "24:00")),
  mer: closed,
  gio: open(),
  ven: open(slot("18:00", null)),
  sab: open(slot("20:00", "02:00")),
  dom: unknown,
};

describe("quando, secondo la domanda", () => {
  test.each([
    ["Quali ristoranti di pesce sono aperti la domenica?", "dom", undefined],
    ["e il mercoledì?", "mer", undefined],
    ["dove ceno lunedì sera?", "lun", 1230],
    ["aperti domani a pranzo?", "mer", 780],
    ["cosa c'è aperto stasera?", "mar", 1230],
    ["chi è aperto adesso?", "mar", 764],
  ])("%s", (question, day, minute) => {
    const asked = askedTime(question, NOW);
    expect(asked?.day).toBe(day as never);
    expect(asked?.minute).toBe(minute);
  });

  test("nessun giorno o più giorni: servono gli orari completi", () => {
    expect(askedTime("a che ora apre Nilo?", NOW)).toBeNull();
    expect(askedTime("aperti sabato e domenica?", NOW)).toBeNull();
  });
});

describe("chi è aperto", () => {
  test.each([
    ["lun", undefined, "open"],
    ["lun", 1230, "closed"],
    ["mar", 780, "open"],
    ["mar", 17 * 60, "closed"],
    ["mer", undefined, "closed"],
    ["gio", 1230, "unknown"],
    ["ven", 1230, "open"],
    ["sab", 1230, "open"],
    ["dom", undefined, "unknown"],
    // One in the morning on Sunday: Saturday evening still applies.
    ["dom", 60, "open"],
    ["dom", 780, "unknown"],
  ] as const)("%s %s → %s", (day, minute, expected) => {
    expect(openAt(week, { day, ...(minute === undefined ? {} : { minute }) })).toBe(expected);
  });

  test("dopo mezzanotte vale la fascia della sera prima; senza orari non si sa", () => {
    expect(openAt({ ...week, dom: closed }, { day: "dom", minute: 60 })).toBe("open");
    expect(openAt(null, { day: "dom" })).toBe("unknown");
  });
});

test("cucina chiesta: solo le sedi che la dichiarano, tutte se non è chiesta o non c'è", () => {
  const fish = { cuisine: ["pesce", "abruzzese"] };
  const meat = { cuisine: ["carne alla brace"] };
  expect(withAskedCuisine("ristoranti di pesce?", [fish, meat])).toEqual([fish]);
  expect(withAskedCuisine("dove mangio a Francavilla al Mare?", [fish, meat])).toHaveLength(2);
  expect(withAskedCuisine("una pizzeria?", [fish, meat])).toHaveLength(2);
});

test.each([
  ["Quali ristoranti di pesce sono aperti il lunedì?", true],
  ["ristoranti di pesce a Pescara", true],
  ["una trattoria abruzzese?", true],
  ["C'è una pizzeria a Chieti?", true],
  ["dove mangio pesce, aperto stasera?", true],
  ["chi fa la frittura di pesce?", false],
  ["quanto costa la pizza margherita?", false],
  ["quali ristoranti sono aperti il lunedì?", false],
])("cerca un ristorante per cucina: %s → %p", (question, expected) => {
  expect(asksVenueByCuisine(question)).toBe(expected);
});
