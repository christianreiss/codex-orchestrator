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
  const frame = chartLib.chartFrame(normal, 1000);
  assert.equal(frame.compact, false);
  assert.equal(frame.x(ms(normal.from)), frame.left);
  assert.equal(frame.x(ms(normal.until)), frame.left + frame.plotWidth);
  assert.equal(frame.x(ms(normal.computed_at)), frame.left + frame.plotWidth / 2);
  assert.equal(frame.y(100), frame.top);
  assert.equal(frame.y(0), frame.top + frame.plotHeight);
  assert.equal(frame.y(140), frame.top, "clamped");
  assert.equal(frame.height, frame.top + frame.plotHeight + 24);
  assert.equal(chartLib.chartFrame(normal, 390).compact, true);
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

it("names each reset with its level and what expires there", () => {
  const ics = normal.accounts.find((a) => a.label === "Cod")!;
  const past = ics.resets.find((r) => r.when === "past")!;
  assert.equal(chartLib.resetText(ics, past), "Cod ≥70% · 30% went unused");
  assert.equal(chartLib.resetText(ics, ics.resets.find((r) => r.when === "future")!), "Cod 100%");
  assert.equal(chartLib.resetText(ics, { ...past, used_percent: null }), "Cod reset");
  assert.equal(chartLib.resetText(ics, { ...past, when: "future", used_percent: 80, lower_bound: false, expiring_points: 20 }), "Cod 80% · 20% will go unused");
  assert.equal(chartLib.resetText(ics, { ...past, when: "future", used_percent: 99, lower_bound: false, expiring_points: 1 }), "Cod 99% · 1% will go unused");
});

it("keeps every text above the plot apart and inside it, at every width", () => {
  const apart = (spans: Array<{ text: string; span: [number, number] }>, frame: { left: number; plotWidth: number }, where: string) => {
    for (const a of spans) {
      assert.ok(a.span[0] >= frame.left - 0.01 && a.span[1] <= frame.left + frame.plotWidth + 0.01, `${where}: ${a.text} leaves the plot`);
      for (const b of spans) assert.ok(a === b || a.span[1] < b.span[0] || b.span[1] < a.span[0], `${where}: ${a.text} overlaps ${b.text}`);
    }
  };
  for (const [kind, { chart }] of Object.entries(examples))
    for (const width of [320, 390, 710, 1000, 1126, 1400]) {
      const frame = chartLib.chartFrame(chart, width);
      const marks = chartLib.resetMarks(chart, frame);
      const named = marks.filter((m) => m.label !== null).map((m) => ({ text: m.name, x: m.x, span: chartLib.labelSpan(m, m.label!) }));
      apart(named, frame, `${kind} ${width}`);
      apart(chartLib.headerWords(chart, frame, marks).map((word) => ({ text: word.text, span: chartLib.wordSpan(word) })), frame, `${kind} ${width}`);
      const now = frame.x(frame.now);
      for (const name of named) {
        assert.ok(name.span[1] < now || name.span[0] > now, `${kind} ${width}: ${name.text} crosses the Now line`);
        for (const mark of marks) assert.ok(mark.x === name.x || name.span[1] < mark.x - 4 || name.span[0] > mark.x + 4, `${kind} ${width}: ${name.text} covers the mark of ${mark.name}`);
      }
    }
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

it("follows the order of the list above it, colours kept, and puts an account that list lacks last", () => {
  const [first, second, third] = normal.accounts.map((a) => a.account_id) as [number, number, number];
  const ordered = chartLib.inListOrder(normal, [third, first, second]);
  assert.deepEqual(ordered.accounts.map((a) => [a.label, a.slot]), [["Bay", 2], ["Private", 0], ["Cod", 1]]);
  assert.deepEqual(chartLib.readout(ordered, ms(normal.computed_at)).rows.map((r) => r.label), ["Average", "Bay", "Private", "Cod"]);
  assert.deepEqual(chartLib.inListOrder(normal, [third]).accounts.map((a) => a.label), ["Bay", "Private", "Cod"]);
  assert.deepEqual(normal.accounts.map((a) => a.label), ["Private", "Cod", "Bay"], "the answer itself stays as it was sent");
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
    const frame = chartLib.chartFrame(chart, 1000);
    assert.equal(frame.from, ms(chart.computed_at) - chartLib.NO_HISTORY_PAST_MS, chart.engine);
    assert.equal(frame.until, ms(chart.until));
  }
  assert.equal(chartLib.chartFrame(normal, 1000).from, ms(normal.from));
});

it("spaces day labels so they never touch", () => {
  for (const width of [320, 390, 710, 1000, 1400]) {
    const frame = chartLib.chartFrame(normal, width);
    const step = chartLib.dayStep(frame);
    const perDay = frame.plotWidth / 14;
    assert.ok(step * perDay >= chartLib.textWidth(frame.compact ? "Wed" : "Wed 25") + 14, `width ${width}`);
  }
  assert.equal(chartLib.dayStep(chartLib.chartFrame(normal, 1400)), 1);
});

it("never lets a past reset take the name of a coming one where points expire", () => {
  const room = examples.room!.chart;
  // Six more past resets right before now, all with losses of their own.
  const past = room.accounts[0]!.resets.find((r) => r.when === "past")!;
  const crowded = { ...room, accounts: room.accounts.map((a, i) => ({ ...a, resets: [...a.resets, ...[1, 5].map((h) => ({ ...past, at: new Date(ms(room.computed_at) - (h + i) * 3_600_000).toISOString() }))] })) };
  const coming = (chart: PaceChart, width: number) => chartLib.resetMarks(chart, chartLib.chartFrame(chart, width)).filter((m) => m.when === "future").map((m) => [m.name, m.label]);
  for (const width of [320, 390, 710, 1126]) assert.deepEqual(coming(crowded, width), coming(room, width), `${width}`);
  for (const width of [710, 1126]) assert.notEqual(coming(crowded, width).find(([name]) => name === "Private")![1], null, `${width}: the largest coming waste keeps its name`);
});

it("gives the largest coming loss its level and what goes unused, not only its name", () => {
  const room = examples.room!.chart;
  // On a phone the name finds no room beside its mark, so the words over it lead with it.
  for (const [width, text] of [[1126, "15% · 85% will go unused"], [710, "15% · 85% will go unused"], [390, "Private: 85% unused"], [358, "Private: 85% unused"]] as const) {
    const frame = chartLib.chartFrame(room, width);
    const marks = chartLib.resetMarks(room, frame);
    const largest = marks.filter((m) => m.when === "future").sort((a, b) => (b.reset.expiring_points ?? 0) - (a.reset.expiring_points ?? 0))[0]!;
    const word = chartLib.headerWords(room, frame, marks).find((entry) => entry.key === "loss")!;
    assert.equal(word.text, text, `${width}`);
    assert.ok(chartLib.wordSpan(word)[0] < largest.x && chartLib.wordSpan(word)[1] >= Math.min(largest.x, frame.left + frame.plotWidth) - 0.01, `${width}: over its own reset`);
    assert.equal(largest.name, "Private", `${width}`);
    assert.ok(largest.label !== null || word.text.startsWith("Private"), `${width}: named once`);
  }
});

it("widens a short empty span to stay visible and explains dots only when drawn", () => {
  const frame = chartLib.chartFrame(normal, 390);
  assert.ok(chartLib.drySpans(normal, frame).every((s) => s.width >= chartLib.MIN_DRY_WIDTH));
  const solid = { ...normal, accounts: normal.accounts.map((a) => ({ ...a, measured: a.measured.map(({ at, used }) => ({ at, used })) })), average: { ...normal.average, measured: normal.average.measured.map(({ at, used }) => ({ at, used })) } };
  assert.equal(chartLib.chartHasUnobserved(solid), false);
});

it("labels the reset the summary names and every coming reset where points expire", () => {
  for (const kind of ["normal", "empty", "room"] as const) {
    const chart = examples[kind]!.chart;
    for (const width of [1126, 710]) {
      const frame = chartLib.chartFrame(chart, width);
      const marks = chartLib.resetMarks(chart, frame);
      const firstDryEnd = chart.dry[0] ? ms(chart.dry[0].until) : null;
      for (const m of marks) {
        const important = m.when === "future" && ((m.reset.expiring_points ?? 0) >= 1 || (firstDryEnd !== null && Math.abs(m.at - firstDryEnd) <= 60_000));
        if (important && m.at <= frame.until) assert.notEqual(m.label, null, `${kind} ${width}: ${m.name}`);
      }
      assert.equal(chartLib.headerWords(chart, frame, marks).filter((word) => word.key === "empty").length, chart.dry.length, `${kind} ${width}: Empty`);
    }
  }
});

it("scales a sparkline onto its box with the same span and clamping as the chart", () => {
  const frame = chartLib.sparkFrame(normal, 240, 56);
  assert.equal(frame.x(ms(normal.from)), 2);
  assert.equal(frame.x(ms(normal.until)), 238);
  assert.equal(frame.y(100), 2);
  assert.equal(frame.y(0), 54);
  assert.equal(frame.y(140), 2, "over 100% stays inside the box");
  assert.equal(frame.x(ms(normal.until) + 86_400_000), 238, "past the end stays inside the box");
  const paths = chartLib.linePaths(normal.average.measured, frame);
  assert.ok(paths.length > 0 && paths[0]!.d.startsWith("M"));
});
