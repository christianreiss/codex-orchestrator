/** A task's times: what the form offers, what the server takes (`Timing`), and the same in words. */
import type { Timing } from "../api/chat.ts";

export type Repeat = "daily" | "weekdays" | "weekly" | "monthly" | "once" | "hours" | "cron";
export const REPEATS: Array<{ value: Repeat; label: string }> = [
  { value: "daily", label: "Every day" }, { value: "weekdays", label: "Monday to Friday" }, { value: "weekly", label: "Every week" },
  { value: "monthly", label: "Every month" }, { value: "once", label: "Once" }, { value: "hours", label: "Every few hours" }, { value: "cron", label: "Cron expression" },
];
/** Index is the day of a cron expression; 0 is Sunday. */
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface TimingForm { repeat: Repeat; time: string; weekday: string; day: string; date: string; hours: string; cron: string }

const pad = (n: number) => String(n).padStart(2, "0");
/** What `datetime-local` shows for an instant, in this browser's zone. */
export function localInput(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The plain shapes of a cron expression; anything else stays one. */
function read(cron: string): Partial<TimingForm> {
  const [minute, hour, day, month, weekday, ...rest] = cron.trim().split(/\s+/);
  const number = (value: string | undefined, max: number) => (value && /^\d{1,2}$/.test(value) && Number(value) <= max ? Number(value) : null);
  const m = number(minute, 59), h = number(hour, 23);
  if (rest.length || m === null || h === null || month !== "*") return { repeat: "cron" };
  const time = `${pad(h)}:${pad(m)}`;
  if (day === "*" && weekday === "*") return { repeat: "daily", time };
  if (day === "*" && weekday === "1-5") return { repeat: "weekdays", time };
  const d = number(weekday, 7);
  if (day === "*" && d !== null) return { repeat: "weekly", time, weekday: String(d % 7) };
  const of = number(day, 31);
  if (of && weekday === "*") return { repeat: "monthly", time, day: String(of) };
  return { repeat: "cron" };
}

export function timingForm(timing: Timing | null, now = new Date()): TimingForm {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0);
  const base: TimingForm = { repeat: "daily", time: "07:00", weekday: "1", day: "1", date: localInput(tomorrow), hours: "6", cron: "0 7 * * *" };
  if (!timing) return base;
  if (timing.kind === "once") return { ...base, repeat: "once", date: timing.at ? localInput(new Date(timing.at)) : base.date };
  if (timing.kind === "interval") return { ...base, repeat: "hours", hours: String(Math.round(((timing.interval_minutes ?? 360) / 60) * 100) / 100) };
  return { ...base, ...read(timing.cron ?? ""), cron: timing.cron ?? base.cron };
}

/** Null while the form is not complete. */
export function timingOf(form: TimingForm, time_zone: string): Timing | null {
  const none = { at: null, cron: null, interval_minutes: null, time_zone };
  if (form.repeat === "once") {
    const at = new Date(form.date);
    return form.date && !Number.isNaN(at.getTime()) ? { ...none, kind: "once", at: at.toISOString() } : null;
  }
  if (form.repeat === "hours") {
    const minutes = Math.round(Number(form.hours) * 60);
    return minutes >= 15 && minutes <= 525_600 ? { ...none, kind: "interval", interval_minutes: minutes } : null;
  }
  if (form.repeat === "cron") return form.cron.trim() ? { ...none, kind: "cron", cron: form.cron.trim() } : null;
  const clock = /^(\d\d):(\d\d)/.exec(form.time);
  if (!clock) return null;
  const at = `${Number(clock[2])} ${Number(clock[1])}`;
  const day = Number(form.day);
  if (form.repeat === "monthly" && !(Number.isInteger(day) && day >= 1 && day <= 31)) return null;
  const cron = form.repeat === "daily" ? `${at} * * *` : form.repeat === "weekdays" ? `${at} * * 1-5` : form.repeat === "weekly" ? `${at} * * ${form.weekday}` : `${at} ${day} * *`;
  return { ...none, kind: "cron", cron };
}

/** "Every Monday at 07:00"; the zone is named when it is not the reader's. */
export function timingWords(timing: Timing, zone: string, date: (iso: string) => string): string {
  if (timing.kind === "once") return timing.at ? `Once, ${date(timing.at)}` : "Once";
  if (timing.kind === "interval") {
    const minutes = timing.interval_minutes ?? 0;
    return minutes % 60 ? `Every ${minutes} minutes` : minutes === 60 ? "Every hour" : `Every ${minutes / 60} hours`;
  }
  const form = timingForm(timing);
  const words = form.repeat === "daily" ? `Every day at ${form.time}`
    : form.repeat === "weekdays" ? `Monday to Friday at ${form.time}`
    : form.repeat === "weekly" ? `Every ${WEEKDAYS[Number(form.weekday)]} at ${form.time}`
    : form.repeat === "monthly" ? `Every month on day ${form.day} at ${form.time}`
    : `Cron ${timing.cron}`;
  return timing.time_zone === zone ? words : `${words} (${timing.time_zone})`;
}

export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
