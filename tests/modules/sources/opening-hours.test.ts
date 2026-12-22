import { describe, expect, test } from "bun:test";
import { hoursPassages } from "@modules/ingestion";
import { cleanOpeningHours, formatOpeningHours, type OpeningHours } from "@modules/sources";

const unknown = { status: "unknown" as const, slots: [] };
const week: OpeningHours = {
  lun: { status: "closed", slots: [{ open: "12:00", close: "15:00" }] },
  mar: {
    status: "open",
    slots: [
      { open: "12:00", close: "15:00" },
      { open: "19:00", close: "24:00" },
    ],
  },
  mer: { status: "open", slots: [{ open: "18:00", close: null }] },
  gio: { status: "open", slots: [{ open: "25:00", close: "26:00" }] },
  ven: unknown,
  sab: unknown,
  dom: unknown,
};

describe("orari di una sede", () => {
  test("si toglie quello che non torna e si scrive ogni giorno", () => {
    const cleaned = cleanOpeningHours(week);
    expect(cleaned && formatOpeningHours(cleaned)).toBe(
      "lun chiuso, mar 12:00–15:00 e 19:00–24:00, mer dalle 18:00, gio aperto (ore non indicate), ven non indicato, sab non indicato, dom non indicato",
    );
  });

  test("nessun giorno noto: nessun orario", () => {
    const none = { lun: unknown, mar: unknown, mer: unknown, gio: unknown };
    expect(cleanOpeningHours({ ...none, ven: unknown, sab: unknown, dom: unknown })).toBeNull();
  });

  test("i passaggi sugli orari tengono giorni con le stesse ore, senza ripetersi tra le pagine", () => {
    const text = `Menu\n\n${"Piatto\n".repeat(20)}Martedì\n\n12:00–16:00\n\nMercoledì\n\n12:00–16:00\n\nGiovedì\n\nChiuso`;
    const found = hoursPassages(
      [
        { url: "https://a.example/", title: null, text },
        { url: "https://a.example/b", title: null, text },
      ],
      5000,
    );
    expect(found).toContain("Martedì\n12:00–16:00\nMercoledì\n12:00–16:00\nGiovedì\nChiuso");
    expect(found.match(/Mercoledì/g)).toHaveLength(1);
  });
});
