/** A location's opening hours, day by day, as the site gives them. */
export const WEEK_DAYS = ["lun", "mar", "mer", "gio", "ven", "sab", "dom"] as const;
export type WeekDay = (typeof WEEK_DAYS)[number];

export interface DayHours {
  /** `unknown`: the site doesn't say. Different from closed: it can't be inferred. */
  status: "open" | "closed" | "unknown";
  /**
   * Slots in "HH:MM"; `close` is null if the site only gives a start time. Empty: open, hours
   * unknown.
   */
  slots: { open: string; close: string | null }[];
}

export type OpeningHours = Record<WeekDay, DayHours>;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/**
 * Removes what doesn't add up in the model's response: malformed times and slots on days that are
 * not open. Null if nothing is known about any day.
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

/** "lun chiuso, mar 12:00–15:00 e 19:00–23:00, …": every day spelled out, no ranges. */
export function formatOpeningHours(hours: OpeningHours): string {
  return WEEK_DAYS.map((day) => `${day} ${formatDayHours(hours[day])}`).join(", ");
}
