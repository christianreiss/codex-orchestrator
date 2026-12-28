import assert from "node:assert/strict";
import { test } from "node:test";
import { timingForm, timingOf, timingWords } from "./timing.ts";

const zone = "Europe/Berlin";
const cron = (expression: string) => ({ kind: "cron" as const, at: null, cron: expression, interval_minutes: null, time_zone: zone });

test("the offered shapes survive the way there and back", () => {
  for (const [expression, words] of [
    ["0 7 * * *", "Every day at 07:00"], ["30 18 * * 1-5", "Monday to Friday at 18:30"], ["5 9 * * 0", "Every Sunday at 09:05"],
    ["0 8 31 * *", "Every month on day 31 at 08:00"], ["*/20 * * * *", "Cron */20 * * * *"], ["0 7 * 3 *", "Cron 0 7 * 3 *"],
  ] as const) {
    assert.deepEqual(timingOf(timingForm(cron(expression)), zone), cron(expression));
    assert.equal(timingWords(cron(expression), zone, String), words);
  }
});

test("hours, once and what is not complete", () => {
  const form = timingForm(null, new Date(2026, 11, 28, 15, 0));
  assert.equal(form.date, "2026-12-29T09:00");
  assert.equal(timingOf({ ...form, repeat: "hours", hours: "1.5" }, zone)!.interval_minutes, 90);
  assert.equal(timingOf({ ...form, repeat: "hours", hours: "0.1" }, zone), null);
  assert.equal(timingOf({ ...form, repeat: "once", date: "" }, zone), null);
  assert.equal(timingOf({ ...form, repeat: "once" }, zone)!.at, new Date(2026, 11, 29, 9, 0).toISOString());
  assert.equal(timingOf({ ...form, repeat: "monthly", day: "32" }, zone), null);
  assert.equal(timingWords({ ...cron("0 7 * * *"), time_zone: "UTC" }, zone, String), "Every day at 07:00 (UTC)");
  assert.equal(timingWords({ kind: "interval", at: null, cron: null, interval_minutes: 360, time_zone: zone }, zone, String), "Every 6 hours");
});
