import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import type { EnginePace } from "../../api/accounts-pace";

const modulePath: string = "./pace.ts";
const pace = await import(modulePath) as typeof import("./pace");
// Payloads computed by the server's `buildEnginePace` (worked examples A–C plus an unknown pool).
const examples = JSON.parse(readFileSync(new URL("../../../../e2e/quota-pace-examples.json", import.meta.url), "utf8")) as Record<"room" | "on_course" | "tight" | "hot" | "unknown", EnginePace>;

it("names every verdict in words with a matching badge tone", () => {
  assert.deepEqual(pace.VERDICTS.room, { label: "Room to spare", variant: "info" });
  assert.deepEqual(pace.VERDICTS.on_course, { label: "On course", variant: "secondary" });
  // D-17: Too hot (dry within 24 h or before the next weekly reset) warns; Tight is information.
  assert.deepEqual(pace.VERDICTS.tight, { label: "Tight", variant: "secondary" });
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
  assert.equal(pace.floorText(band), "At least 1.1% per hour (+0.43, about 1 more agent running continuously)");
  assert.equal(pace.ceilingText(band), "Up to 2.7% per hour (+2.0)");
  assert.deepEqual(pace.wasteRows(examples.room).map(({ label, points, at }) => [label, points, at]), [
    ["Cod", 4, "2026-12-01T12:00:00.000Z"],
    ["Bay", 48, "2026-12-03T12:00:00.000Z"],
  ]);
  assert.deepEqual(pace.excludedRows(examples.room).map(({ label, words }) => [label, words]), [["Spare", "no reading"]]);
});

it("On course: a negative distance to the floor reads as reached, never as a negative agent count", () => {
  const band = examples.on_course.band!;
  assert.equal(pace.floorText(band), "1.1% per hour, already reached at the current pace");
  assert.equal(pace.ceilingText(band), "Up to 2.7% per hour (+1.2)");
  assert.deepEqual(pace.wasteRows(examples.on_course), []);
});

it("Too hot: the ceiling says to stay below it; the agents range is left to the server's action", () => {
  assert.equal(pace.ceilingText(examples.hot.band!), "Stay below 2.7% per hour (−0.82)");
});

it("says the server's points as percent, whatever stands around them", () => {
  assert.equal(pace.inPercent("Stay below 2.7 points/h."), "Stay below 2.7% per hour.");
  assert.equal(pace.inPercent("Behind linear pace by 12 points · 48 points expire at reset"), "Behind linear pace by 12% · 48% will go unused");
  assert.equal(pace.inPercent("Ahead of linear pace by 1 points · 1 points expire at reset · 5 h limit in about 3 h"), "Ahead of linear pace by 1% · 1% will go unused · 5 h limit in about 3 h");
  assert.equal(pace.inPercent("Run about 1-2 fewer agents."), "Run about 1-2 fewer agents.");
});

it("Unknown has no band and names its uncounted account", () => {
  assert.equal(examples.unknown.band, null);
  assert.equal(pace.basisText(examples.unknown.demand.basis), "");
  assert.deepEqual(pace.excludedRows(examples.unknown).map(({ words }) => words), ["no reading"]);
});

it("puts the demand basis and low-confidence reasons into words", () => {
  assert.equal(pace.basisText("history_weighted"), "measured over the last 3 days, recent hours weighted most (half as much every 12 h back)");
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
  assert.deepEqual(pace.agedReadings(aged), [{ account_id: 1, label: "Private", used: "≥86%", observed_at: "2026-11-28T10:00:00.000Z" }]);
  assert.deepEqual(pace.agedReadings(examples.room), []);
  assert.equal(pace.usedText({ used_percent: 15.6, freshness: "fresh" }), "16%");
  assert.equal(pace.usedText({ used_percent: 0, freshness: "assumed_reset" }), "0% (assumed)");
});

it("counts and rounds a span as the server does in its own sentences", () => {
  // The cases of the server's `spanText`: minutes up to an hour and a half, hours up to two days, then days.
  const spans: Array<[number, string]> = [[0.2, "1 min"], [40, "40 min"], [89, "89 min"], [90, "2 h"], [545, "9 h"], [47 * 60, "47 h"], [48 * 60, "2 d"], [51 * 60, "2 d 3 h"], [140.8 * 60, "5 d 21 h"], [168 * 60, "7 d"]];
  for (const [minutes, text] of spans) assert.equal(pace.spanText(minutes * 60_000), text, `${minutes} min`);
  assert.equal(pace.inText("2026-12-06T05:48:00Z", "2026-11-30T09:00:00Z"), "in 5 d 21 h");
  assert.equal(pace.inText("2026-11-30T09:00:30Z", "2026-11-30T09:00:00Z"), "now");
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
  assert.equal(pace.accountMark(data, "claude", 3), "Behind linear pace by 12% · 48% will go unused");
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

it("glanceable pace summary", async (t) => {
  await t.test("places floor, ceiling and the current pace on one scale", () => {
    const band = { floor_per_hour: 1, ceiling_per_hour: 2.5, add_to_floor: null, add_to_ceiling: null, agents_to_floor: null, agents_to_ceiling: null };
    const g = pace.paceBandGeometry({ band, demand: { per_hour: 0.5, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null } });
    assert.ok(g);
    assert.equal(Math.round(g.ceiling), 83);
    assert.equal(Math.round(g.floor), 33);
    assert.equal(Math.round(g.now ?? -1), 17);
    const hot = pace.paceBandGeometry({ band, demand: { per_hour: 5, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null } });
    assert.equal(Math.round(hot?.now ?? -1), 83);
    assert.equal(pace.paceBandGeometry({ band: null, demand: { per_hour: 1, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null } }), null);
    const unknownNow = pace.paceBandGeometry({ band, demand: { per_hour: null, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null } });
    assert.equal(unknownNow?.now, null);
    assert.equal(pace.bandRangeText(band), "1.0–2.5% per hour");
    assert.equal(pace.bandLabel({ band, demand: { per_hour: 0.5, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null } }), "Current pace 0.50% per hour. At 1.0–2.5% per hour nothing goes unused and there is always room.");
  });
  await t.test("shows unknown as a dash, never as zero", () => {
    const demand = { per_hour: null, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null };
    assert.equal(pace.wasteTotalText({ demand, waste: { total: 0, by_account: [] } }), "—");
    assert.equal(pace.wasteTotalText({ demand: { ...demand, per_hour: 1 }, waste: { total: 0.4, by_account: [] } }), "Nothing");
    assert.equal(pace.wasteTotalText({ demand: { ...demand, per_hour: 1 }, waste: { total: 51.9, by_account: [] } }), "52%");
    const read = [{ short: {} }] as unknown as EnginePace["accounts"];
    const unread = [{ short: null }, { short: null }] as unknown as EnginePace["accounts"];
    assert.equal(pace.roomNowText({ now: { with_room: 0, counted: 0, next_short_reset_at: null }, accounts: [] }), "—");
    assert.equal(pace.roomNowText({ now: { with_room: 2, counted: 3, next_short_reset_at: null }, accounts: read }), "2 of 3 accounts");
    assert.equal(pace.roomNowText({ now: { with_room: 1, counted: 1, next_short_reset_at: null }, accounts: read }), "1 of 1 account");
    // No 5-hour reading anywhere: the server's count is not a reading.
    assert.equal(pace.roomNowText({ now: { with_room: 2, counted: 2, next_short_reset_at: null }, accounts: unread }), "—");
  });
});
