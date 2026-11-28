import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import type { EnginePace } from "../../api/accounts-pace";

const modulePath: string = "./pace.ts";
const pace = await import(modulePath) as typeof import("./pace");
// Payloads computed by the server's `buildEnginePace` (worked examples A–C plus an unknown pool).
const examples = JSON.parse(readFileSync(new URL("../../../../e2e/quota-pace-examples.json", import.meta.url), "utf8")) as Record<"room" | "on_course" | "hot" | "unknown", EnginePace>;

it("names every verdict in words with a matching badge tone", () => {
  assert.deepEqual(pace.VERDICTS.room, { label: "Room to spare", variant: "info" });
  assert.deepEqual(pace.VERDICTS.on_course, { label: "On course", variant: "secondary" });
  assert.deepEqual(pace.VERDICTS.hot, { label: "Too hot", variant: "warning" });
  assert.deepEqual(pace.VERDICTS.unknown, { label: "Usage unavailable", variant: "outline" });
});

it("formats rates like the server and agents only when there is a figure", () => {
  assert.equal(pace.rateText(0.6666), "0.67");
  assert.equal(pace.rateText(2.6833), "2.7");
  assert.equal(pace.rateText(12.4), "12");
  assert.equal(pace.signedRate(0.429), "+0.43");
  assert.equal(pace.signedRate(-0.8167), "−0.82");
  assert.equal(pace.agentsText(1), "about 1 more agent running continuously");
  assert.equal(pace.agentsText(3), "about 3 more agents running continuously");
  assert.equal(pace.agentsText(-2), "about 2 fewer agents");
  assert.equal(pace.agentsText(0), "");
  assert.equal(pace.agentsText(null), "");
});

it("Room to spare: the floor is still ahead, the ceiling has headroom", () => {
  const band = examples.room.band!;
  assert.equal(pace.floorText(band), "At least 1.1 points/h (+0.43, about 1 more agent running continuously)");
  assert.equal(pace.ceilingText(band), "Up to 2.7 points/h (+2.0, about 3 more agents running continuously)");
  assert.deepEqual(pace.wasteRows(examples.room).map(({ label, points, at }) => [label, points, at]), [
    ["ICS", 4, "2026-12-01T12:00:00.000Z"],
    ["DLS", 48, "2026-12-03T12:00:00.000Z"],
  ]);
  assert.deepEqual(pace.excludedRows(examples.room).map(({ label, words }) => [label, words]), [["Spare", "no reading"]]);
});

it("On course: a negative distance to the floor reads as reached, never as a negative agent count", () => {
  const band = examples.on_course.band!;
  assert.equal(pace.floorText(band), "1.1 points/h, already reached at the current pace");
  assert.equal(pace.ceilingText(band), "Up to 2.7 points/h (+1.2, about 1 more agent running continuously)");
  assert.deepEqual(pace.wasteRows(examples.on_course), []);
});

it("Too hot: the ceiling says to stay below it, with fewer agents", () => {
  assert.equal(pace.ceilingText(examples.hot.band!), "Stay below 2.7 points/h (−0.82, about 2 fewer agents)");
});

it("Unknown has no band and names its uncounted account", () => {
  assert.equal(examples.unknown.band, null);
  assert.equal(pace.basisText(examples.unknown.demand.basis), "");
  assert.deepEqual(pace.excludedRows(examples.unknown).map(({ words }) => words), ["no reading"]);
});

it("puts the demand basis and low-confidence reasons into words", () => {
  assert.equal(pace.basisText("history_24h"), "measured over the last 24 h");
  assert.match(pace.basisText("window_average"), /average/);
  for (const reason of ["partial_coverage", "window_average", "mixed_plans", "aged_with_sessions"] as const) assert.ok(pace.REASON_WORDS[reason].length > 20);
  assert.equal(pace.strategyText("reset_aware"), "Expiring first");
  assert.equal(pace.strategyText("balanced"), "Balanced");
});

it("an aged reading is a lower bound with its report time", () => {
  const aged = structuredClone(examples.room);
  aged.accounts[0].long.freshness = "aged";
  aged.accounts[0].long.observed_at = "2026-11-28T10:00:00.000Z";
  assert.deepEqual(pace.agedReadings(aged), [{ account_id: 1, label: "Private", used: "≥86 %", observed_at: "2026-11-28T10:00:00.000Z" }]);
  assert.deepEqual(pace.agedReadings(examples.room), []);
  assert.equal(pace.usedText({ used_percent: 15.6, freshness: "fresh" }), "16 %");
});

it("shows engines in fleet order and tolerates a response without engines", () => {
  const data = { computed_at: "2026-11-28T12:00:00.000Z", engines: { claude: examples.room, codex: { ...examples.hot, engine: "codex" as const } } };
  assert.deepEqual(pace.paceEngines(data, ["codex", "claude", "grok", "kimi"]).map((p) => p.engine), ["codex", "claude"]);
  assert.deepEqual(pace.paceEngines(data, ["claude"]).map((p) => p.engine), ["claude"]);
  assert.deepEqual(pace.paceEngines({}, ["claude"]), []);
  assert.deepEqual(pace.paceEngines(undefined, ["claude"]), []);
});

it("an account caption is the server's mark text, hidden when empty or not counted", () => {
  const data = { computed_at: "x", engines: { claude: examples.room } };
  assert.equal(pace.accountMark(data, "claude", 3), "Behind linear pace by 12 points · 48 points expire at reset");
  assert.equal(pace.accountMark(data, "claude", 4), null);
  assert.equal(pace.accountMark(data, "codex", 1), null);
  const blank = structuredClone(examples.room);
  blank.accounts[0].mark_text = "";
  assert.equal(pace.accountMark({ computed_at: "x", engines: { claude: blank } }, "claude", 1), null);
});

it("announces only verdict changes, never the first load", () => {
  const label = (engine: string) => (engine === "claude" ? "Claude" : engine);
  assert.equal(pace.verdictAnnouncement(null, [examples.room], label), "");
  const before = new Map([["claude", "room" as const]]);
  assert.equal(pace.verdictAnnouncement(before, [examples.room], label), "");
  assert.equal(pace.verdictAnnouncement(before, [examples.hot], label), "Claude quota pace is now Too hot.");
  assert.equal(pace.verdictAnnouncement(before, [{ engine: "codex", verdict: "hot" }], label), "");
});
