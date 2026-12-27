import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./wake-timing.ts";
const { cronWords, dayWords, elsewhere, instantAt, intervalWords, isZone, secondsWords, timingDraft, timingFields, timingWords, wallClock } = (await import(modulePath)) as typeof import("./wake-timing");

const NOW = Date.parse("2026-12-27T03:20:00Z");
const HERE = "Europe/Berlin";
const row = (over: object) => ({ kind: "cron" as const, at: null, cron: null, interval_minutes: null, timezone: HERE, ...over });

describe("a cron line in words", () => {
  for (const [line, words] of [
    ["0 9 * * 1-5", "Weekdays at 09:00"],
    ["0 9 * * MON-FRI", "Weekdays at 09:00"],
    ["30 2 * * *", "Daily at 02:30"],
    ["0 7 * * 1", "Mondays at 07:00"],
    ["0 7 * * 7", "Sundays at 07:00"],
    ["0 10 * * 0,6", "Weekends at 10:00"],
    ["15 6 * * 1,3,5", "Mon, Wed and Fri at 06:15"],
    ["0 8 * * 1-4", "Mon–Thu at 08:00"],
    ["0 9,17 * * *", "Daily at 09:00 and 17:00"],
    ["0,30 9 * * 1", "Mondays at 09:00 and 09:30"],
    ["0 8 1 * *", "Monthly on the 1st at 08:00"],
    ["0 8 2,15,23 * *", "Monthly on the 2nd, 15th and 23rd at 08:00"],
    ["0 8 1 */3 *", "On the 1st of Jan, Apr, Jul and Oct at 08:00"],
    ["0 0 24 12 *", "Every year on 24 December at 00:00"],
    ["* * * * *", "Every minute"],
    ["*/10 * * * *", "Every 10 minutes"],
    ["*/10 8-18 * * 1-5", "Weekdays, every 10 minutes, 08:00 to 18:59"],
    ["0 * * * *", "Every hour"],
    ["15 * * * *", "Every hour at 15 past"],
    ["0 */6 * * *", "Every 6 hours"],
    ["0 8-17 * * 1-5", "Weekdays, every hour, 08:00 to 17:00"],
  ] as const) it(line, () => assert.equal(cronWords(line), words));

  it("leaves a line alone that no short sentence says right", () => {
    // Date and weekday together fire on either of the two.
    for (const line of ["0 9 13 * 5", "0 1,5,9,13 * * *", "0 9 */2 * *", "5-20 9 * * *", "0 9 * * 1#2", "0 9 * *", "61 9 * * *", "0 25 * * *", "nonsense"]) assert.equal(cronWords(line), null, line);
  });
  it("names set days", () => {
    assert.equal(dayWords([0, 1, 2, 3, 4, 5, 6]), null);
    assert.equal(dayWords([6, 0, 5]), "Fri–Sun");
    assert.equal(dayWords([2, 4]), "Tue and Thu");
  });
});

describe("other timings in words", () => {
  it("uses the largest unit that fits", () => {
    assert.deepEqual([1, 30, 60, 90, 240, 1440, 2880, 10080].map(intervalWords), ["Every minute", "Every 30 minutes", "Every hour", "Every 90 minutes", "Every 4 hours", "Every day", "Every 2 days", "Every week"]);
    assert.deepEqual([60, 90, 600, 3600, 7200].map(secondsWords), ["1 minute", "90 seconds", "10 minutes", "1 hour", "2 hours"]);
  });
  it("names the place only when its clock is not the reader's", () => {
    assert.equal(timingWords(row({ kind: "once", at: "2026-12-28T08:00:00Z" })), "Once");
    assert.equal(elsewhere(row({ cron: "0 9 * * *" }), HERE), null);
    assert.equal(elsewhere(row({ cron: "0 9 * * *", timezone: "America/New_York" }), HERE), "New York");
    assert.equal(elsewhere(row({ kind: "interval", interval_minutes: 5, timezone: "America/New_York" }), HERE), null);
  });
});

describe("clocks in other time zones", () => {
  it("reads and sets them, on both sides of a clock change", () => {
    assert.equal(wallClock(Date.parse("2026-12-27T08:00:00Z"), HERE), "2026-12-27T09:00");
    assert.equal(instantAt("2026-12-27T09:00", HERE), Date.parse("2026-12-27T08:00:00Z"));
    assert.equal(instantAt("2026-07-01T09:00", HERE), Date.parse("2026-07-01T07:00:00Z"));
    assert.equal(instantAt("2026-07-01T09:00", "America/New_York"), Date.parse("2026-07-01T13:00:00Z"));
    assert.equal(instantAt("2027-03-28T03:00", HERE), Date.parse("2027-03-28T01:00:00Z"));
    assert.equal(instantAt("2026-10-25T03:00", HERE), Date.parse("2026-10-25T02:00:00Z"));
    assert.equal(instantAt("", HERE), null);
  });
  it("moves a time that does not exist past the gap", () => {
    assert.equal(wallClock(instantAt("2027-03-28T02:30", HERE)!, HERE), "2027-03-28T03:30");
  });
  it("knows a time zone by its name", () => {
    assert.deepEqual(["Europe/Berlin", "UTC", "Berlin", ""].map(isZone), [true, true, false, false]);
  });
});

describe("the timing in the form", () => {
  it("starts with weekdays at nine, and with the next full hour for a single time", () => {
    const draft = timingDraft(null, HERE, NOW);
    assert.deepEqual([draft.mode, draft.days, draft.time, draft.at, draft.zone], ["days", [1, 2, 3, 4, 5], "09:00", "2026-12-27T05:00", HERE]);
    assert.deepEqual(timingFields(draft, NOW), { fields: { kind: "cron", cron: "0 9 * * 1-5", at: null, interval_minutes: null, timezone: HERE } });
  });
  it("gives every stored timing back as it was", () => {
    for (const stored of [
      row({ cron: "0 9 * * 1-5" }), row({ cron: "30 2 * * *" }), row({ cron: "15 6 * * 1,3,5" }), row({ cron: "*/10 8-18 * * 1-5" }), row({ cron: "0 8 1 * *", timezone: "UTC" }),
      row({ kind: "interval", interval_minutes: 5 }), row({ kind: "interval", interval_minutes: 240 }), row({ kind: "interval", interval_minutes: 90 }),
      row({ kind: "once", at: "2026-12-28T08:00:00.000Z" }), row({ kind: "once", at: "2027-07-01T13:00:00.000Z", timezone: "America/New_York" }),
    ]) assert.deepEqual(timingFields(timingDraft(stored, HERE, NOW), NOW), { fields: stored });
  });
  it("shows days and a clock where the line is nothing more, and the line itself otherwise", () => {
    assert.equal(timingDraft(row({ cron: "15 6 * * 1,3,5" }), HERE, NOW).mode, "days");
    assert.deepEqual(timingDraft(row({ cron: "30 2 * * *" }), HERE, NOW).days, [1, 2, 3, 4, 5, 6, 0]);
    assert.equal(timingDraft(row({ cron: "*/10 8-18 * * 1-5" }), HERE, NOW).mode, "cron");
  });
  it("says what is missing", () => {
    const draft = timingDraft(null, HERE, NOW);
    const problem = (over: object) => { const result = timingFields({ ...draft, ...over }, NOW); return "problem" in result ? result.problem.field : null; };
    assert.deepEqual([problem({ days: [] }), problem({ time: "" }), problem({ mode: "every", amount: null }), problem({ mode: "every", amount: 1.5 }), problem({ mode: "every", amount: 366, unit: "days" })], ["days", "time", "amount", "amount", "amount"]);
    assert.deepEqual([problem({ mode: "once", at: "" }), problem({ mode: "once", at: "2026-12-27T04:00" }), problem({ mode: "cron", cron: "0 9 * *" }), problem({ zone: "Berlin" })], ["at", "at", "cron", "zone"]);
  });
});
