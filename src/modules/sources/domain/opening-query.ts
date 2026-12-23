import { type OpeningHours, WEEK_DAYS, type WeekDay } from "./opening-hours";

/**
 * When, according to a question, and who is open then. Code decides, not the model: comparing
 * twenty cards is a calculation, and the model got some wrong or skipped them.
 */
export interface AskedTime {
  day: WeekDay;
  /** Minutes from midnight, if the question also gives the moment (lunch, dinner, now). */
  minute?: number;
  /** How to say it: "domenica", "lunedì a cena". */
  label: string;
}

const DAY_NAMES: Record<WeekDay, string> = {
  lun: "lunedì",
  mar: "martedì",
  mer: "mercoledì",
  gio: "giovedì",
  ven: "venerdì",
  sab: "sabato",
  dom: "domenica",
};

/** No accents, lower case, with spaces at both ends to look for whole words. */
const plain = (text: string) =>
  ` ${text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")} `;

const LUNCH = 13 * 60;
const DINNER = 20 * 60 + 30;
const DAY_MINUTES = 24 * 60;

/** Day and time in Italy. */
function romeNow(now: Date): { dayIndex: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Rome",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const dayIndex = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(part("weekday"));
  return { dayIndex, minute: Number(part("hour")) * 60 + Number(part("minute")) };
}

/**
 * The day and moment the question asks about, or null if it doesn't ask about exactly one ("sabato
 * e domenica", no day): the full hours are needed then.
 */
export function askedTime(question: string, now: Date): AskedTime | null {
  const text = plain(question);
  const has = (pattern: string) => new RegExp(` (?:${pattern}) `).test(text);
  const today = romeNow(now);
  const dayAt = (offset: number) => WEEK_DAYS[(today.dayIndex + offset) % 7] as WeekDay;

  const days = new Set(
    WEEK_DAYS.filter((day) => {
      const name = plain(DAY_NAMES[day]).trim();
      return has(day === "dom" ? "domenica|domeniche" : day === "sab" ? "sabato|sabati" : name);
    }),
  );
  const rightNow = has("adesso|in questo momento|(?:aperto|aperta|aperti|aperte) ora");
  const tonight = has("stasera|questa sera");
  if (has("oggi") || rightNow || tonight) days.add(dayAt(0));
  if (has("domani")) days.add(dayAt(1));
  const [day] = days;
  if (days.size !== 1 || !day) return null;

  if (rightNow) return { day, minute: today.minute, label: "adesso" };
  const dinner = tonight || has("sera|cena|cenare");
  const lunch = has("pranzo|pranzare|mezzogiorno");
  if (dinner === lunch) return { day, label: DAY_NAMES[day] };
  return dinner
    ? { day, minute: DINNER, label: `${DAY_NAMES[day]} a cena` }
    : { day, minute: LUNCH, label: `${DAY_NAMES[day]} a pranzo` };
}

const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Whether a location is open at that time; `unknown` if the site doesn't give enough to tell. */
export function openAt(
  hours: OpeningHours | null,
  asked: Pick<AskedTime, "day" | "minute">,
): "open" | "closed" | "unknown" {
  if (!hours) return "unknown";
  const { minute } = asked;
  const { status, slots } = hours[asked.day];
  if (minute === undefined) return status;
  const covers = (day: WeekDay, at: number) =>
    hours[day].slots.some(({ open, close }) => {
      const start = minuteOf(open);
      if (close === null) return at >= start && at < DAY_MINUTES;
      const end = minuteOf(close);
      return at >= start && at < (end <= start ? end + DAY_MINUTES : end);
    });
  // After midnight the previous evening's slot may still apply.
  const yesterday = WEEK_DAYS[(WEEK_DAYS.indexOf(asked.day) + 6) % 7] as WeekDay;
  if (covers(asked.day, minute) || covers(yesterday, minute + DAY_MINUTES)) return "open";
  return status === "unknown" || (status === "open" && slots.length === 0) ? "unknown" : "closed";
}

/** Cuisines a question can ask for, and what the cards call them. */
const CUISINES = [
  { asked: "pesce|frutti di mare", card: /pesce|mare/ },
  { asked: "carne|carni|bisteccheria|braceria", card: /carne|brace/ },
  { asked: "pizza|pizze|pizzeria|pizzerie|pinsa|pinse", card: /pizz|pins/ },
  { asked: "abruzzese|abruzzesi", card: /abruzz/ },
];

const VENUES = "ristorant[ei]|local[ei]|trattori[ae]|osteri[ae]|post[oi]";
const VENUES_BY_CUISINE = "pizzeri[ae]|bisteccheri[ae]|braceri[ae]";

/**
 * Whether the question looks for a restaurant by cuisine type ("ristoranti di pesce", "pesce,
 * aperti lunedì"): then only those that declare it count. A question about a dish ("chi fa la
 * frittura di pesce?") doesn't: a place can have it on the menu without being a seafood restaurant.
 */
export function asksVenueByCuisine(question: string): boolean {
  const text = plain(question);
  const has = (pattern: string) => new RegExp(` (?:${pattern}) `).test(text);
  const cuisine = CUISINES.map((c) => c.asked).join("|");
  return (
    has(VENUES_BY_CUISINE) ||
    has(
      `(?:${VENUES}) (?:(?:di|con|a base di|che fanno|che fa|dove si mangia) )?(?:cucina )?(?:${cuisine})`,
    ) ||
    (has(cuisine) && has("apert[oaie]|apre|aprono"))
  );
}

/**
 * The locations with one of the requested cuisine types; all of them if the question asks for none,
 * or if no location declares it (the type may be missing from the card but present in the text).
 */
export function withAskedCuisine<T extends { cuisine: readonly string[] }>(
  question: string,
  locations: readonly T[],
): T[] {
  const text = plain(question);
  const asked = CUISINES.filter((c) => new RegExp(` (?:${c.asked}) `).test(text));
  const matching = locations.filter((l) =>
    asked.some((a) => l.cuisine.some((c) => a.card.test(plain(c)))),
  );
  return matching.length > 0 ? matching : [...locations];
}
