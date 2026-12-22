import { type OpeningHours, WEEK_DAYS, type WeekDay } from "./opening-hours";

/**
 * Quando, secondo una domanda, e chi è aperto allora. Lo decide il codice e non il modello:
 * confrontare venti schede è un calcolo, e il modello ne sbagliava o ne saltava qualcuna.
 */
export interface AskedTime {
  day: WeekDay;
  /** Minuti dalla mezzanotte, se la domanda dice anche il momento (pranzo, cena, adesso). */
  minute?: number;
  /** Come dirlo: "domenica", "lunedì a cena". */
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

/** Senza accenti e in minuscolo, con spazi ai bordi per cercare parole intere. */
const plain = (text: string) =>
  ` ${text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")} `;

const LUNCH = 13 * 60;
const DINNER = 20 * 60 + 30;
const DAY_MINUTES = 24 * 60;

/** Giorno e ora in Italia. */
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
 * Il giorno e il momento che la domanda chiede, o null se non ne chiede uno solo ("sabato e
 * domenica", nessun giorno): allora servono gli orari completi.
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

/** Se una sede è aperta in quel momento; `unknown` se il sito non basta per dirlo. */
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
  // Dopo mezzanotte può valere ancora la fascia della sera prima.
  const yesterday = WEEK_DAYS[(WEEK_DAYS.indexOf(asked.day) + 6) % 7] as WeekDay;
  if (covers(asked.day, minute) || covers(yesterday, minute + DAY_MINUTES)) return "open";
  return status === "unknown" || (status === "open" && slots.length === 0) ? "unknown" : "closed";
}

/** Cucine che una domanda può chiedere, e come le schede le chiamano. */
const CUISINES = [
  { asked: "pesce|frutti di mare", card: /pesce|mare/ },
  { asked: "carne|carni|bisteccheria|braceria", card: /carne|brace/ },
  { asked: "pizza|pizze|pizzeria|pizzerie|pinsa|pinse", card: /pizz|pins/ },
  { asked: "abruzzese|abruzzesi", card: /abruzz/ },
];

const VENUES = "ristorant[ei]|local[ei]|trattori[ae]|osteri[ae]|post[oi]";
const VENUES_BY_CUISINE = "pizzeri[ae]|bisteccheri[ae]|braceri[ae]";

/**
 * Se la domanda cerca un ristorante per tipo di cucina ("ristoranti di pesce", "pesce, aperti
 * lunedì"): allora contano solo quelli che lo dichiarano. Una domanda su un piatto ("chi fa la
 * frittura di pesce?") no: può averlo in menu anche chi non è "di pesce".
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
 * Le sedi con uno dei tipi di cucina chiesti; tutte se la domanda non ne chiede, o se nessuna
 * lo dichiara (il tipo può mancare dalla scheda ed essere nei testi).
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
