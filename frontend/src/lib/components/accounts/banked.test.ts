import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import type { BankedResetGrant, BankedResets, ProviderAccount } from "../../api/accounts";

const mod: string = "./account-state.ts";
const { bankedBadge, bankedSummary, earlyResetBadge, poolBankedText, heldText, bankedGroups, bankedVerdict, corridorTrack, bankedEmpty, bankedStaleRead, earlyResetFacts, kindName } = (await import(mod)) as typeof import("./account-state");

const NOW = Date.parse("2026-12-01T12:00:00Z");
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

function grant(patch: Partial<BankedResetGrant>): BankedResetGrant {
  return {
    grant_key: "k".repeat(64), label: "One full limit reset", kind: "weekly", state: "usable", resets_total: 1, resets_left: 1,
    starts_at: at(-48), ends_at: at(200), clears: ["seven_day"], percent_used: {}, paused: false, usable_now: true,
    use_requires_limit: false, unavailable_reason: null, first_seen_at: at(-24), last_seen_at: at(-1), ...patch,
  };
}
function banked(patch: Partial<BankedResets>): BankedResets {
  return {
    checked_at: at(-1), eligible_at: at(-1), source: "host", eligible: true, ineligible_reason: null, cooldown_until: null,
    available: 0, usable: 0, used: 0, next_expiry_at: null, likely_new_grant: null, grants: [], ...patch,
  };
}
function account(id: number, b: BankedResets | null): ProviderAccount {
  return {
    id, engine: "claude", label: `Account ${id}`, state: "enabled", verification_state: "verified", verification_reason: null,
    verification_checked_at: null, generation: 1, sessions: [],
    usage: { fetched_at: null, stale: false, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null },
    banked_resets: b,
  } as ProviderAccount;
}

describe("banked resets", () => {
  it("badges what is held and how soon it lapses, warning within 10 days", () => {
    const far = account(1, banked({ grants: [grant({ kind: "fable" })], next_expiry_at: at(300) }));
    assert.deepEqual([bankedBadge(far, NOW)?.label, bankedBadge(far, NOW)?.tone], ["1 reset · 13 days", "info"]);
    assert.match(bankedBadge(far, NOW)!.detail, /Banked: 1 Fable reset\. The first expires in 13 days\./);
    // The edge is 10 days: the same window that lists the reset under "Needs you" on the Overview.
    assert.equal(bankedBadge(account(1, banked({ grants: [grant({ kind: "fable" })], next_expiry_at: at(240) })), NOW)?.tone, "warning");
    assert.equal(bankedBadge(account(1, banked({ grants: [grant({ kind: "fable" })], next_expiry_at: at(241) })), NOW)?.tone, "info");
    const soon = account(2, banked({ grants: [grant({ ends_at: at(30) }), grant({ grant_key: "m".repeat(64), resets_left: 2, ends_at: at(90) })], next_expiry_at: at(30) }));
    assert.deepEqual([bankedBadge(soon, NOW)?.label, bankedBadge(soon, NOW)?.tone], ["3 resets · 1 day 6 hours", "warning"]);
  });

  it("shows nothing for spent or never-checked accounts, and an outline when a campaign likely reached it", () => {
    assert.equal(bankedBadge(account(3, banked({ grants: [grant({ state: "used_up", resets_left: 0 })], used: 1 })), NOW), null);
    assert.equal(bankedBadge(account(4, null), NOW), null);
    const likely = account(5, banked({ checked_at: null, eligible_at: null, eligible: null, likely_new_grant: { label: "One full limit reset (December 2026)", starts_at: at(-5), seen_on_account_id: 1 } }));
    assert.deepEqual([bankedBadge(likely, NOW)?.label, bankedBadge(likely, NOW)?.tone], ["Reset not checked", "outline"]);
  });

  it("summarises an account in the detail row, unknown never as none", () => {
    assert.match(bankedSummary(account(6, null)), /^Not checked yet/);
    assert.equal(bankedSummary(account(7, banked({ grants: [grant({ kind: "fable" }), grant({ state: "used_up", resets_left: 0 })], used: 3 }))), "Holds 1 Fable reset; 3 used.");
    assert.equal(bankedSummary(account(8, banked({}))), "No reset to use.");
    // Anthropic answering no_grant is a check that found none, not an unreadable account.
    assert.equal(bankedSummary(account(9, banked({ eligible: false, eligible_at: null, ineligible_reason: "no_grant" }))), "No reset offered: Anthropic lists none for this account.");
    assert.match(bankedSummary(account(10, banked({ eligible: false, eligible_at: null, ineligible_reason: "cli_version" }))), /^Not readable yet \(cli_version\)/);
    assert.equal(heldText([grant({ kind: "weekly" }), grant({ kind: "fable", resets_left: 2 })]), "1 weekly reset, 2 Fable resets");
  });

  it("adds up the pool and names the first to lapse across five accounts", () => {
    const accounts = [
      account(1, banked({ grants: [grant({})], next_expiry_at: at(200) })),
      account(2, null),
      account(3, banked({ grants: [grant({ ends_at: at(20), resets_left: 2 })], next_expiry_at: at(20) })),
      account(4, banked({ grants: [grant({ state: "expired" })] })),
      account(5, banked({})),
    ];
    const pool = poolBankedText(accounts, NOW)!;
    assert.equal(pool.text, "3 banked resets on 2 accounts · first expires: Account 3 in 20 hours");
    assert.equal(pool.soon, true);
    assert.equal(poolBankedText([account(9, null)], NOW), null);
  });
});

describe("banked resets in the detail row", () => {
  const keep = { state: "hold" as const, from: null, until: null, gain_hours: null, text: "Keep it: Fable has used 3 % of the weekly limit." };
  const fable = (key: string, patch: Partial<BankedResetGrant> = {}) =>
    grant({ grant_key: key.repeat(64), kind: "fable", label: `Launch ${key}`, ends_at: at(2268), percent_used: { seven_day_overage_included: 3 }, advice: keep, ...patch });

  it("shows grants that read the same as one item, resets added up", () => {
    const weekly = grant({ advice: { state: "window", from: at(35), until: at(128), gain_hours: 35, text: "Use it on DLS between in 35 h and in 5 d 8 h: it saves about 35 h without capacity." } });
    // The three ends differ by seconds, as campaign grants do: still one item.
    const groups = bankedGroups(banked({ grants: [weekly, fable("b"), fable("c", { ends_at: new Date(Date.parse(at(2268)) + 40_000).toISOString() }), fable("d", { resets_total: 3, resets_left: 2 }), grant({ grant_key: "u".repeat(64), state: "used_up", resets_left: 0 })] }));
    assert.deepEqual(groups.map((g) => [g.kind, g.count, g.total, g.grants.length]), [["weekly", 1, 1, 1], ["fable", 4, 5, 3]]);
    assert.deepEqual(groups[1]!.labels, ["Launch b", "Launch c", "Launch d"]);
    assert.equal(groups[1]!.endsAt, at(2268));
    assert.equal(kindName("fable"), "Fable reset");
  });

  it("keeps grants apart that end at another time, are in another state or carry other advice", () => {
    const other = { ...keep, text: "Keep it until Fable has used much of the weekly limit with days to go." };
    const groups = bankedGroups(banked({ grants: [fable("b"), fable("c", { ends_at: at(2400) }), fable("d", { state: "held" }), fable("e", { advice: other }), fable("f", { advice: null })] }));
    assert.equal(groups.length, 5);
    // A grant that has not started joins only one that starts with it.
    const pending = bankedGroups(banked({ grants: [fable("b", { state: "pending", starts_at: at(50) }), fable("c", { state: "pending", starts_at: at(50) }), fable("d", { state: "pending", starts_at: at(90) })] }));
    assert.deepEqual(pending.map((g) => g.count), [2, 1]);
  });

  it("words the server's advice as a verdict, one row per advice state", () => {
    const span = { from: at(35), until: at(128) };
    const advice = (state: NonNullable<BankedResetGrant["advice"]>["state"], patch: Partial<NonNullable<BankedResetGrant["advice"]>> = {}) => ({ state, from: null, until: null, gain_hours: null, text: "Server sentence.", ...patch });
    const verdict = (patch: Partial<BankedResetGrant>) => bankedVerdict(grant(patch));
    // A weekly or full reset: the corridor is real and is drawn.
    assert.deepEqual(verdict({ advice: advice("window", { ...span, gain_hours: 35 }) }), { word: "Use", act: true, corridor: span, best: null, reason: "saves about 35 h without capacity" });
    assert.equal(verdict({ use_requires_limit: true, advice: advice("window", { ...span, gain_hours: 0.5 }) }).reason, "once it hits its limit · saves about 30 min without capacity");
    assert.deepEqual(verdict({ kind: "full", advice: advice("use_now", { ...span, gain_hours: 12 }) }), { word: "Use now", act: true, corridor: span, best: null, reason: "saves about 12 h without capacity" });
    // A 5-hour or Fable reset to use now: `until` is the window's own reset, never a corridor.
    assert.deepEqual(verdict({ kind: "session", advice: advice("use_now", span) }), { word: "Use now", act: true, corridor: null, best: null, reason: "" });
    assert.deepEqual(verdict({ kind: "fable", percent_used: { seven_day_overage_included: 62 }, advice: advice("use_now", span) }), { word: "Use now", act: true, corridor: null, best: null, reason: "Fable used 62% of the weekly limit" });
    assert.deepEqual(verdict({ kind: "fable", percent_used: { seven_day_overage_included: 3 }, advice: advice("hold") }), { word: "Keep", act: false, corridor: null, best: null, reason: "Fable used 3% of the weekly limit" });
    assert.deepEqual(verdict({ advice: advice("hold") }), { word: "Keep", act: false, corridor: null, best: null, reason: "" });
    assert.equal(verdict({ kind: "session", advice: advice("on_demand") }).word, "Keep until needed");
    // Not needed: where it gives back the most is named, never as a corridor to use it in.
    assert.deepEqual(verdict({ advice: advice("expires_unused", { ...span, gain_hours: 0 }) }), { word: "Not needed by the pool", act: false, corridor: null, best: span, reason: "" });
    assert.equal(verdict({ advice: advice("expires_unused", { gain_hours: 0 }) }).best, null);
    assert.equal(verdict({ advice: advice("not_usable") }).word, "Not usable");
    assert.equal(verdict({ state: "pending", advice: advice("not_usable") }).word, "Not started yet");
    // No advice (no pace yet): the grant's own state in words.
    assert.deepEqual([verdict({ advice: null }).word, verdict({ state: "held", advice: null }).word, verdict({ state: "pending" }).word], ["Usable now", "Not usable right now", "Not started yet"]);
  });

  it("places a corridor on the line from now to the end, or draws nothing", () => {
    assert.deepEqual(corridorTrack({ from: at(50), until: at(150) }, at(200), NOW), { left: 25, width: 50 });
    // Clamped to the line: a corridor that has begun starts at now, one past the end stops there.
    assert.deepEqual(corridorTrack({ from: at(-10), until: at(300) }, at(200), NOW), { left: 0, width: 100 });
    assert.equal(corridorTrack(null, at(200), NOW), null);
    assert.equal(corridorTrack({ from: at(50), until: at(150) }, null, NOW), null);
    assert.equal(corridorTrack({ from: at(50), until: at(150) }, at(-1), NOW), null);
    assert.equal(corridorTrack({ from: at(250), until: at(300) }, at(200), NOW), null);
  });

  it("says why an account lists nothing, unknown never as none", () => {
    assert.deepEqual(bankedEmpty(account(1, null)), { text: "Not checked yet", hint: "Read when a session runs on this account." });
    assert.equal(bankedEmpty(account(2, banked({ checked_at: null }))).text, "Not checked yet");
    assert.deepEqual(bankedEmpty(account(3, banked({ eligible: false, eligible_at: null, ineligible_reason: "no_grant" }))), { text: "None offered", hint: "Anthropic lists none for this account." });
    assert.deepEqual(bankedEmpty(account(4, banked({ eligible: false, eligible_at: null, ineligible_reason: "cli_version" }))), { text: "Not readable yet", hint: "Anthropic's answer: cli_version." });
    assert.deepEqual(bankedEmpty(account(5, banked({}))), { text: "None to use", hint: "" });
  });

  it("names a list that the last check could not read as an earlier reading", () => {
    assert.deepEqual(bankedStaleRead(banked({ eligible: false, eligible_at: at(-50), ineligible_reason: "cli_version" })), { listedAt: at(-50), reason: "cli_version" });
    assert.equal(bankedStaleRead(banked({})), null);
    assert.equal(bankedStaleRead(banked({ eligible: false, eligible_at: null, ineligible_reason: "surface" })), null);
    // no_grant is a check that found none, not an unreadable account.
    assert.equal(bankedStaleRead(banked({ eligible: false, eligible_at: at(-50), ineligible_reason: "no_grant" })), null);
    assert.equal(bankedStaleRead(null), null);
  });
});

test("an off-schedule reset as figures for the detail row", () => {
  const record = {
    engine: "claude", account_id: 2, detected_at: "2026-12-01T22:30:00.000Z", observed_at: "2026-12-01T22:30:00.000Z",
    resets: [{ window: "long" as const, before: 62, after: 0, scheduled_reset_at: "2026-12-05T06:30:00.000Z", new_reset_at: null }, { window: "short" as const, before: 97, after: 2, scheduled_reset_at: "2026-12-01T22:00:00.000Z", new_reset_at: null }],
  };
  const now = Date.parse("2026-12-01T23:00:00.000Z");
  assert.deepEqual(earlyResetFacts({ early_reset: record }, now), {
    detectedAt: record.detected_at,
    windows: [{ window: "Weekly", change: "62% → 0%", early: "3 days before schedule" }, { window: "5-hour", change: "97% → 2%", early: "" }],
  });
  assert.equal(earlyResetFacts({ early_reset: record }, now + 25 * 3_600_000), null);
});

test("an off-schedule reset reads as a badge for a day, one line per window", () => {
  const record = {
    engine: "codex", account_id: 2, detected_at: "2026-12-01T22:30:00.000Z", observed_at: "2026-12-01T22:30:00.000Z",
    resets: [{ window: "long" as const, before: 62, after: 0, scheduled_reset_at: "2026-12-05T06:30:00.000Z", new_reset_at: "2026-12-08T22:30:00.000Z" }],
  };
  const now = Date.parse("2026-12-01T23:00:00.000Z");
  assert.deepEqual(earlyResetBadge({ early_reset: record }, now), { detectedAt: record.detected_at, lines: ["Weekly limit back at 0 % (was 62 %), 3 days before its scheduled reset."] });
  assert.equal(earlyResetBadge({ early_reset: record }, now + 25 * 3_600_000), null);
  assert.equal(earlyResetBadge({ early_reset: null }, now), null);
});
