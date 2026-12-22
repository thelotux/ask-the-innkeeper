/** Gli orari di una sede, giorno per giorno, come li dice il sito. */
export const WEEK_DAYS = ["lun", "mar", "mer", "gio", "ven", "sab", "dom"] as const;
export type WeekDay = (typeof WEEK_DAYS)[number];

export interface DayHours {
  /** `unknown`: il sito non lo dice. Diverso da chiuso: non si può dedurre. */
  status: "open" | "closed" | "unknown";
  /** Fasce in "HH:MM"; `close` null se il sito dice solo da che ora. Vuoto: aperto, ore non note. */
  slots: { open: string; close: string | null }[];
}

export type OpeningHours = Record<WeekDay, DayHours>;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/**
 * Toglie quello che non torna nella risposta del modello: orari malformati e fasce su giorni non
 * aperti. Null se di nessun giorno si sa qualcosa.
 */
export function cleanOpeningHours(hours: OpeningHours): OpeningHours | null {
  const cleaned = Object.fromEntries(
    WEEK_DAYS.map((day) => {
      const { status, slots } = hours[day];
      const valid = slots.filter((s) => TIME.test(s.open) && (!s.close || TIME.test(s.close)));
      return [day, { status, slots: status === "open" ? valid : [] }];
    }),
  ) as OpeningHours;
  return WEEK_DAYS.some((day) => cleaned[day].status !== "unknown") ? cleaned : null;
}

/** "chiuso", "12:00–15:00 e 19:00–23:00", "dalle 18:00", "aperto (ore non indicate)". */
export function formatDayHours({ status, slots }: DayHours): string {
  if (status === "closed") return "chiuso";
  if (status === "unknown") return "non indicato";
  if (slots.length === 0) return "aperto (ore non indicate)";
  return slots.map((s) => (s.close ? `${s.open}–${s.close}` : `dalle ${s.open}`)).join(" e ");
}

/** "lun chiuso, mar 12:00–15:00 e 19:00–23:00, …": ogni giorno per esteso, senza intervalli. */
export function formatOpeningHours(hours: OpeningHours): string {
  return WEEK_DAYS.map((day) => `${day} ${formatDayHours(hours[day])}`).join(", ");
}
