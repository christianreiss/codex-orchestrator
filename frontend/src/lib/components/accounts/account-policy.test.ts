import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./account-policy.ts";
const { stuckScopeCount, boundReasonText, ceilingsFrom, nextSessionRule, policyAnswers, policyIssues, policyRest, scopePauseStatus, switchReasonText, switchTargets, usesCeilings, withdrawalText, SPREAD_POINTS, STRATEGY_OPTIONS } = (await import(mod)) as typeof import("./account-policy");

const base = { mode: "auto", strategy: "exhaust", soft_ceiling: 90, hard_ceiling: 99, min_dwell_minutes: 15 } as const;

describe("policy form validation", () => {
  it("accepts the defaults", () => assert.deepEqual(policyIssues(base), {}));
  it("rejects “Use up to” below “Prefer below” (D-19)", () => {
    assert.match(policyIssues({ ...base, soft_ceiling: 95, hard_ceiling: 90 }).hard_ceiling ?? "", /“Use up to” cannot be below “Prefer below”/);
  });
  it("bounds Prefer below, Use up to and the dwell time", () => {
    assert.ok(policyIssues({ ...base, soft_ceiling: 49 }).soft_ceiling);
    assert.ok(policyIssues({ ...base, soft_ceiling: 100 }).soft_ceiling);
    assert.ok(policyIssues({ ...base, hard_ceiling: 101 }).hard_ceiling);
    assert.ok(policyIssues({ ...base, min_dwell_minutes: 241 }).min_dwell_minutes);
    assert.ok(policyIssues({ ...base, min_dwell_minutes: Number.NaN }).min_dwell_minutes);
  });
  it("ignores fields the chosen mode hides", () => {
    assert.deepEqual(policyIssues({ ...base, strategy: "balanced", soft_ceiling: Number.NaN }), {});
    assert.deepEqual(policyIssues({ ...base, mode: "manual", min_dwell_minutes: -1 }), {});
  });
  it("names the band widths from the contract", () => assert.deepEqual(SPREAD_POINTS, { eng: 10, normal: 20, locker: 30 }));
  it("judges the limits for every strategy that fills to them", () => {
    assert.deepEqual(policyIssues({ ...base, strategy: "reset_aware" }), {});
    assert.match(policyIssues({ ...base, strategy: "reset_aware", soft_ceiling: 95, hard_ceiling: 90 }).hard_ceiling ?? "", /“Use up to” cannot be below “Prefer below”/);
    assert.ok(policyIssues({ ...base, strategy: "reset_aware", soft_ceiling: 49 }).soft_ceiling);
    assert.equal(usesCeilings("exhaust"), true);
    assert.equal(usesCeilings("reset_aware"), true);
    assert.equal(usesCeilings("balanced"), false);
  });
  it("bounds the use-up window before a weekly reset to 0..72 whole hours, reset-aware only", () => {
    const resetAware = { ...base, strategy: "reset_aware" as const };
    assert.deepEqual(policyIssues({ ...resetAware, use_up_before_reset_hours: 0 }), {});
    assert.deepEqual(policyIssues({ ...resetAware, use_up_before_reset_hours: 72 }), {});
    assert.match(policyIssues({ ...resetAware, use_up_before_reset_hours: 73 }).use_up_before_reset_hours ?? "", /0 to 72/);
    assert.ok(policyIssues({ ...resetAware, use_up_before_reset_hours: 1.5 }).use_up_before_reset_hours);
    // Hidden under the other strategies: never judged there.
    assert.deepEqual(policyIssues({ ...base, use_up_before_reset_hours: 99 }), {});
  });
  it("bounds the reserve release before a weekly reset to 0..72 whole hours, in both modes", () => {
    assert.deepEqual(policyIssues({ ...base, reserve_release_hours: 0 }), {});
    assert.deepEqual(policyIssues({ ...base, strategy: "balanced", reserve_release_hours: 72 }), {});
    assert.match(policyIssues({ ...base, reserve_release_hours: 73 }).reserve_release_hours ?? "", /0 to 72/);
    assert.ok(policyIssues({ ...base, reserve_release_hours: 2.5 }).reserve_release_hours);
    assert.ok(policyIssues({ ...base, mode: "manual", reserve_release_hours: -1 }).reserve_release_hours);
  });
  it("bounds the reserve floor to 0..20 whole points, in both modes", () => {
    assert.deepEqual(policyIssues({ ...base, reserve_floor_percent: 0 }), {});
    assert.deepEqual(policyIssues({ ...base, mode: "manual", reserve_floor_percent: 20 }), {});
    assert.match(policyIssues({ ...base, reserve_floor_percent: 21 }).reserve_floor_percent ?? "", /0 to 20/);
    assert.ok(policyIssues({ ...base, reserve_floor_percent: 2.5 }).reserve_floor_percent);
    assert.ok(policyIssues({ ...base, mode: "manual", reserve_floor_percent: -1 }).reserve_floor_percent);
    // Absent on a server before it: not judged.
    assert.deepEqual(policyIssues({ ...base }), {});
  });
  it("names the points of a reserve that always stay, when there are some", () => {
    assert.equal(policyAnswers({ ...base, reserve_release_hours: 24, reserve_floor_percent: 3 }).reserve, "Over the last 24 h, all but 3 points");
    assert.equal(policyAnswers({ ...base, reserve_release_hours: 24, reserve_floor_percent: 1 }).reserve, "Over the last 24 h, all but 1 point");
    assert.equal(policyAnswers({ ...base, reserve_release_hours: 24, reserve_floor_percent: 0 }).reserve, "Over the last 24 h");
    // Kept to the reset: the floor changes nothing and is not named.
    assert.equal(policyAnswers({ ...base, mode: "manual", reserve_release_hours: 0, reserve_floor_percent: 3 }).reserve, "Kept until the reset");
  });
  it("says when the reserve is released, in both modes", () => {
    assert.equal(policyAnswers({ ...base, reserve_release_hours: 12 }).reserve, "Over the last 12 h");
    assert.equal(policyAnswers({ ...base, mode: "manual", reserve_release_hours: 12 }).reserve, "Over the last 12 h");
    assert.equal(policyAnswers({ ...base, mode: "manual", reserve_release_hours: 0 }).reserve, "Kept until the reset");
  });
  it("offers the three server strategies, each with a label, a hint and one explanation", () => {
    assert.deepEqual(STRATEGY_OPTIONS.map((option) => option.value), ["balanced", "exhaust", "reset_aware"]);
    for (const option of STRATEGY_OPTIONS) assert.ok(option.label && option.hint && option.explanation.endsWith("."));
  });
});

describe("limit slider", () => {
  it("passes valid thumbs through", () => assert.deepEqual(ceilingsFrom([90, 96]), { soft_ceiling: 90, hard_ceiling: 96 }));
  it("keeps Prefer below at most 99 when both thumbs reach the end", () => {
    assert.deepEqual(ceilingsFrom([100, 100]), { soft_ceiling: 99, hard_ceiling: 100 });
  });
  it("orders crossed thumbs and clamps to 50..100 whole percent", () => {
    assert.deepEqual(ceilingsFrom([97, 80]), { soft_ceiling: 80, hard_ceiling: 97 });
    assert.deepEqual(ceilingsFrom([30, 120]), { soft_ceiling: 50, hard_ceiling: 100 });
    assert.deepEqual(ceilingsFrom([85.4, Number.NaN]), { soft_ceiling: 50, hard_ceiling: 85 });
  });
  it("always yields a pair the form accepts", () => {
    for (const pair of [[50, 50], [99, 99], [100, 100], [60, 100]] as const) {
      assert.deepEqual(policyIssues({ mode: "auto", strategy: "exhaust", min_dwell_minutes: 15, ...ceilingsFrom(pair) }), {});
    }
  });
});

describe("switch targets", () => {
  const acc = (id: number, patch: Record<string, unknown> = {}) => ({ id, engine: "claude", label: `A${id}`, state: "enabled", verification_state: "verified", ...patch });
  it("offers only enabled, verified accounts of the engine other than the current one", () => {
    const options = switchTargets([acc(1), acc(2), acc(3, { state: "paused" }), acc(4, { verification_state: "failed" }), acc(5, { engine: "codex" }), acc(6, { email: "six@x.de" })], "claude", 1);
    assert.deepEqual(options, [{ value: "2", label: "A2" }, { value: "6", label: "A6 (six@x.de)" }]);
  });
});

describe("pausing sessions for a switch", () => {
  it("judges the two durations only while pausing is on, in either mode", () => {
    assert.deepEqual(policyIssues({ ...base, pause: "off", pause_after_seconds: -1, pause_hold_seconds: 9999 }), {});
    assert.deepEqual(policyIssues({ ...base, pause: "on", pause_after_seconds: 120, pause_hold_seconds: 90 }), {});
    assert.ok(policyIssues({ ...base, pause: "on", pause_after_seconds: 3601, pause_hold_seconds: 90 }).pause_after_seconds);
    assert.ok(policyIssues({ ...base, pause: "on", pause_after_seconds: 0, pause_hold_seconds: 29 }).pause_hold_seconds);
    assert.ok(policyIssues({ ...base, pause: "on", pause_after_seconds: 0, pause_hold_seconds: 301 }).pause_hold_seconds);
    // An operator's own switch is paused for as well, so manual mode judges them too.
    assert.ok(policyIssues({ ...base, mode: "manual", pause: "on", pause_after_seconds: Number.NaN, pause_hold_seconds: 90 }).pause_after_seconds);
    // A server before pause rounds sends none of the fields.
    assert.deepEqual(policyIssues(base), {});
  });

  const idle = { pausable: true, blocked_by: [], round: null, last: null, retry_at: null };
  it("says nothing when there is nothing to say", () => {
    assert.equal(scopePauseStatus({ pending: false, sessions: 3, pause: idle }), null);
    assert.equal(scopePauseStatus({ pending: true, sessions: 3, pause: idle }), null);
    assert.equal(scopePauseStatus({ pending: true, sessions: 3, pause: null }), null);
    assert.equal(scopePauseStatus({ pending: true, sessions: 3 }), null);
  });
  it("counts the sessions of a running round", () => {
    const round = { ready_at: null, sessions: [{ state: "paused" }, { state: "requested" }, { state: "paused" }] };
    assert.deepEqual(scopePauseStatus({ pending: true, sessions: 3, pause: { ...idle, round } }), { tone: "active", text: "Pausing sessions: 2 of 3 paused.", retryAt: null });
    const ready = { ready_at: "2026-11-27T10:00:00Z", sessions: [{ state: "paused" }] };
    assert.equal(scopePauseStatus({ pending: true, sessions: 1, pause: { ...idle, round: ready } })?.text, "All 1 session is paused. Switching now.");
  });
  it("names why a pending switch cannot be paused for", () => {
    const status = scopePauseStatus({ pending: true, sessions: 3, pause: { ...idle, pausable: false, blocked_by: [{ session_id: "a", reason: "no_hooks" }] } });
    assert.equal(status?.tone, "blocked");
    assert.match(status?.text ?? "", /^Cannot pause for this switch: 1 session of 3 was started before pausing was available/);
    assert.match(status?.text ?? "", /waits for a gap between turns\.$/);
    const two = scopePauseStatus({ pending: true, sessions: 4, pause: { ...idle, pausable: false, blocked_by: [{ session_id: "a", reason: "detached" }, { session_id: "b", reason: "timed_lease" }] } });
    assert.match(two?.text ?? "", /2 sessions of 4 is not connected right now/);
    // Without a pending switch it is not the operator's problem yet.
    assert.equal(scopePauseStatus({ pending: false, sessions: 3, pause: { ...idle, pausable: false, blocked_by: [{ session_id: "a", reason: "no_hooks" }] } }), null);
  });
  it("reports how the last round ended and when the next may start", () => {
    const last = { outcome: "deadline", paused: 2, asked: 3, detail: null };
    assert.deepEqual(scopePauseStatus({ pending: true, sessions: 3, pause: { ...idle, last, retry_at: "2026-11-27T10:05:00Z" } }), {
      tone: "info",
      text: "The last pause ran out of time with 2 of 3 sessions paused.",
      retryAt: "2026-11-27T10:05:00Z",
    });
    assert.equal(scopePauseStatus({ pending: true, sessions: 3, pause: { ...idle, last: { outcome: "failed", paused: 3, asked: 3, detail: "flush: server says no" } } })?.text, "The last pause failed (flush: server says no).");
    assert.equal(scopePauseStatus({ pending: true, sessions: 3, pause: { ...idle, last: { outcome: "switched", paused: 3, asked: 3, detail: null } } }), null);
  });
});

describe("policyAnswers", () => {
  it("answers every question of the saved policy in words", () => {
    const answers = policyAnswers({ mode: "auto", strategy: "reset_aware", soft_ceiling: 95, hard_ceiling: 100, min_dwell_minutes: 15, use_up_before_reset_hours: 24 });
    assert.deepEqual([answers.mode, answers.strategy, answers.limits, answers.useUp, answers.dwell], ["Automatic", "Expiring first", "Prefer below 95%, use up to 100%", "In the last 24 h", "At least 15 min"]);
    assert.equal(answers.strategyHint, "Use the account closest to its weekly reset first.");
    assert.equal(policyAnswers({ mode: "manual", strategy: "exhaust", soft_ceiling: 90, hard_ceiling: 99, min_dwell_minutes: 15 }).mode, "Manual");
  });
  it("says so when a question is switched off", () => {
    assert.equal(policyAnswers({ ...base, use_up_before_reset_hours: 0 }).useUp, "Off");
    assert.equal(policyAnswers({ ...base }).useUp, "Off");
    assert.equal(policyAnswers({ ...base, min_dwell_minutes: 0 }).dwell, "No minimum");
  });
  it("says for everybody how long pausing waits, once it is on", () => {
    assert.equal(policyAnswers({ ...base, pause: "on", pause_after_seconds: 120, pause_hold_seconds: 90 }).pause, "After 120 s without a natural gap they wait, 90 s at most.");
    assert.equal(policyAnswers({ ...base, pause: "on", pause_after_seconds: 0, pause_hold_seconds: 60 }).pause, "They wait, 60 s at most.");
    assert.equal(policyAnswers({ ...base, pause: "off", pause_after_seconds: 120, pause_hold_seconds: 90 }).pause, "They wait a moment, the account changes, they go on.");
  });
  it("names the band and its width, also one an older server does not measure", () => {
    assert.equal(policyAnswers({ ...base, strategy: "balanced", spread: "eng", spread_points: 10 }).band, "Tight, 10 points");
    assert.equal(policyAnswers({ ...base, strategy: "balanced", spread: "locker" }).band, "Loose, 30 points");
  });
});

describe("policyRest", () => {
  const all = { ...base, strategy: "reset_aware", soft_ceiling: 95, use_up_before_reset_hours: 24, reserve_release_hours: 24, pause: "on", auto_drain: true };
  it("names what is on in the folded rows, in their order", () => {
    assert.equal(policyRest(all), "goes past 95% in the last 24 h, stays 15 min after a switch, frees your reserve over 24 h, pauses sessions for a switch, moves sessions before a reset");
    assert.equal(policyRest({ ...base, reserve_release_hours: 12 }, true), "stays 15 min after a switch, frees your reserve over 12 h, switches live");
  });
  it("leaves out what is off, what this strategy does not have and what Manual keeps idle", () => {
    assert.equal(policyRest({ ...all, strategy: "exhaust", min_dwell_minutes: 0, pause: "off", auto_drain: false }), "frees your reserve over 24 h");
    assert.equal(policyRest({ ...all, mode: "manual" }), "frees your reserve over 24 h, pauses sessions for a switch");
    assert.equal(policyRest({ ...base, mode: "manual" }), undefined);
  });
});

describe("nextSessionRule", () => {
  it("follows the strategy in automatic mode and the least used account in manual mode", () => {
    assert.equal(nextSessionRule({ mode: "auto", strategy: "balanced" }, null), "go to the least used account");
    assert.equal(nextSessionRule({ mode: "auto", strategy: "exhaust" }, null), "fill one account after the other");
    assert.equal(nextSessionRule({ mode: "auto", strategy: "reset_aware" }, null), "go to the account whose week resets first");
    assert.equal(nextSessionRule({ mode: "manual", strategy: "exhaust" }, null), "go to the least used account");
  });
  it("puts an open drain before any strategy and says nothing before the policy is known", () => {
    assert.equal(nextSessionRule({ mode: "auto", strategy: "exhaust" }, "Bay"), "go to Bay while it drains");
    assert.equal(nextSessionRule(undefined, null), null);
    assert.equal(nextSessionRule({}, null), null);
  });
});

describe("scope switch reasons and withdrawals", () => {
  it("labels every reason, unusable included", () => {
    assert.equal(switchReasonText("unusable"), "the server, because its account cannot carry on");
    assert.equal(switchReasonText("policy"), "the strategy");
    assert.equal(switchReasonText("drain"), "a drain");
    assert.equal(switchReasonText("admin"), "an admin");
    assert.equal(switchReasonText("host"), "the host");
    assert.equal(switchReasonText("agent"), "an agent");
    assert.equal(switchReasonText("brand_new"), "brand new");
  });
  it("explains a rollback and a move off a dead account", () => {
    assert.match(boundReasonText("rollback") ?? "", /^Moved back/);
    assert.match(boundReasonText("unusable") ?? "", /could not carry on/);
    assert.equal(boundReasonText(null), null);
  });
  it("names an unproven target's gap", () => {
    const names = (id: number) => (id === 2 ? "Bay" : `#${id}`);
    assert.deepEqual(withdrawalText({ withdrawn: "target_unproven", to_account_id: 2, proof_gap: "check_stale" }, names, (gap) => `gap ${gap}`), {
      text: "Switch to Bay withdrawn: its sign-in is not proven right now (gap check_stale).", notable: true,
    });
    assert.equal(withdrawalText({ withdrawn: "readings", to_account_id: null, proof_gap: null }, names, String).notable, false);
  });
  it("marks a target whose login is checked first", () => {
    const options = switchTargets([{ id: 1, engine: "claude", label: "A", state: "enabled", verification_state: "verified" }, { id: 2, engine: "claude", label: "B", state: "enabled", verification_state: "verified", proven: false }], "claude", 1);
    assert.deepEqual(options, [{ value: "2", label: "B, sign-in checked first" }]);
  });
  it("disables accounts without CVP verification for a scope that runs Mythos", () => {
    const list = [
      { id: 1, engine: "claude", label: "A", state: "enabled", verification_state: "verified", cvp_verified: true },
      { id: 2, engine: "claude", label: "B", state: "enabled", verification_state: "verified", cvp_verified: true },
      { id: 3, engine: "claude", label: "C", state: "enabled", verification_state: "verified", cvp_verified: false },
      { id: 4, engine: "claude", label: "D", state: "enabled", verification_state: "verified" },
    ];
    assert.deepEqual(switchTargets(list, "claude", 1, true), [
      { value: "2", label: "B" },
      { value: "3", label: "C, needs a CVP-verified account for Mythos", disabled: true },
      { value: "4", label: "D, needs a CVP-verified account for Mythos", disabled: true },
    ]);
    // Without Mythos nothing is disabled and no key is added.
    assert.deepEqual(switchTargets(list, "claude", 1), [{ value: "2", label: "B" }, { value: "3", label: "C" }, { value: "4", label: "D" }]);
  });
});

describe("stuckScopeCount", () => {
  const stuck = { attention: { kind: "no_proven_target" } };
  it("counts a stuck scope whose account is not already flagged", () => {
    const scopes = [{ account_id: 1, ...stuck }, { account_id: 2, ...stuck }, { account_id: 3, attention: null }, { account_id: 4 }];
    assert.equal(stuckScopeCount(scopes, () => false), 2);
    assert.equal(stuckScopeCount(scopes, (id) => id === 1), 1);
    assert.equal(stuckScopeCount(undefined, () => false), 0);
    assert.equal(stuckScopeCount({} as never, () => false), 0);
  });
  it("counts a Mythos scope with no CVP-verified target as stuck too", () => {
    assert.equal(stuckScopeCount([{ account_id: 5, attention: { kind: "mythos_target_unavailable" } }, { account_id: 6, attention: { kind: "other" } }], () => false), 1);
  });
});

describe("switchReasonText model", () => {
  it("names a Mythos session as the reason", () => {
    assert.equal(switchReasonText("model"), "a Mythos session that needs a CVP-verified account");
    assert.equal(boundReasonText("model"), "Moved here by a Mythos session that needs a CVP-verified account.");
  });
});
