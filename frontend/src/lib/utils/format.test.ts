import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension that TypeScript rejects on a static import;
// hiding it behind a variable keeps both happy. Types come from the cast.
const formatModule: string = "./format.ts";
const { relativeTime, resetsIn, periodElapsedPercent, formatBytes, formatDateTime, formatTime, formatRange, toDate } = (await import(formatModule)) as typeof import("./format");

/** The clock every relativeTime expectation below is measured against. */
const NOW = Date.UTC(2026, 6, 29, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("relativeTime", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it("suffixes a past Date with 'ago' and a future one with 'in'", () => {
    assert.equal(relativeTime(new Date(NOW - 5 * MINUTE)), "5 minutes ago");
    assert.equal(relativeTime(new Date(NOW + 2 * HOUR)), "in 2 hours");
    assert.equal(relativeTime(new Date(NOW)), "0 seconds ago");
  });

  it("parses an ISO string", () => {
    assert.equal(relativeTime(new Date(NOW - 3 * DAY).toISOString()), "3 days ago");
  });

  it("reads a number below 1e12 as seconds and one at or above it as milliseconds", () => {
    assert.equal(relativeTime((NOW - HOUR) / 1000), "1 hour ago");
    assert.equal(relativeTime(NOW - HOUR), "1 hour ago");
  });

  it("switches units exactly at the 1e12 heuristic boundary", () => {
    // 1e12 ms is 2001-09-09; one less, read as seconds, lands ~31653 years out.
    assert.equal(relativeTime(1e12), "25 years ago");
    assert.equal(relativeTime(1e12 - 1), "in 31653 years");
  });

  it("returns an empty string for a missing or unparseable date", () => {
    assert.equal(relativeTime(null), "");
    assert.equal(relativeTime(undefined), "");
    assert.equal(relativeTime(""), "");
    assert.equal(relativeTime("not-a-date"), "");
    assert.equal(relativeTime(new Date("not-a-date")), "");
    assert.equal(relativeTime(Number.NaN), "");
  });
});

describe("resetsIn", () => {
  it("uses whole days once the reset is at least a day away", () => {
    assert.equal(resetsIn(new Date(NOW + DAY), NOW), "in 1 day");
    assert.equal(resetsIn(new Date(NOW + 6 * DAY + 4 * HOUR), NOW), "in 6 days");
    assert.equal(resetsIn(new Date(NOW + 36 * HOUR), NOW), "in 2 days");
  });

  it("keeps hours or minutes inside a day", () => {
    assert.equal(resetsIn(new Date(NOW + 3 * HOUR), NOW), "in 3 hours");
    assert.equal(resetsIn(new Date(NOW + 42 * MINUTE), NOW), "in 42 minutes");
    assert.equal(resetsIn(new Date(NOW + 30 * SECOND), NOW), "in 1 minute");
  });

  it("does not invent a countdown for a missing, past, or unparseable reset", () => {
    assert.equal(resetsIn(null, NOW), "");
    assert.equal(resetsIn("", NOW), "");
    assert.equal(resetsIn("not-a-date", NOW), "");
    assert.equal(resetsIn(new Date(NOW), NOW), "passed");
    assert.equal(resetsIn(new Date(NOW - HOUR).toISOString(), NOW), "passed");
  });
});

describe("formatBytes", () => {
  it("keeps whole bytes below 1024", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
  });

  it("switches to KB at 1024 and to MB at 1024 * 1024, with one decimal", () => {
    assert.equal(formatBytes(1024), "1.0 KB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(1024 * 1024 - 1), "1024.0 KB");
    assert.equal(formatBytes(1024 * 1024), "1.0 MB");
    assert.equal(formatBytes(1024 * 1024 * 1024 - 1), "1024.0 MB");
  });

  it("switches to GB at 1024 ** 3, with two decimals", () => {
    assert.equal(formatBytes(1024 ** 3), "1.00 GB");
    assert.equal(formatBytes(5 * 1024 ** 3), "5.00 GB");
  });

  it("picks the unit from the magnitude of a negative value", () => {
    assert.equal(formatBytes(-512), "-512 B");
    assert.equal(formatBytes(-2048), "-2.0 KB");
  });

  it("falls back to '0 B' for a missing or NaN size", () => {
    assert.equal(formatBytes(null), "0 B");
    assert.equal(formatBytes(undefined), "0 B");
    assert.equal(formatBytes(Number.NaN), "0 B");
  });
});

describe("toDate", () => {
  it("accepts dates, ISO strings and Unix seconds or milliseconds", () => {
    const at = Date.UTC(2026, 10, 5, 20, 18, 4);
    assert.equal(toDate(new Date(at))?.getTime(), at);
    assert.equal(toDate("2026-11-05T20:18:04Z")?.getTime(), at);
    assert.equal(toDate(at / 1000)?.getTime(), at);
    assert.equal(toDate(at)?.getTime(), at);
  });

  it("returns null for missing or unparseable input", () => {
    for (const value of [null, undefined, "", "not a date"]) assert.equal(toDate(value), null);
  });
});

describe("formatDateTime / formatTime", () => {
  // Fixed locale and zone: the default follows the machine, which a test must not.
  const AT = "2026-11-05T20:18:04Z";

  it("names the zone it was read in", () => {
    assert.equal(formatDateTime(AT, { locale: "en-GB", timeZone: "UTC" }), "5 Nov 2026, 20:18 UTC");
    assert.equal(formatDateTime(AT, { locale: "en-GB", timeZone: "Europe/Berlin" }), "5 Nov 2026, 21:18 CET");
  });

  it("adds seconds on request", () => {
    assert.equal(formatDateTime(AT, { locale: "en-GB", timeZone: "UTC", seconds: true }), "5 Nov 2026, 20:18:04 UTC");
  });

  it("writes a span with the zone named once, or twice across a clock change", () => {
    const berlin = { locale: "en-GB", timeZone: "Europe/Berlin" };
    assert.equal(formatRange("2026-12-06T07:00:00Z", "2026-12-10T04:00:00Z", berlin), "6 Dec, 08:00 – 10 Dec, 05:00 CET");
    assert.equal(formatRange("2026-10-24T10:00:00Z", "2026-10-26T10:00:00Z", berlin), "24 Oct, 12:00 CEST – 26 Oct, 11:00 CET");
    assert.equal(formatRange(null, "2026-12-10T04:00:00Z", berlin), "");
  });

  it("formats a time of day with its zone", () => {
    assert.equal(formatTime(AT, { locale: "en-GB", timeZone: "UTC" }), "20:18 UTC");
    assert.equal(formatTime(1_793_909_884, { locale: "en-GB", timeZone: "UTC" }), "20:18 UTC");
  });

  it("is empty for missing input instead of 'Invalid Date'", () => {
    assert.equal(formatDateTime(null), "");
    assert.equal(formatTime("garbage"), "");
  });
});

describe("periodElapsedPercent", () => {
  const end = new Date(NOW + 3 * DAY).toISOString();
  it("derives the start from the limit and clamps to the period", () => {
    assert.equal(periodElapsedPercent(end, { limitSeconds: 6 * 86400 }, NOW), 50);
    assert.equal(periodElapsedPercent(end, { limitSeconds: 86400 }, NOW), 0);
    assert.ok((periodElapsedPercent(end, { limitSeconds: 6 * 86400 }, NOW + 3 * DAY - 1) ?? 0) > 99.99);
  });
  it("prefers the provider start over the limit", () => {
    const start = new Date(NOW - DAY).toISOString();
    assert.equal(periodElapsedPercent(end, { startsAt: start, limitSeconds: 86400 }, NOW), 25);
  });
  it("is unknown without a usable end, length or an unexpired period", () => {
    for (const value of [null, undefined, "", "bad"]) assert.equal(periodElapsedPercent(value, { limitSeconds: 86400 }, NOW), null);
    assert.equal(periodElapsedPercent(new Date(NOW - 1).toISOString(), { limitSeconds: 86400 }, NOW), null);
    assert.equal(periodElapsedPercent(end, {}, NOW), null);
    assert.equal(periodElapsedPercent(end, { limitSeconds: 0 }, NOW), null);
    assert.equal(periodElapsedPercent(end, { startsAt: end }, NOW), null);
  });
});
