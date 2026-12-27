/**
 * When a wake-up fires: in words for the list, and as the fields of its form. The server keeps one of
 * three things: a cron line with a time zone, a number of minutes, or one instant. Set days at a set
 * time are a cron line too; the form shows them as days and a clock. Pure, so `node --test` can load it.
 */
import type { Schedule } from "#lib/api/schedules.ts";

/** Cron counts from Sunday, a week in the form starts on Monday. */
export const WEEK: readonly { day: number; name: string; short: string }[] = [
  { day: 1, name: "Monday", short: "Mon" },
  { day: 2, name: "Tuesday", short: "Tue" },
  { day: 3, name: "Wednesday", short: "Wed" },
  { day: 4, name: "Thursday", short: "Thu" },
  { day: 5, name: "Friday", short: "Fri" },
  { day: 6, name: "Saturday", short: "Sat" },
  { day: 0, name: "Sunday", short: "Sun" },
];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTH_NAMES = MONTHS.map((month) => month.slice(0, 3).toLowerCase());

/** One cron field: every value, every n-th one, or a list of values. */
type Field = { step: number } | { values: number[] };
const ANY: Field = { step: 1 };
const isAny = (field: Field) => "step" in field && field.step === 1;

function parseField(text: string, min: number, max: number, names: readonly string[] = [], first = min): Field | null {
  const number = (word: string) => {
    const named = names.indexOf(word.toLowerCase());
    const value = named >= 0 ? named + first : /^\d+$/.test(word) ? Number(word) : NaN;
    return value >= min && value <= max ? value : NaN;
  };
  if (text === "*") return ANY;
  const every = /^\*\/(\d+)$/.exec(text);
  if (every) return Number(every[1]) >= 1 ? { step: Number(every[1]) } : null;
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [, from, to, step] = /^([^-/]+)(?:-([^-/]+))?(?:\/(\d+))?$/.exec(part) ?? [];
    if (from === undefined) return null;
    const start = number(from), end = to === undefined ? (step ? max : start) : number(to);
    if (Number.isNaN(start) || Number.isNaN(end) || end < start || step === "0") return null;
    for (let value = start; value <= end; value += Number(step ?? 1)) values.add(value);
  }
  return { values: [...values].sort((a, b) => a - b) };
}
/** The values a field stands for; `*` and steps are written out. */
function valuesOf(field: Field, min: number, max: number): number[] {
  if ("values" in field) return field.values;
  return Array.from({ length: Math.floor((max - min) / field.step) + 1 }, (_, i) => min + i * field.step);
}
const inRow = (values: readonly number[]) => values.length > 1 && values.every((value, i) => i === 0 || value === values[i - 1]! + 1);

interface Cron { minute: Field; hour: Field; date: Field; month: Field; days: number[] | null }
function parseCron(cron: string): Cron | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parseField(parts[0]!, 0, 59), hour = parseField(parts[1]!, 0, 23), date = parseField(parts[2]!, 1, 31);
  const month = parseField(parts[3]!, 1, 12, MONTH_NAMES), day = parseField(parts[4]!, 0, 7, DAY_NAMES);
  if (!minute || !hour || !date || !month || !day) return null;
  // Seven is Sunday as well.
  const days = isAny(day) ? null : [...new Set(valuesOf(day, 0, 6).map((value) => value % 7))].sort((a, b) => a - b);
  return { minute, hour, date, month, days: days?.length === 7 ? null : days };
}

const two = (value: number) => String(value).padStart(2, "0");
const clock = (hour: number, minute: number) => `${two(hour)}:${two(minute)}`;
const listed = (words: readonly string[]) => (words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const nth = (value: number) => `${value}${value % 100 > 10 && value % 100 < 14 ? "th" : (["th", "st", "nd", "rd"][value % 10] ?? "th")}`;

/** "Weekdays", "Mondays", "Mon–Thu", "Mon, Wed and Fri"; null means every day. */
export function dayWords(days: readonly number[] | null): string | null {
  if (!days || days.length === 7) return null;
  const chosen = WEEK.filter((entry) => days.includes(entry.day));
  if (chosen.length === 1) return `${chosen[0]!.name}s`;
  const at = chosen.map((entry) => WEEK.indexOf(entry));
  if (at.join() === "0,1,2,3,4") return "Weekdays";
  if (at.join() === "5,6") return "Weekends";
  return chosen.length > 2 && inRow(at) ? `${chosen[0]!.short}–${chosen.at(-1)!.short}` : listed(chosen.map((entry) => entry.short));
}

/** "Weekdays at 09:00" for a cron line these words can say in full; null for any other, whose line is then shown itself. */
export function cronWords(line: string): string | null {
  const cron = parseCron(line);
  if (!cron) return null;
  let on: string | null;
  if (isAny(cron.date) && isAny(cron.month)) on = dayWords(cron.days);
  else {
    // A date and a weekday together fire on either: no short sentence says that right.
    const dates = valuesOf(cron.date, 1, 31), months = valuesOf(cron.month, 1, 12);
    if (cron.days || isAny(cron.date) || dates.length > 3 || (!isAny(cron.month) && months.length > 4)) return null;
    if (isAny(cron.month)) on = `Monthly on the ${listed(dates.map(nth))}`;
    else if (months.length === 1 && dates.length === 1) on = `Every year on ${dates[0]} ${MONTHS[months[0]! - 1]}`;
    else on = `On the ${listed(dates.map(nth))} of ${listed(months.map((month) => MONTHS[month - 1]!.slice(0, 3)))}`;
  }
  const { minute, hour } = cron;
  const minutes = "values" in minute ? minute.values : null, hours = "values" in hour ? hour.values : null;
  const often = (words: string) => (on ? `${on}, ${words[0]!.toLowerCase()}${words.slice(1)}` : words);
  const span = hours && hours.length > 1 && inRow(hours);

  if (minutes && hours && minutes.length * hours.length <= 3) return `${on ?? "Daily"} at ${listed(hours.flatMap((h) => minutes.map((m) => clock(h, m))))}`;
  if (minutes?.length === 1) {
    const past = minutes[0] === 0 ? "" : ` at ${two(minutes[0]!)} past`;
    if (!hours) return often("step" in hour && hour.step > 1 ? `Every ${hour.step} hours${past}` : `Every hour${past}`);
    return span ? often(`Every hour, ${clock(hours[0]!, minutes[0]!)} to ${clock(hours.at(-1)!, minutes[0]!)}`) : null;
  }
  if ("step" in minute) {
    const words = minute.step === 1 ? "Every minute" : `Every ${minute.step} minutes`;
    if (isAny(hour)) return often(words);
    if (span) return often(`${words}, ${clock(hours[0]!, 0)} to ${clock(hours.at(-1)!, 59)}`);
  }
  return null;
}

const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
export type Unit = keyof typeof UNITS;
/** The largest unit that divides the minutes evenly: 240 is 4 hours, 90 stays 90 minutes. */
function inUnits(minutes: number): { amount: number; unit: Unit } {
  const unit = (["days", "hours"] as const).find((name) => minutes >= UNITS[name] && minutes % UNITS[name] === 0) ?? "minutes";
  return { amount: minutes / UNITS[unit], unit };
}
export function intervalWords(minutes: number): string {
  if (minutes === 7 * UNITS.days) return "Every week";
  const { amount, unit } = inUnits(minutes);
  return amount === 1 ? `Every ${unit.slice(0, -1)}` : `Every ${amount} ${unit}`;
}
/** "10 minutes", "1 hour", "90 seconds". */
export function secondsWords(seconds: number): string {
  if (seconds % 60) return `${seconds} seconds`;
  const { amount, unit } = inUnits(seconds / 60);
  return `${amount} ${amount === 1 ? unit.slice(0, -1) : unit}`;
}

export type Timing = Pick<Schedule, "kind" | "at" | "cron" | "interval_minutes" | "timezone">;
/** When it wakes, in words; null when only the cron line itself says it. */
export function timingWords(row: Timing): string | null {
  if (row.kind === "once") return "Once";
  if (row.kind === "interval") return intervalWords(row.interval_minutes ?? 0);
  return cronWords(row.cron ?? "");
}
/** The place whose clock counts, only where it is not the reader's own: "New York". */
export function elsewhere(row: Timing, here: string): string | null {
  return row.kind !== "cron" || row.timezone === here ? null : row.timezone.split("/").at(-1)!.replaceAll("_", " ");
}

/* ---------- clocks in other time zones ---------- */

export function isZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return zone !== ""; } catch { return false; }
}
/** What a clock in `zone` shows at this instant, as a `datetime-local` field writes it. */
export function wallClock(instant: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(instant);
  const of = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  return `${of("year")}-${of("month")}-${of("day")}T${of("hour")}:${of("minute")}`;
}
/** The instant at which a clock in `zone` shows this. A time the change to summer time skips is moved past the gap. */
export function instantAt(wall: string, zone: string): number | null {
  const naive = Date.parse(`${wall}Z`);
  if (Number.isNaN(naive)) return null;
  const ahead = (at: number) => Date.parse(`${wallClock(at, zone)}Z`) - Math.floor(at / 60_000) * 60_000;
  const early = naive - ahead(naive - ahead(naive)), late = naive - ahead(naive);
  return Date.parse(`${wallClock(early, zone)}Z`) === naive ? early : Math.max(early, late);
}

/* ---------- the form ---------- */

export type WakeMode = "days" | "every" | "once" | "cron";
export interface TimingDraft { mode: WakeMode; days: number[]; time: string; amount: number | null; unit: Unit; at: string; cron: string; zone: string }

/** A cron line that is nothing but one time on set days, as the form shows it. */
function setDays(line: string): Pick<TimingDraft, "days" | "time"> | null {
  const cron = parseCron(line);
  if (!cron || !isAny(cron.date) || !isAny(cron.month) || !("values" in cron.minute) || !("values" in cron.hour)) return null;
  const { minute: { values: minutes }, hour: { values: hours } } = cron;
  if (minutes.length !== 1 || hours.length !== 1) return null;
  return { days: cron.days ?? WEEK.map((entry) => entry.day), time: clock(hours[0]!, minutes[0]!) };
}

export function timingDraft(row: Timing | null, here: string, now: number): TimingDraft {
  const zone = row?.timezone ?? here;
  const hour = 3_600_000;
  const draft: TimingDraft = { mode: "days", days: [1, 2, 3, 4, 5], time: "09:00", amount: 30, unit: "minutes", at: wallClock((Math.floor(now / hour) + 1) * hour, zone), cron: "0 9 * * 1-5", zone };
  if (row?.kind === "interval") return { ...draft, mode: "every", ...inUnits(row.interval_minutes ?? 30) };
  if (row?.kind === "once") return { ...draft, mode: "once", at: row.at ? wallClock(Date.parse(row.at), zone) : draft.at };
  if (row?.cron) return { ...draft, mode: "cron", cron: row.cron, ...(setDays(row.cron) && { mode: "days" as const, ...setDays(row.cron)! }) };
  return draft;
}

export type TimingFields = Pick<Schedule, "kind" | "at" | "cron" | "interval_minutes" | "timezone">;
export type TimingProblem = { field: "days" | "time" | "amount" | "at" | "cron" | "zone"; text: string };
/** What the server gets, or the first thing that is missing. */
export function timingFields(draft: TimingDraft, now: number): { fields: TimingFields } | { problem: TimingProblem } {
  const none = { at: null, cron: null, interval_minutes: null, timezone: draft.zone.trim() };
  if (!isZone(none.timezone)) return { problem: { field: "zone", text: "No time zone has this name. Example: Europe/Berlin." } };
  if (draft.mode === "every") {
    const minutes = (draft.amount ?? 0) * UNITS[draft.unit];
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 365 * UNITS.days) return { problem: { field: "amount", text: "Between 1 minute and 365 days." } };
    return { fields: { ...none, kind: "interval", interval_minutes: minutes } };
  }
  if (draft.mode === "once") {
    const at = instantAt(draft.at, none.timezone);
    if (at === null) return { problem: { field: "at", text: "Enter a day and a time." } };
    if (at <= now) return { problem: { field: "at", text: "Choose a time that is still to come." } };
    return { fields: { ...none, kind: "once", at: new Date(at).toISOString() } };
  }
  if (draft.mode === "cron") {
    const cron = draft.cron.trim().replace(/\s+/g, " ");
    if (cron.split(" ").length !== 5) return { problem: { field: "cron", text: "Five fields: minute, hour, day, month, weekday." } };
    return { fields: { ...none, kind: "cron", cron } };
  }
  if (!draft.days.length) return { problem: { field: "days", text: "Choose at least one day." } };
  const [hour, minute] = draft.time.split(":").map(Number);
  if (!/^\d\d:\d\d/.test(draft.time)) return { problem: { field: "time", text: "Enter a time." } };
  const days = [...draft.days].sort((a, b) => a - b);
  const day = days.length === 7 ? "*" : days.length > 2 && inRow(days) ? `${days[0]}-${days.at(-1)}` : days.join(",");
  return { fields: { ...none, kind: "cron", cron: `${minute} ${hour} * * ${day}` } };
}
