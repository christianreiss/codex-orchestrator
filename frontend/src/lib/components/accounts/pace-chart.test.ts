import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import type { PaceChart } from "../../api/accounts-pace";

const modulePath: string = "./pace-chart.ts";
const chartLib = await import(modulePath) as typeof import("./pace-chart");
// Charts computed by the server's `buildPaceChart` (`quota-pace-chart-fixtures.test.ts`).
const examples = JSON.parse(readFileSync(new URL("../../../../e2e/quota-pace-chart-examples.json", import.meta.url), "utf8")) as Record<string, { chart: PaceChart }>;
const normal = examples.normal!.chart;
const ms = (iso: string) => Date.parse(iso);

it("scales the chart span onto the plot and keeps the axis bands inside the height", () => {
  const frame = chartLib.chartFrame(normal, 1000, 2);
  assert.equal(frame.compact, false);
  assert.equal(frame.x(ms(normal.from)), frame.left);
  assert.equal(frame.x(ms(normal.until)), frame.left + frame.plotWidth);
  assert.equal(frame.x(ms(normal.computed_at)), frame.left + frame.plotWidth / 2);
  assert.equal(frame.y(100), frame.top);
  assert.equal(frame.y(0), frame.top + frame.plotHeight);
  assert.equal(frame.y(140), frame.top, "clamped");
  assert.equal(frame.height, frame.top + frame.plotHeight + 24);
  assert.equal(chartLib.chartFrame(normal, 390, 0).compact, true);
});

it("splits a line where it changes between read and not read, and keeps resets solid", () => {
  const frame = { x: (t: number) => (t - ms("2026-11-30T00:00:00Z")) / 3_600_000, y: (v: number) => 100 - v };
  const parts = chartLib.linePaths([
    { at: "2026-11-30T00:00:00Z", used: 10 },
    { at: "2026-11-30T01:00:00Z", used: 20 },
    { at: "2026-11-30T05:00:00Z", used: 40, unobserved: true },
    { at: "2026-11-30T05:00:00Z", used: 0, unobserved: true },
    { at: "2026-11-30T06:00:00Z", used: 5 },
  ], frame);
  assert.deepEqual(parts, [
    { d: "M0.0 90.0 L1.0 80.0", unobserved: false },
    { d: "M1.0 80.0 L5.0 60.0", unobserved: true },
    { d: "M5.0 60.0 L5.0 100.0 L6.0 95.0", unobserved: false },
  ]);
});

it("reads a polyline back, taking the value after a reset at its instant", () => {
  const line = [
    { at: "2026-11-30T00:00:00Z", used: 10 },
    { at: "2026-11-30T10:00:00Z", used: 50 },
    { at: "2026-11-30T10:00:00Z", used: 0 },
    { at: "2026-11-30T20:00:00Z", used: 40 },
  ];
  assert.equal(chartLib.valueAt(line, ms("2026-11-30T05:00:00Z")), 30);
  assert.equal(chartLib.valueAt(line, ms("2026-11-30T10:00:00Z")), 0);
  assert.equal(chartLib.valueAt(line, ms("2026-11-30T15:00:00Z")), 20);
  assert.equal(chartLib.valueAt(line, ms("2026-12-01T00:00:00Z")), null);
});

it("names each reset with its level and what expires there, shortly on a phone", () => {
  const ics = normal.accounts.find((a) => a.label === "Cod")!;
  const past = ics.resets.find((r) => r.when === "past")!;
  assert.equal(chartLib.resetText(ics, past), "Cod ≥70 % · 30 expired");
  assert.equal(chartLib.resetText(ics, ics.resets.find((r) => r.when === "future")!), "Cod 100 %");
  assert.equal(chartLib.resetText(ics, past, true), "Cod");
  assert.equal(chartLib.resetText(ics, { ...past, used_percent: null }), "Cod reset");
  assert.equal(chartLib.resetText(ics, { ...past, when: "future", used_percent: 80, lower_bound: false, expiring_points: 20 }), "Cod 80 % · 20 expire");
});

it("places reset labels in rows without overlap and inside the plot's width", () => {
  const frame = chartLib.chartFrame(normal, 1000, 0);
  const { marks, rows } = chartLib.resetMarks(normal, frame);
  assert.ok(rows >= 1 && rows <= 3);
  const placed = marks.filter((m) => m.row !== null);
  for (const a of placed)
    for (const b of placed) {
      if (a === b || a.row !== b.row) continue;
      const span = (m: typeof a) => (m.anchorEnd ? [m.x - chartLib.textWidth(m.text) - 12, m.x] : [m.x, m.x + chartLib.textWidth(m.text) + 12]);
      const [a1, a2] = span(a);
      const [b1, b2] = span(b);
      assert.ok(a2 < b1 || b2 < a1, `${a.text} overlaps ${b.text}`);
    }
  for (const m of placed) {
    const [start, end] = m.anchorEnd ? [m.x - chartLib.textWidth(m.text) - 12, m.x] : [m.x, m.x + chartLib.textWidth(m.text) + 12];
    assert.ok(start >= frame.left - 4 && end <= frame.left + frame.plotWidth + 4, m.text);
  }
});

it("keeps end labels 13 px apart and leaves them out when compact", () => {
  const frame = chartLib.chartFrame(normal, 1000, 2);
  const labels = chartLib.endLabels(normal, frame);
  assert.deepEqual(labels.map((l) => l.text).sort(), ["Average", "Bay", "Cod", "Private"]);
  const ys = labels.map((l) => l.y).sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i]! - ys[i - 1]! >= 13 - 1e-9);
  assert.deepEqual(chartLib.endLabels(normal, chartLib.chartFrame(normal, 390, 2)), []);
});

it("reads every line at an instant, from the forecast ahead of now", () => {
  const before = chartLib.readout(normal, ms(normal.computed_at) - 2 * 3_600_000);
  assert.equal(before.forecast, false);
  assert.deepEqual(before.rows.map((r) => r.label), ["Average", "Private", "Cod", "Bay"]);
  assert.ok(before.rows.every((r) => r.value !== null));
  const dry = normal.dry[0]!;
  const inside = chartLib.readout(normal, (ms(dry.from) + ms(dry.until)) / 2);
  assert.equal(inside.forecast, true);
  assert.equal(inside.empty, true);
  assert.ok(inside.rows.filter((r) => r.key !== "average").every((r) => Math.round(r.value!) === 100));
});

it("tables every reset in time order and keeps unknown levels as a dash", () => {
  const rows = chartLib.resetRows(examples.no_history!.chart);
  assert.deepEqual(rows.map((r) => r.at), [...rows.map((r) => r.at)].sort());
  const past = rows.filter((r) => r.when === "past");
  assert.ok(past.length > 0);
  assert.ok(past.every((r) => r.used === "—" && r.expiring === "—" && r.note === "Not read in that window"));
  const normalRows = chartLib.resetRows(normal);
  assert.equal(normalRows.find((r) => r.label === "Cod" && r.when === "past")!.note, "Last reading before the reset");
  assert.equal(normalRows.find((r) => r.label === "Cod" && r.when === "future")!.note, "Forecast at the current pace");
});

it("has lines to draw unless no account has a reading", () => {
  assert.equal(chartLib.chartHasLines(normal), true);
  assert.equal(chartLib.chartHasLines({ ...normal, accounts: normal.accounts.map((a) => ({ ...a, measured: [], forecast: [] })) }), false);
  assert.equal(chartLib.currentValue(normal.accounts.find((a) => a.label === "Cod")!), 95);
});

it("starts an engine without history (Grok, Kimi) a day before now", () => {
  for (const chart of [examples.no_history!.chart, examples.no_history_kimi!.chart]) {
    const frame = chartLib.chartFrame(chart, 1000, 0);
    assert.equal(frame.from, ms(chart.computed_at) - chartLib.NO_HISTORY_PAST_MS, chart.engine);
    assert.equal(frame.until, ms(chart.until));
  }
  assert.equal(chartLib.chartFrame(normal, 1000, 0).from, ms(normal.from));
});

it("spaces day labels so they never touch", () => {
  for (const width of [320, 390, 710, 1000, 1400]) {
    const frame = chartLib.chartFrame(normal, width, 0);
    const step = chartLib.dayStep(frame);
    const perDay = frame.plotWidth / 14;
    assert.ok(step * perDay >= chartLib.textWidth(frame.compact ? "Wed" : "Wed 25") + 14, `width ${width}`);
  }
  assert.equal(chartLib.dayStep(chartLib.chartFrame(normal, 1400, 0)), 1);
});

it("labels a coming reset where points expire before past resets when rows run out", () => {
  const room = examples.room!.chart;
  const frame = chartLib.chartFrame(room, 710, 0);
  const { marks } = chartLib.resetMarks(room, frame, 1);
  const expiring = marks.filter((m) => m.when === "future" && (m.reset.expiring_points ?? 0) >= 1).sort((a, b) => b.reset.expiring_points! - a.reset.expiring_points!);
  assert.ok(expiring.length > 0);
  assert.ok(expiring[0]!.row !== null, "the largest coming waste keeps its label");
});

it("gives the largest coming loss its level and points, not only its name", () => {
  const room = examples.room!.chart;
  for (const width of [1126, 710]) {
    const { marks } = chartLib.resetMarks(room, chartLib.chartFrame(room, width, 0));
    const largest = marks.filter((m) => m.when === "future").sort((a, b) => (b.reset.expiring_points ?? 0) - (a.reset.expiring_points ?? 0))[0]!;
    assert.equal(largest.text, "Private 15 % · 85 expire", `${width}`);
    assert.notEqual(largest.row, null, `${width}`);
  }
});

it("widens a short empty span to stay visible and explains dots only when drawn", () => {
  const frame = chartLib.chartFrame(normal, 390, 0);
  assert.ok(chartLib.drySpans(normal, frame).every((s) => s.width >= chartLib.MIN_DRY_WIDTH));
  const solid = { ...normal, accounts: normal.accounts.map((a) => ({ ...a, measured: a.measured.map(({ at, used }) => ({ at, used })) })), average: { ...normal.average, measured: normal.average.measured.map(({ at, used }) => ({ at, used })) } };
  assert.equal(chartLib.chartHasUnobserved(solid), false);
});

it("labels the reset the summary names and every coming reset where points expire", () => {
  for (const kind of ["normal", "empty", "room"] as const) {
    const chart = examples[kind]!.chart;
    for (const width of [1126, 710]) {
      const frame = chartLib.chartFrame(chart, width, 0);
      const { marks, empties } = chartLib.resetMarks(chart, frame);
      const firstDryEnd = chart.dry[0] ? ms(chart.dry[0].until) : null;
      for (const m of marks) {
        const important = m.when === "future" && ((m.reset.expiring_points ?? 0) >= 1 || (firstDryEnd !== null && Math.abs(m.at - firstDryEnd) <= 60_000));
        if (important && m.at <= frame.until) assert.notEqual(m.row, null, `${kind} ${width}: ${m.text}`);
      }
      assert.ok(empties.every((e) => e.row !== null), `${kind} ${width}: Empty`);
    }
  }
});

it("scales a sparkline onto its box with the same span and clamping as the chart", () => {
  const frame = chartLib.sparkFrame(normal, 240, 56);
  assert.equal(frame.x(ms(normal.from)), 2);
  assert.equal(frame.x(ms(normal.until)), 238);
  assert.equal(frame.y(100), 2);
  assert.equal(frame.y(0), 54);
  assert.equal(frame.y(140), 2, "over 100 % stays inside the box");
  assert.equal(frame.x(ms(normal.until) + 86_400_000), 238, "past the end stays inside the box");
  const paths = chartLib.linePaths(normal.average.measured, frame);
  assert.ok(paths.length > 0 && paths[0]!.d.startsWith("M"));
});
