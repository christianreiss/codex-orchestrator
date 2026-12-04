import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import type { BankedResetGrant, BankedResets, ProviderAccount } from "../../api/accounts";

const mod: string = "./account-state.ts";
const { bankedBadge, bankedSummary, earlyResetBadge, poolBankedText, heldText } = (await import(mod)) as typeof import("./account-state");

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
    assert.deepEqual([bankedBadge(far, NOW)?.label, bankedBadge(far, NOW)?.tone], ["1 reset · 12 d 12 h", "info"]);
    assert.match(bankedBadge(far, NOW)!.detail, /Banked: 1 Fable reset\. The first expires in 12 d 12 h\./);
    // The edge is 10 days: the same window that lists the reset under "Needs you" on the Overview.
    assert.equal(bankedBadge(account(1, banked({ grants: [grant({ kind: "fable" })], next_expiry_at: at(240) })), NOW)?.tone, "warning");
    assert.equal(bankedBadge(account(1, banked({ grants: [grant({ kind: "fable" })], next_expiry_at: at(241) })), NOW)?.tone, "info");
    const soon = account(2, banked({ grants: [grant({ ends_at: at(30) }), grant({ grant_key: "m".repeat(64), resets_left: 2, ends_at: at(90) })], next_expiry_at: at(30) }));
    assert.deepEqual([bankedBadge(soon, NOW)?.label, bankedBadge(soon, NOW)?.tone], ["3 resets · 1 d 6 h", "warning"]);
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
    assert.equal(pool.text, "3 banked resets on 2 accounts · first expires: Account 3 in 20 h");
    assert.equal(pool.soon, true);
    assert.equal(poolBankedText([account(9, null)], NOW), null);
  });
});

test("an off-schedule reset reads as a badge for a day, one line per window", () => {
  const record = {
    engine: "codex", account_id: 2, detected_at: "2026-12-01T22:30:00.000Z", observed_at: "2026-12-01T22:30:00.000Z",
    resets: [{ window: "long" as const, before: 62, after: 0, scheduled_reset_at: "2026-12-05T06:30:00.000Z", new_reset_at: "2026-12-08T22:30:00.000Z" }],
  };
  const now = Date.parse("2026-12-01T23:00:00.000Z");
  assert.deepEqual(earlyResetBadge({ early_reset: record }, now), { detectedAt: record.detected_at, lines: ["Weekly limit back at 0 % (was 62 %), 3 d 8 h before its scheduled reset."] });
  assert.equal(earlyResetBadge({ early_reset: record }, now + 25 * 3_600_000), null);
  assert.equal(earlyResetBadge({ early_reset: null }, now), null);
});
