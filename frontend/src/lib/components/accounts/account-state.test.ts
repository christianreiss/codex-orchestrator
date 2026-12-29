import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import type { ProviderAccount } from "../../api/accounts";

const mod: string = "./account-state.ts";
const {
  accountStatus, isNearQuota, needsAttention, sortAccounts, matchesSearch, sessionHosts, enginePools, nearQuotaCounted, poolCoveredIds, scoreText, displayName, drainUnavailable, drainEndedNote, drainMovesRunning, switchesLive,
  loginHealthOf, drainBadge, configuredReserve, reservePercent, usageCells, signInName, poolDetailText,
  runningDrainElsewhere, isStranded, loginOkUnproven, loginUnchecked, proofLine, proofGapText, unprovenMoveMessage, verifyOutcome,
  rowStatus, usageState, sessionsText, readingAge, serverReadNote, loginInUse, renewalState, renewalPlanned, renewsText,
  poolResets, untilPrecise, drainFacts, windowFull, poolAtLimit, notSwitchTargetsText,
  atLimitWarns, atLimitText, backTime, inUseText, staleReadingText, drainRefusedMessage, silentUsageHosts, usageSilenceText, usageSilenceWarns,
} = (await import(mod)) as typeof import("./account-state");

/** A local clock time as the console words it ("21:00"). */
const hhmm = (iso: string) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(Date.parse(iso));

function account(patch: Partial<ProviderAccount> & { id: number }): ProviderAccount {
  return {
    engine: "claude", label: `Account ${patch.id}`, state: "enabled", verification_state: "verified", verification_reason: null,
    verification_checked_at: null, generation: 1, refresh_state: "idle", sessions: [],
    usage: { fetched_at: null, stale: false, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null },
    ...patch,
  };
}

describe("account status", () => {
  const now = Date.parse("2026-11-29T08:00:00Z");
  it("states problems in plain words, login first", () => {
    const login = account({ id: 1, refresh_state: "login_required", state: "paused" });
    assert.equal(accountStatus(login, true).label, "Sign-in needed");
    assert.equal(accountStatus(login, true).signIn, true);
    assert.match(accountStatus(login, true).detail, /Sign in again as Account 1/);
    const failed = accountStatus(account({ id: 2, verification_state: "failed", verification_reason: "bad token" }), true);
    assert.deepEqual([failed.label, failed.tone, failed.signIn], ["Sign-in failed", "danger", true]);
    assert.match(failed.detail, /^Bad token\. Sign in again as Account 2/);
    assert.equal(accountStatus(account({ id: 3, state: "paused" }), true).label, "Paused");
    assert.equal(accountStatus(account({ id: 3, state: "paused" }), true).tone, "neutral");
    assert.equal(accountStatus(account({ id: 4 }), false).label, "Engine off");
    assert.equal(accountStatus(account({ id: 5, state: "removing" }), true).label, "Removing");
    // The normal state is plain words: no success colour (contract sign_in.ok, C1).
    assert.deepEqual([accountStatus(account({ id: 6 }), true).label, accountStatus(account({ id: 6 }), true).tone], ["Sign-in OK", "neutral"]);
    assert.equal(accountStatus(account({ id: 7, verification_state: "pending" }), true).label, "Not verified yet");
  });
  it("reads a host-reported login rejection as Sign-in needed, naming the host and the account to use", () => {
    const rejected = account({
      id: 1, label: "Private", provider_email: "chris@example.test", verification_state: "failed", refresh_state: "login_required", refresh_error: "refresh_rejected",
      login_health: "rejected", login_rejected_host: "mail.example", login_rejected_at: "2026-11-29T07:55:00Z", access_expires_at: "2026-11-26T09:00:00Z",
    });
    const status = accountStatus(rejected, true, false, now);
    assert.deepEqual([status.tone, status.label, status.signIn], ["danger", "Sign-in needed", true]);
    assert.equal(status.detail, "Claude Code on mail.example could not refresh this sign-in: the provider rejected it. Sign in again as chris@example.test; nothing is moved onto it until then.");
    assert.deepEqual(status.times, [{ label: "Rejected", at: "2026-11-29T07:55:00Z" }, { label: "Access token expired", at: "2026-11-26T09:00:00Z" }]);
    assert.equal(needsAttention(rejected), true);
    assert.equal(signInName(rejected), "chris@example.test");
    assert.equal(signInName(account({ id: 2, label: "Bay" })), "Bay");
  });
  it("incident 2026-11-29: a verified login whose access token expired days ago is never OK", () => {
    const idle = account({ id: 1, label: "Private", access_expires_at: "2026-11-26T09:00:00Z", verification_checked_at: "2026-11-26T05:00:00Z", login_health: "unchecked" });
    const status = accountStatus(idle, true, false, now);
    // Nothing checked it and failed: neutral (2026-12-15); a failed renewal makes it the warning.
    assert.deepEqual([status.tone, status.label, status.signIn], ["neutral", "Sign-in not checked", false]);
    const failed = { ...idle, renewal: { state: "failed" as const, due_at: "2026-11-26T09:10:00Z", failure: { code: "unverifiable", at: "2026-11-26T09:11:00Z", reason: null, attempts: 1 } } };
    assert.equal(accountStatus(failed, true, false, now).tone, "warning");
    assert.match(status.detail, /not used as a switch target/);
    assert.deepEqual(status.times.map((t) => t.label), ["Last checked", "Access token expired"]);
    assert.equal(needsAttention(idle), false);
    // An older server without login_health: the console derives the same verdict.
    const legacy = { ...idle, login_health: undefined };
    assert.equal(loginHealthOf(legacy, now), "unchecked");
    assert.equal(accountStatus(legacy, true, false, now).label, "Sign-in not checked");
    assert.equal(loginHealthOf(account({ id: 2, access_expires_at: "2026-11-29T20:00:00Z" }), now), "ok");
    assert.equal(loginHealthOf(account({ id: 3, access_expires_at: null }), now), "ok");
    // The server's verdict wins over the derivation.
    assert.equal(accountStatus(account({ id: 4, login_health: "unchecked", access_expires_at: "2026-11-29T20:00:00Z" }), true, false, now).label, "Sign-in not checked");
  });
  it("puts near quota and refresh state into the explanation, not into a second badge", () => {
    const high = account({ id: 3, usage: { ...account({ id: 3 }).usage, short_used_percent: 95 } });
    assert.equal(isNearQuota(high), true);
    assert.equal(accountStatus(high, true).label, "Sign-in OK");
    assert.match(accountStatus(high, true).detail, /Near quota\.$/);
    assert.match(accountStatus(high, true, true).detail, /other accounts of this engine have headroom/);
    assert.match(accountStatus(account({ id: 4, engine: "grok", refresh_state: "refreshing" }), true).detail, /Credential refresh: refreshing/);
    assert.equal(isNearQuota(account({ id: 1 })), false);
  });
  it("needs attention only for broken logins or verification", () => {
    assert.equal(needsAttention(account({ id: 1, verification_state: "failed" })), true);
    assert.equal(needsAttention(account({ id: 2, state: "paused" })), false);
    assert.equal(needsAttention(account({ id: 3, login_health: "rejected" })), true);
    // Being removed: renewing its login is no task, so no count, tab dot or Needs-you row takes it (OVERVIEW-12).
    const removing = account({ id: 4, state: "removing", login_health: "rejected", verification_state: "failed" });
    assert.equal(needsAttention(removing), false);
    assert.deepEqual(enginePools([removing, account({ id: 5 })])[0]!.attention, []);
  });
});

describe("account row cells", () => {
  it("calls a window full at 100 % and over, never below or without a reading", () => {
    assert.deepEqual([99.9, 100, 104, null, undefined].map(windowFull), [false, true, true, false, false]);
  });

  it("maps windows to the two fixed columns and never shows a missing reading as zero", () => {
    const claude = usageCells(account({ id: 1, usage: { fetched_at: null, stale: true, short_used_percent: null, short_resets_at: null, weekly_used_percent: 86, weekly_resets_at: "2026-11-29T15:00:00Z" } }));
    assert.deepEqual(claude.short, { label: null, used: null, reset: null });
    assert.deepEqual(claude.long, { label: null, used: 86, reset: "2026-11-29T15:00:00Z" });
    const grok = usageCells(account({ id: 2, engine: "grok", usage: { fetched_at: null, stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, checked_at: "x", current_window: { used_percent: 40, period: "monthly", starts_at: null, resets_at: null, shared: null } } }));
    assert.deepEqual([grok.short, grok.long?.label, grok.long?.used], [null, "Monthly", 40]);
    assert.equal(usageCells(account({ id: 3, engine: "grok", usage: { fetched_at: null, stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, checked_at: "x", current_window: null } })).note, "Usage unavailable");
    assert.equal(usageCells(account({ id: 4, engine: "codex", usage: { ...account({ id: 4 }).usage, supported: false } })).note, "Quota not reported by this provider");
  });
});

describe("account pools", () => {
  const high = (id: number, patch: Partial<ProviderAccount> = {}) =>
    account({ id, usage: { ...account({ id }).usage, weekly_used_percent: 87 }, pool: { score: 87, usable: true, emulation_blocked: false }, ...patch });
  const fresh = (id: number, patch: Partial<ProviderAccount> = {}) =>
    account({ id, usage: { ...account({ id }).usage, short_used_percent: null, weekly_used_percent: null }, pool: { score: null, usable: true, emulation_blocked: false }, ...patch });

  it("is not near quota while another usable account has headroom", () => {
    // Production shape: #1 at 87% weekly, #8 just enrolled without a reading.
    const accounts = [high(1), fresh(8)];
    const [pool] = enginePools(accounts);
    assert.equal(pool.pooled, true);
    assert.equal(pool.nearQuota, false);
    // Least used is a measured claim: the unread account is headroom, but not "least used".
    assert.equal(pool.best?.id, 1);
    assert.deepEqual(pool.unread.map((a) => a.id), [8]);
    assert.deepEqual(pool.high.map((a) => a.id), [1]);
    assert.deepEqual(nearQuotaCounted(accounts), []);
    assert.deepEqual([...poolCoveredIds(accounts)], [1]);
    assert.equal(scoreText(pool.unread[0]!), "no reading yet");
    assert.match(accountStatus(high(1), true, true).detail, /other accounts of this engine have headroom/);
  });

  it("is near quota when every usable account is high", () => {
    const accounts = [high(1), high(2, { pool: { score: 91, usable: true, emulation_blocked: false } })];
    assert.equal(enginePools(accounts)[0].nearQuota, true);
    assert.deepEqual(nearQuotaCounted(accounts).map((a) => a.id), [1, 2]);
    assert.equal(poolCoveredIds(accounts).size, 0);
  });

  it("never counts paused or unverified accounts as headroom", () => {
    const accounts = [high(1), fresh(2, { state: "paused", pool: { score: null, usable: false, emulation_blocked: false } }), fresh(3, { verification_state: "pending", pool: { score: null, usable: false, emulation_blocked: false } })];
    const [pool] = enginePools(accounts);
    assert.equal(pool.pooled, false);
    assert.deepEqual(nearQuotaCounted(accounts).map((a) => a.id), [1]);
  });

  it("uses the server score: a passed reset is headroom, an emulated block is not", () => {
    const passed = high(2, { pool: { score: 30, usable: true, emulation_blocked: false } });
    assert.equal(enginePools([high(1), passed])[0].nearQuota, false);
    const blocked = account({ id: 3, pool: { score: 100, usable: true, emulation_blocked: true } });
    const pools = enginePools([high(1), blocked]);
    assert.equal(pools[0].nearQuota, true);
    assert.deepEqual(pools[0].high.map((a) => a.id), [1, 3]);
  });

  it("keeps the per-account rule for single-account engines and judges engines apart", () => {
    const accounts = [high(1), high(2, { engine: "codex" }), fresh(3, { engine: "codex" })];
    assert.deepEqual(enginePools(accounts).map((p) => p.engine), ["codex", "claude"]);
    assert.deepEqual(nearQuotaCounted(accounts).map((a) => a.id), [1]);
    // Without server pool data the highest window decides, as before.
    assert.deepEqual(nearQuotaCounted([account({ id: 4, usage: { ...account({ id: 4 }).usage, short_used_percent: 95 } })]).map((a) => a.id), [4]);
  });
});

describe("account groups", () => {
  const usage = (id: number, short: number | null, weekly: number | null) => ({ ...account({ id }).usage, short_used_percent: short, weekly_used_percent: weekly });
  const row = (id: number, short: number | null, weekly: number | null, patch: Partial<ProviderAccount> = {}) => {
    const score = short === null && weekly === null ? null : Math.max(short ?? 0, weekly ?? 0);
    return account({ id, usage: usage(id, short, weekly), pool: { score, short, weekly, usable: true, emulation_blocked: false }, ...patch });
  };

  it("leads the header with the pool state, the weekly average and the least-used account", () => {
    // Production shape: one busy account, one without a reading. One busy account is not the pool.
    const [pool] = enginePools([row(1, 10, 87), row(8, null, null)]);
    assert.equal(pool.avgShort, 10);
    assert.equal(pool.avgWeekly, 87);
    const [both] = enginePools([row(1, 10, 87), row(2, 30, 20)]);
    assert.equal(poolDetailText(both), "5-hour average 20% over 2 of 2 usable accounts. Weekly average 54% over 2 of 2 usable accounts.");
  });

  it("averages the windows as the server scores them, never a passed window", () => {
    const passed = account({ id: 2, usage: usage(2, 20, 95), pool: { score: 20, short: 20, weekly: null, usable: true, emulation_blocked: false } });
    const [pool] = enginePools([row(1, 40, 60), passed]);
    assert.equal(pool.avgWeekly, 60);
    assert.equal(pool.avgShort, 30);
  });

  it("incident 2026-11-29: an account whose reset passed is unknown, never the least used", () => {
    // Console: "Least used Private (no reading yet)" while Private's weekly 99 % had reset and Cod read 58 %.
    const now = Date.parse("2026-11-29T12:00:00Z");
    const passed = "2026-11-29T09:00:00Z";
    const ahead = "2026-12-02T09:00:00Z";
    const privateAccount = account({ id: 1, label: "Private", login_health: "ok", usage: { ...usage(1, null, 99), weekly_resets_at: passed }, pool: { score: null, short: null, weekly: null, usable: true, emulation_blocked: false } });
    const ics = account({ id: 2, label: "Cod", login_health: "ok", usage: { ...usage(2, 58, 40), short_resets_at: passed, weekly_resets_at: ahead }, pool: { score: 40, short: null, weekly: 40, usable: true, emulation_blocked: false } });
    const [pool] = enginePools([privateAccount, ics]);
    assert.equal(pool.best?.label, "Cod");
    assert.deepEqual(pool.unread.map((a) => a.label), ["Private"]);
    assert.match(poolDetailText(pool), /No current reading for Private: unknown until one arrives/);
    const dls = account({ id: 3, label: "Bay", login_health: "ok", usage: usage(3, 10, 20), pool: { score: 20, short: 10, weekly: 20, usable: true, emulation_blocked: false } });
    const fresh = account({ id: 4, label: "New", login_health: "ok", usage: usage(4, null, null), pool: { score: null, usable: true, emulation_blocked: false } });
    const [three] = enginePools([privateAccount, ics, dls, fresh]);
  });

  it("incident 2026-11-29: an unchecked login turns the header from OK to a warning and is never least used", () => {
    const now = Date.now();
    const expired = new Date(now - 3 * 86_400_000).toISOString();
    const accounts = [
      row(1, null, 86, { label: "Private", access_expires_at: expired, login_health: "unchecked" }),
      row(2, null, 15, { label: "Bay", login_health: "ok" }),
      row(3, 3, 79, { label: "Cod", login_health: "ok" }),
    ];
    const [pool] = enginePools(accounts);
    assert.equal(pool.best?.label, "Bay");
    assert.match(poolDetailText(pool), /Least used leaves out Private: sign-in not OK\./);
    const [broken] = enginePools([...accounts, row(4, 10, 10, { label: "Old", login_health: "rejected" })]);
  });

  it("never shows a default label that reads like the provider", () => {
    assert.equal(displayName({ id: 1, label: "Claude", email: null }), "Claude account #1");
    assert.equal(displayName({ id: 3, label: "Claude account" }), "Claude account #3");
    assert.equal(displayName({ id: 4, label: "Kimi Code 2" }), "Kimi Code account #4");
    assert.equal(displayName({ id: 1, label: "Claude", email: "ops@example.test" }), "ops@example.test");
    assert.equal(displayName({ id: 8, label: "ops@example.test", email: "ops@example.test" }), "ops@example.test");
    assert.equal(displayName({ id: 9, label: "ChatGPT Team" }), "ChatGPT Team");
  });
});

describe("account list helpers", () => {
  it("sorts by engine, then by the next long reset (soonest first), then by name", () => {
    const now = Date.parse("2026-12-01T07:30:00Z");
    const week = (id: number, label: string, at: string | null, patch: Partial<ProviderAccount> = {}) =>
      account({ id, label, usage: { fetched_at: null, stale: false, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 20, weekly_resets_at: at }, ...patch });
    const sorted = sortAccounts([
      week(1, "A", "2026-12-06T00:00:00Z"),
      week(2, "B", "2026-12-03T00:00:00Z", { verification_state: "failed" }), // a problem keeps its reset place
      week(3, "C", null), // no known reset: last
      week(4, "D", "2026-12-02T00:00:00Z", { state: "paused" }), // paused: no reset counted
      week(5, "E", "2026-11-30T00:00:00Z"), // reset passed: unknown until a new reading
      week(6, "F", "2026-12-04T00:00:00Z", { quota_policy: { unlimited: true } as ProviderAccount["quota_policy"] }),
      week(7, "G", "2026-12-02T12:00:00Z"),
      account({ id: 8, label: "Grok", engine: "grok" }),
      account({ id: 9, label: "Codex", engine: "codex" }),
    ], now);
    assert.deepEqual(sorted.map((a) => a.id), [9, 7, 2, 1, 3, 4, 5, 6, 8]);
  });
  it("searches label, id, engine and skips the runner host", () => {
    assert.equal(matchesSearch(account({ id: 7, label: "Team Alpha" }), "alpha"), true);
    assert.equal(matchesSearch(account({ id: 7 }), "#7"), true);
    assert.equal(matchesSearch(account({ id: 7 }), "grok"), false);
    assert.deepEqual(sessionHosts(account({ id: 1, sessions: [{ id: "a", host_id: 0, expires_at: "" }, { id: "b", host_id: 4, expires_at: "" }, { id: "c", host_id: 4, expires_at: "" }] })), [4]);
  });
});

describe("account drains and usage-limit refusals", () => {
  const drain = (patch: Partial<NonNullable<ProviderAccount["drain"]>> = {}): NonNullable<ProviderAccount["drain"]> => ({
    account_id: 1, target_percent: 95, pull: false, started_at: "2026-11-28T08:00:00Z", started_by: null, long_resets_at: "2026-11-30T00:00:00Z",
    until: "2026-11-30T00:00:00Z", state: "active", ended_at: null, ended_reason: null, phase: "open", weekly_percent: 71, waiting_until: null, ...patch,
  });
  const high = { fetched_at: null, stale: false, short_used_percent: 30, short_resets_at: null, weekly_used_percent: 88, weekly_resets_at: null };

  it("never reads a draining account as near quota, alone or in a pool", () => {
    const draining = account({ id: 1, usage: high, drain: drain(), drain_max_percent: 95 });
    assert.equal(isNearQuota(draining), false);
    assert.equal(accountStatus(draining, true).label, "Sign-in OK");
    assert.deepEqual(drainBadge(draining), { label: "Draining", detail: "Draining to 95% weekly · now 71%.", times: [{ label: "Ends", at: "2026-11-30T00:00:00Z" }] });
    const pool = enginePools([draining, account({ id: 2, usage: high })])[0]!;
    assert.deepEqual(pool.high.map((a) => a.id), [2]);
    assert.deepEqual(nearQuotaCounted([draining]).map((a) => a.id), []);
  });

  it("names an overdrive drain and keeps the reserve editor on the configured reserve", () => {
    const over = account({ id: 1, usage: high, reserve_percent: 10, pool: { ...(account({ id: 1 }).pool ?? {}), reserve_percent: 0 } as never, drain: drain({ overdrive: true }), drain_max_percent: 90 });
    const badge = drainBadge(over)!;
    assert.equal(badge.label, "Draining (overdrive)");
    assert.match(badge.detail, /the 10% reserve does not count until the drain ends/);
    assert.equal(configuredReserve(over), 10);
    assert.equal(reservePercent(over), 0);
    assert.equal(drainBadge(account({ id: 1, drain: drain({ overdrive: true, state: "returning", phase: "returning", ended_reason: "target_reached" }) }))!.label, "Drain done");
  });

  it("says when a drain waits, hands back and ended", () => {
    const waiting = drainBadge(account({ id: 1, drain: drain({ phase: "waiting", waiting_until: "2026-11-28T15:00:00Z" }) }))!;
    assert.match(waiting.detail, /waiting for the 5-hour window/);
    assert.deepEqual(waiting.times, [{ label: "Back", at: "2026-11-28T15:00:00Z" }]);
    const done = drainBadge(account({ id: 1, drain: drain({ state: "returning", phase: "returning", ended_reason: "target_reached", ended_at: "2026-11-28T12:00:00Z" }) }))!;
    assert.equal(done.label, "Drain done");
    assert.match(done.detail, /target reached/);
    const ended = account({ id: 1, drain: drain({ state: "ended", phase: "ended", ended_reason: "stopped", ended_at: "2026-11-28T12:00:00Z" }) });
    assert.deepEqual(drainEndedNote(ended), { text: "Drain ended: stopped", at: "2026-11-28T12:00:00Z" });
    assert.equal(drainBadge(ended), null);
    assert.equal(accountStatus(ended, true).label, "Sign-in OK");
  });

  it("says when Mythos scopes cannot be handed back", () => {
    const held = drainBadge(account({ id: 1, drain: drain({ state: "returning", phase: "returning", ended_reason: "target_reached", blocked_reason: "mythos_target_unavailable", blocked_scopes: 2 }) }))!;
    assert.equal(held.label, "Drain done");
    assert.match(held.detail, /2 scopes running Mythos stay here: no other CVP-verified account can take them\.$/);
    const plain = drainBadge(account({ id: 1, drain: drain({ state: "returning", phase: "returning", ended_reason: "target_reached", blocked_reason: null }) }))!;
    assert.doesNotMatch(plain.detail, /Mythos/);
  });

  it("gives a drain as short facts for the detail row, with one note where no figure says it", () => {
    const facts = (patch: Partial<NonNullable<ProviderAccount["drain"]>>) => drainFacts(account({ id: 1, drain: drain(patch) }));
    assert.deepEqual(facts({}), { facts: [{ key: "weekly", label: "Weekly", value: "71% → 95%" }, { key: "ends", label: "Ends", at: "2026-11-30T00:00:00Z" }], note: null });
    assert.equal(facts({ weekly_percent: null })!.facts[0]!.value, "no reading → 95%");
    assert.equal(facts({ pull_room: false })!.note, "No room left to move running sessions here.");
    // An auto-drain ends at the weekly reset: the same instant under its own word.
    assert.equal(facts({ started_by: "auto" })!.facts[1]!.label, "Resets");
    assert.deepEqual(facts({ phase: "waiting", waiting_reason: "ceiling", waiting_until: "2026-11-28T15:00:00Z" }), {
      facts: [{ key: "target", label: "Target", value: "95% weekly" }, { key: "waiting", label: "", value: "Waiting: at the pool's hand-over ceiling" }, { key: "back", label: "Back", at: "2026-11-28T15:00:00Z" }],
      note: null,
    });
    assert.deepEqual(facts({ phase: "waiting" })!.facts.map((f) => f.value ?? f.label), ["95% weekly", "Waiting for the 5-hour window"]);
    assert.deepEqual(facts({ phase: "queued" }), { facts: [{ key: "target", label: "Target", value: "95% weekly" }], note: "Another drain of this engine goes first." });
    assert.deepEqual(facts({ state: "returning", phase: "returning", ended_reason: "target_reached", ended_at: "2026-11-28T12:00:00Z" }), {
      facts: [{ key: "reason", label: "", value: "Target reached" }, { key: "done", label: "Done", at: "2026-11-28T12:00:00Z" }],
      note: "Sessions go back to the pool.",
    });
    // An ended drain is the Drain line (`drainEndedNote`), not a state of Now.
    assert.equal(facts({ state: "ended", phase: "ended", ended_reason: "stopped", ended_at: "2026-11-28T12:00:00Z" }), null);
    assert.equal(drainFacts(account({ id: 2 })), null);
  });

  it("reads an auto-drain as Draining (auto) with the time to the weekly reset", () => {
    const now = Date.parse("2026-11-29T13:00:00Z");
    const auto = drainBadge(account({ id: 1, drain: drain({ started_by: "auto", target_percent: 100 }) }), now)!;
    assert.deepEqual(auto, { label: "Draining (auto)", detail: "Auto-drain: resets in 11 hours · to 100% weekly · now 71%.", times: [{ label: "Resets", at: "2026-11-30T00:00:00Z" }] });
    const waiting = drainBadge(account({ id: 1, drain: drain({ started_by: "auto", phase: "waiting", waiting_until: "2026-11-29T15:00:00Z" }) }), now)!;
    assert.match(waiting.detail, /^Auto-drain: resets in 11 hours · to 95% weekly · waiting for the 5-hour window/);
    // An operator's drain keeps its own wording; a finished auto-drain reads as done.
    assert.equal(drainBadge(account({ id: 1, drain: drain({ started_by: "operator" }) }), now)!.label, "Draining");
    assert.equal(drainBadge(account({ id: 1, drain: drain({ started_by: "auto", state: "returning", phase: "returning", ended_reason: "target_reached" }) }), now)!.label, "Drain done");
  });

  it("names why a drain waits, a queued drain, a full pull and a superseded drain", () => {
    // The drain badge's tooltip carries the reason; the status badge keeps the login state.
    const detail = (patch: Partial<NonNullable<ProviderAccount["drain"]>>) => drainBadge(account({ id: 1, drain: drain(patch) }))?.detail ?? "";
    assert.match(detail({ phase: "waiting", waiting_reason: "no_reading" }), /waiting for a current weekly reading/);
    assert.match(detail({ phase: "waiting", waiting_reason: "provider_limit", waiting_until: "2026-11-28T15:00:00Z" }), /provider refused a turn/);
    assert.match(detail({ phase: "waiting", waiting_reason: "ceiling" }), /hand-over ceiling/);
    assert.match(detail({ phase: "waiting", waiting_reason: "short_window", waiting_until: "2026-11-28T15:00:00Z" }), /5-hour window/);
    assert.doesNotMatch(detail({ phase: "waiting", waiting_reason: "no_reading" }), /5-hour/);
    const queued = drainBadge(account({ id: 1, drain: drain({ phase: "queued", queued_behind: 2 }) }));
    assert.equal(queued?.label, "Drain queued");
    assert.match(queued?.detail ?? "", /another drain of this engine goes first/);
    assert.match(detail({ pull: true, pull_room: false }), /No room left to move running sessions/);
    const superseded = account({ id: 1, drain: drain({ state: "ended", phase: "ended", ended_reason: "superseded", ended_at: "2026-11-28T12:00:00Z" }) });
    assert.equal(drainEndedNote(superseded)?.text, "Drain ended: replaced by a drain of another account");
  });

  it("finds the running drain a new one ends", () => {
    const running = account({ id: 2, drain: drain({ account_id: 2 }) });
    const otherEngine = account({ id: 3, engine: "codex", drain: drain({ account_id: 3 }) });
    assert.equal(runningDrainElsewhere(account({ id: 1 }), [running, otherEngine])?.id, 2);
    assert.equal(runningDrainElsewhere(running, [running, otherEngine]), null);
    assert.equal(runningDrainElsewhere(account({ id: 1 }), [account({ id: 2, drain: drain({ state: "ended", phase: "ended" }) })]), null);
  });

  it("names why an account cannot be drained", () => {
    assert.equal(drainUnavailable(account({ id: 1, drain_max_percent: 95 })), null);
    const grok = (period: "weekly" | "monthly" | null, max: number | null) => account({ id: 1, engine: "grok", drain_max_percent: max,
      usage: { supported: true, fetched_at: null, stale: false, current_window: { used_percent: 40, period, starts_at: null, resets_at: null, shared: null } } as never });
    assert.equal(drainUnavailable(grok("weekly", 95)), null);
    assert.match(drainUnavailable(grok("monthly", null)) ?? "", /a monthly one/);
    assert.match(drainUnavailable(grok(null, null)) ?? "", /none is known/);
    assert.match(drainUnavailable(account({ id: 1, state: "paused", drain_max_percent: 95 })) ?? "", /enabled, verified/);
    assert.match(drainUnavailable(account({ id: 1 })) ?? "", /does not offer/);
  });

  it("shows a provider refusal with the time the account is back", () => {
    const now = Date.parse("2026-11-28T10:00:00Z");
    const refused = account({ id: 1, quota_exhausted: { at: "2026-11-28T09:00:00Z", until: "2026-11-28T14:00:00Z", window: "short", source: "provider_reset" } });
    const status = accountStatus(refused, true, false, now);
    // It heals by itself at the reset: neutral words (C1, 2026-12-15).
    assert.deepEqual([status.label, status.times, status.tone], ["Usage limit reached", [{ label: "Back", at: "2026-11-28T14:00:00Z" }], "neutral"]);
    assert.equal(accountStatus(refused, true, false, Date.parse("2026-11-28T15:00:00Z")).label, "Sign-in OK");
  });
});

describe("a refused window", () => {
  const now = Date.parse("2026-11-29T08:00:00Z");
  const usage = { fetched_at: "2026-11-27T08:00:00Z", stale: true, short_used_percent: 40, short_resets_at: "2026-11-27T13:00:00Z", weekly_used_percent: 90, weekly_resets_at: "2026-12-04T11:00:00Z" };
  const refused = (window: "short" | "long" | null) =>
    account({ id: 1, usage, quota_exhausted: { at: "2026-11-27T09:00:00Z", until: "2026-12-04T11:00:00Z", window, source: "provider_reset" } });
  it("reads full while the refusal holds, not the older reading (2026-12-16)", () => {
    const cells = usageCells(refused("long"), now);
    assert.deepEqual([cells.long?.used, cells.long?.reset, cells.short?.used], [100, "2026-12-04T11:00:00Z", 40]);
    // A passed reset of the old reading gives way to the refusal's.
    assert.deepEqual([usageCells(refused("short"), now).short?.used, usageCells(refused("short"), now).short?.reset], [100, "2026-12-04T11:00:00Z"]);
  });
  it("keeps the readings without a known window, and once the refusal ended", () => {
    assert.equal(usageCells(refused(null), now).long?.used, 90);
    assert.equal(usageCells(refused("long"), Date.parse("2026-12-05T00:00:00Z")).long?.used, 90);
  });
});

describe("drain moving running sessions", () => {
  it("moves running sessions where the engine switches live", () => {
    assert.equal(drainMovesRunning("claude", undefined), true);
    for (const engine of ["codex", "grok", "kimi"] as const) {
      assert.equal(drainMovesRunning(engine, true), true);
      assert.equal(drainMovesRunning(engine, false), false);
      // Not loaded yet, or an older server: not claimed.
      assert.equal(drainMovesRunning(engine, undefined), false);
      assert.equal(drainMovesRunning(engine, null), false);
    }
  });
  it("shows where sessions run for the same engines: Claude always, the others while live switching is on (D-18)", () => {
    assert.equal(switchesLive("claude", false), true);
    for (const engine of ["codex", "grok", "kimi"] as const) {
      assert.equal(switchesLive(engine, true), true);
      assert.equal(switchesLive(engine, false), false);
      assert.equal(switchesLive(engine, undefined), false);
    }
  });
});

describe("login proof", () => {
  it("never shows green for an enabled login the server does not count as proven", () => {
    const stale = account({ id: 1, login_health: "ok", proven: false, proof_gap: "check_stale" });
    assert.equal(loginOkUnproven(stale), true);
    // D-10: a stale check heals by itself (the policy re-proves it), so it is neutral and not counted.
    assert.equal(loginUnchecked(stale), false);
    const status = accountStatus(stale, true);
    assert.deepEqual([status.label, status.tone], ["Sign-in not recently checked", "neutral"]);
    // Its access token expired while it rests: neutral until a renewal of it failed (2026-12-15).
    const expired = account({ id: 5, login_health: "ok", proven: false, proof_gap: "access_expired" });
    assert.deepEqual([accountStatus(expired, true).label, accountStatus(expired, true).tone], ["Sign-in not recently checked", "neutral"]);
    const failed = { ...expired, renewal: { state: "failed" as const, due_at: "2026-11-29T07:00:00Z", failure: { code: "rotated_elsewhere", at: "2026-11-29T07:01:00Z", reason: null, attempts: 1 } } };
    assert.deepEqual([accountStatus(failed, true).label, accountStatus(failed, true).tone], ["Sign-in not recently checked", "warning"]);
    assert.match(status.detail, /older than 30 minutes/);
    // Proven, or an older server without `proven`: OK.
    assert.equal(accountStatus(account({ id: 2, login_health: "ok", proven: true }), true).label, "Sign-in OK");
    assert.equal(accountStatus(account({ id: 3, login_health: "ok" }), true).label, "Sign-in OK");
    // A paused account is never a target anyway: its badge stays Paused.
    assert.equal(accountStatus(account({ id: 4, state: "paused", login_health: "ok", proven: false }), true).label, "Paused");
  });
  it("names the proof or its gap for the detail row", () => {
    assert.deepEqual(proofLine(account({ id: 1, proven: true, login_checked_at: "2026-11-29T08:00:00Z" })), { proven: true, text: "Proven to work, checked", at: "2026-11-29T08:00:00Z" });
    assert.match(proofLine(account({ id: 2, proven: false, proof_gap: "access_expired" }))?.text ?? "", /^Not proven: its access token has expired/);
    assert.equal(proofLine(account({ id: 3 })), null);
    assert.equal(proofGapText("never_checked"), "it has never been checked");
    assert.equal(proofGapText("something_new"), "something new");
  });
  it("says a paused account moves its sessions to a proven account", () => {
    assert.match(accountStatus(account({ id: 1, state: "paused" }), true).detail, /running sessions move to another account whose sign-in is proven/);
  });
});

describe("stranded pool: the only room waits on a sign-in check (2026-12-15)", () => {
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const now = Date.parse("2026-12-15T19:45:00Z");
  const usage = (weekly: number) => ({ fetched_at: at(-2), stale: false, short_used_percent: weekly === 49 ? 0 : weekly, short_resets_at: at(120), weekly_used_percent: weekly, weekly_resets_at: at(3000) });
  const full = (id: number) => account({ id, label: `Full ${id}`, login_health: "ok", proven: true, usage: usage(100) });
  const ics = (patch: Partial<ProviderAccount> = {}) =>
    account({ id: 9, label: "ICS", login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: at(-30), usage: usage(49), ...patch });

  it("warns on the unproven account with room, and counts it, until it is proven", () => {
    const accounts = [full(1), full(2), ics()];
    const pool = enginePools(accounts, now)[0]!;
    assert.deepEqual(pool.stranded.map((a) => a.id), [9]);
    assert.deepEqual(pool.unchecked.map((a) => a.id), [9]);
    assert.equal(isStranded(accounts[2]!, accounts, now), true);
    assert.equal(isStranded(accounts[0]!, accounts, now), false);
    const row = rowStatus(accounts[2]!, true, new Map(), false, now, true);
    assert.equal(row.login.tone, "warning");
    assert.match(row.login.detail, /only room left.*Verify/);
    // Without the pool the same row stays neutral: the warning is the pool's, not the account's.
    assert.equal(rowStatus(accounts[2]!, true, new Map(), false, now).login.tone, "neutral");
    // Proven again: nothing is stranded.
    const proven = [full(1), full(2), ics({ proven: true, proof_gap: null, login_health: "ok", access_expires_at: at(300) })];
    assert.deepEqual(enginePools(proven, now)[0]!.stranded, []);
  });

  it("is not stranded when a proven account has room, or the server renews it by itself", () => {
    const room = [full(1), account({ id: 2, login_health: "ok", proven: true, usage: usage(30) }), ics()];
    assert.deepEqual(enginePools(room, now)[0]!.stranded, []);
    const planned = ics({ renewal: { state: "scheduled", due_at: at(10), failure: null } });
    assert.deepEqual(enginePools([full(1), full(2), planned], now)[0]!.stranded, []);
    // A lone account is no pool: nothing else to be stranded from.
    assert.deepEqual(enginePools([ics()], now)[0]!.stranded, []);
  });
});

describe("refused moves and verify outcomes", () => {
  const conflict = (code: string, body: Record<string, unknown>) => Object.assign(new Error("conflict"), { status: 409, code, body: { status: "error", code, ...body } });
  it("explains a move onto an unproven login", () => {
    assert.equal(
      unprovenMoveMessage(conflict("account_switch_target_unproven", { proof_gap: "access_expired", live_check: "unverifiable" }), "Private"),
      "Private's sign-in could not be proven just now (its access token expired and checking it would spend the refresh token a host may still use; its access token has expired or expires within 15 minutes). Nothing moved.",
    );
    assert.equal(
      unprovenMoveMessage(conflict("account_drain_target_unproven", { proof_gap: "check_stale", live_check: "unavailable" }), "Bay"),
      "Bay's sign-in could not be proven just now (the check could not run; its last check is older than 30 minutes). Nothing moved.",
    );
    assert.equal(unprovenMoveMessage(conflict("account_switch_target_unavailable", {}), "X"), null);
    assert.equal(unprovenMoveMessage(new Error("boom"), "X"), null);
  });
  it("reports the live check's real outcome", () => {
    const v = (code: string, extra: Record<string, unknown> = {}) => verifyOutcome({ verification_state: "verified", live_check: { ok: code === "proven", code, reason: null, ...extra } }, "Private", "me@example.test");
    assert.deepEqual(v("proven"), { tone: "success", message: "Private: sign-in works." });
    assert.equal(v("rejected").tone, "error");
    assert.match(v("login_required").message, /Sign in again as me@example\.test/);
    assert.equal(v("unverifiable").tone, "info");
    assert.match(v("unverifiable").message, /avoid spending it/);
    assert.equal(v("rotated_elsewhere").tone, "info");
    assert.deepEqual([v("unavailable").tone, /runner unreachable/.test(v("unavailable").message)], ["warning", true]);
    assert.match(v("account_unusable").message, /gone or being removed; nothing was checked/);
    assert.equal(v("no_credentials").tone, "error");
    // An older server without live_check: the stored verdict.
    assert.equal(verifyOutcome({ verification_state: "verified" }, "A", "a").tone, "success");
    assert.deepEqual(verifyOutcome({ verification_state: "failed", reason: "invalid_grant" }, "A", "a"), { tone: "error", message: "A: invalid_grant" });
  });
  it("adds what the quota read after the check did", () => {
    const v = (usage: { outcome: "read" | "skipped" | "failed"; reason?: string | null }) =>
      verifyOutcome({ verification_state: "verified", live_check: { ok: true, code: "proven", reason: null }, usage }, "Private", "me@example.test");
    assert.deepEqual(v({ outcome: "read" }), { tone: "success", message: "Private: sign-in works. Quota updated." });
    assert.match(v({ outcome: "skipped", reason: "access_expired" }).message, /Quota not read: its access token has expired/);
    assert.match(v({ outcome: "failed", reason: "provider_http_429" }).message, /quota could not be read \(provider_http_429\)/);
    // A login that cannot work, or a paused account: the login message alone.
    assert.equal(v({ outcome: "skipped", reason: "login_not_usable" }).message, "Private: sign-in works.");
    assert.equal(v({ outcome: "skipped", reason: "not_enabled" }).message, "Private: sign-in works.");
  });
});

describe("two-part row status", () => {
  const now = Date.parse("2026-11-29T08:00:00Z");
  const later = "2026-11-29T12:00:00Z";
  const hosts = new Map([[3, "a.example"], [4, "b.example"]]);
  const session = (id: string, host_id: number) => ({ id, host_id, expires_at: "2099-01-01T00:00:00Z" });
  const proven = { login_health: "ok" as const, proven: true };
  it("reads OK alone for an idle proven login and OK · In use with its sessions", () => {
    const idle = rowStatus(account({ id: 1, ...proven }), true, hosts, false, now);
    assert.deepEqual([idle.login.label, idle.login.tone, idle.usage], ["OK", "neutral", null]);
    const busy = rowStatus(account({ id: 2, ...proven, sessions: [session("s1", 3), session("s2", 4), session("s3", 0)] }), true, hosts, false, now);
    assert.deepEqual([busy.login.label, busy.usage?.label, busy.sessions], ["OK", "In use · 3 sessions", 3]);
    assert.match(busy.usage!.detail, /3 sessions on a\.example, b\.example and the server \(runner task\)/);
  });
  it("reads Cooldown at the hand-over ceiling with the latest reset over it, and At limit for a provider refusal", () => {
    const hot = account({ id: 3, ...proven, drain_ceiling_percent: 90, pool: { score: 96, usable: true, emulation_blocked: false },
      usage: { fetched_at: null, stale: false, short_used_percent: 96, short_resets_at: later, weekly_used_percent: 40, weekly_resets_at: "2026-12-03T00:00:00Z" } });
    const state = usageState(hot, hosts, now)!;
    assert.deepEqual([state.kind, state.label, state.times], ["cooldown", "Cooldown", [{ label: "Resets", at: later }]]);
    assert.match(state.detail, /At 96%, at or over the 90% hand-over limit/);
    assert.equal(usageState({ ...hot, pool: { score: 89, usable: true, emulation_blocked: false } }, hosts, now), null);
    // Without a named ceiling only 100 % is the limit.
    assert.equal(usageState({ ...hot, drain_ceiling_percent: null }, hosts, now), null);
    const refused = account({ id: 4, ...proven, quota_exhausted: { at: "2026-11-29T07:00:00Z", until: later, window: "short", source: "provider_reset" } });
    const row = rowStatus(refused, true, hosts, false, now);
    assert.deepEqual([row.login.label, row.usage?.kind, row.usage?.label, row.usage?.times], ["OK", "at_limit", `At limit · back ${hhmm(later)}`, [{ label: "Back", at: later }]]);
    // The one-part status keeps its own word for the refusal (Overview).
    assert.equal(accountStatus(refused, true, false, now).label, "Usage limit reached");
    // Unlimited accounts never cool down on a reading.
    assert.equal(usageState({ ...hot, quota_policy: { unlimited: true } as ProviderAccount["quota_policy"] }, hosts, now), null);
  });
  it("reads Reserve, not Cooldown, when only the quota reserve puts the account at its limit", () => {
    // 75 % used + 20 reserved = 95, over the 90 % hand-over limit; the raw figure is below it.
    const kept = account({ id: 9, ...proven, drain_ceiling_percent: 90, reserve_percent: 20,
      pool: { score: 95, used: 75, reserve_percent: 20, usable: true, emulation_blocked: false },
      usage: { fetched_at: null, stale: false, short_used_percent: 30, short_resets_at: later, weekly_used_percent: 75, weekly_resets_at: "2026-12-03T00:00:00Z" } });
    const state = usageState(kept, hosts, now)!;
    assert.deepEqual([state.kind, state.label], ["reserve", "Reserve"]);
    assert.match(state.detail, /20% kept for your own use; sessions move to other accounts until it resets\. At 75% used\./);
    assert.deepEqual(state.times, [{ label: "Resets", at: "2026-12-03T00:00:00Z" }]);
    // Usage text and the score shown are the raw figure, never the reserved score.
    assert.equal(scoreText(kept), "75%");
    // Over the limit as used it is a cooldown again.
    const hot = { ...kept, pool: { score: 100, used: 92, reserve_percent: 20, usable: true, emulation_blocked: false } };
    assert.equal(usageState(hot, hosts, now)!.kind, "cooldown");
    // Below the limit with the reserve added: nothing to say.
    assert.equal(usageState({ ...kept, pool: { score: 80, used: 60, reserve_percent: 20, usable: true, emulation_blocked: false } }, hosts, now), null);
    // The meters mark the reserve on the provider's windows only.
    const cells = usageCells(kept);
    assert.equal(cells.long?.reserve, 20);
    assert.equal(usageCells(account({ id: 10 })).long?.reserve, undefined);
  });
  it("reads Draining while a drain steers the account, and keeps problems as the login part", () => {
    const drain = { state: "active", phase: "running", target_percent: 95, weekly_percent: 88, until: later, pull_room: true } as unknown as ProviderAccount["drain"];
    const row = rowStatus(account({ id: 5, ...proven, drain, pool: { score: 97, usable: true, emulation_blocked: false }, drain_ceiling_percent: 90 }), true, hosts, false, now);
    assert.deepEqual([row.login.label, row.usage?.label, row.usage?.kind], ["OK", "Draining", "draining"]);
    const dead = rowStatus(account({ id: 6, refresh_state: "login_required", sessions: [session("s1", 3)] }), true, hosts, false, now);
    assert.deepEqual([dead.login.label, dead.usage?.label], ["Sign-in needed", "In use · 1 session"]);
    assert.equal(rowStatus(account({ id: 7, state: "paused", ...proven }), true, hosts, false, now).login.label, "Paused");
    assert.equal(rowStatus(account({ id: 8, ...proven, sessions: [session("s1", 3)] }), false, hosts, false, now).usage, null);
  });
  it("names sessions and a reading's age compactly", () => {
    assert.equal(sessionsText(account({ id: 9 }), hosts), "");
    assert.equal(sessionsText(account({ id: 9, sessions: [session("s1", 3)] }), hosts), "1 session on a.example");
    assert.equal(readingAge("2026-11-27T13:00:00Z", now), "43 h ago");
    assert.equal(readingAge("2026-11-29T07:48:00Z", now), "12 min ago");
    assert.equal(readingAge("2026-11-20T08:00:00Z", now), "9 days ago");
    assert.equal(readingAge(null, now), "");
  });
});

describe("server read after a reset", () => {
  const base = account({ id: 1 }).usage;
  it("names a server reading and why the server could not read", () => {
    assert.equal(serverReadNote({ usage: { ...base, source: "server_read" } }), "Read by the server from Anthropic after the reset; no session had reported since.");
    assert.equal(serverReadNote({ usage: { ...base, source: "statusline" } }), null);
    assert.equal(
      serverReadNote({ usage: { ...base, source: "statusline", server_read: { outcome: "access_expired", at: "2026-11-29T10:10:00Z", reason: null } } }),
      "Not read since the reset: its access token has expired, and a usage read never spends the refresh token.",
    );
    assert.equal(serverReadNote({ usage: { ...base, server_read: { outcome: "read", at: "2026-11-29T10:10:00Z", reason: null } } }), null);
  });
});

describe("Sign-in in use (operator report 2026-11-30)", () => {
  // The clock now: enginePools judges with Date.now().
  const now = Date.now();
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const sessions = (...hosts: number[]) => hosts.map((host_id, i) => ({ id: `s${i}`, host_id, expires_at: at(5) }));
  const unchecked = (patch: Partial<ProviderAccount> & { id: number }) => account({ login_health: "unchecked", proven: false, ...patch });
  const checked = (minutes: number) => ({ login_checked_at: at(minutes), verification_checked_at: at(minutes) });

  it("(a) Private: token expires in 8 min, checked a minute ago, 5 sessions: neutral, not counted", () => {
    const priv = unchecked({ id: 1, label: "Private", proof_gap: "access_expired", access_expires_at: at(8), ...checked(-1), sessions: sessions(3, 3, 4, 4, 5) });
    const status = accountStatus(priv, true, false, now);
    assert.deepEqual([status.tone, status.label, status.signIn], ["neutral", "Sign-in in use", false]);
    assert.equal(status.detail, "Its access token expires in 8 min; a host using it renews it and uploads the new one. Until then it is not used as a switch target; sessions on it carry on.");
    assert.deepEqual(status.times.map((t) => t.label), ["Last checked", "Access token expires"]);
    assert.equal(loginUnchecked(priv, now), false);
    const row = rowStatus(priv, true, new Map(), false, now);
    assert.deepEqual([row.login.label, row.usage?.label], ["Sign-in in use", "In use · 5 sessions"]);
    // The header does not count it; it is still never the least-used pick.
    const dls = account({ id: 2, label: "Bay", login_health: "ok", proven: true });
    const [pool] = enginePools([priv, dls]);
    assert.equal(pool.unchecked.length, 0);
    assert.equal(pool.best?.label, "Bay");
    assert.match(poolDetailText(pool), /Least used leaves out Private: sign-in in use, not proven right now\./);
  });

  it("(b) expired 10 min ago with sessions on one host: in use, says so", () => {
    const a = unchecked({ id: 1, proof_gap: "access_expired", access_expires_at: at(-10), ...checked(-25), sessions: sessions(3) });
    const status = accountStatus(a, true, false, now);
    assert.deepEqual([status.tone, status.label], ["neutral", "Sign-in in use"]);
    assert.match(status.detail, /^Its access token expired 10 min ago; the host using it renews it and uploads the new one\./);
    assert.deepEqual(status.times.map((t) => t.label), ["Last checked", "Access token expired"]);
  });

  it("(c) incident 2026-11-29: expired three days ago, nobody on it, its renewal failed: a warning", () => {
    const a = unchecked({ id: 1, label: "Private", proof_gap: "access_expired", access_expires_at: at(-3 * 1440), ...checked(-3 * 1440 - 60), renewal: { state: "failed", due_at: at(-3 * 1440 + 10), failure: { code: "unverifiable", at: at(-3 * 1440 + 11), reason: null, attempts: 1 } } });
    const status = accountStatus(a, true, false, now);
    assert.deepEqual([status.tone, status.label], ["warning", "Sign-in not checked"]);
    assert.match(status.detail, /^The server could not renew it: it cannot send this sign-in's refresh token again\. Its access token expired 3 days ago, so it is not used as a switch target until a check proves it\. A host that uses it renews it; if the provider refuses, it shows Sign-in needed\. Sign in again as Private, or let a host that uses it upload a renewed sign-in\.$/);
    // Verify would run the same renewal and meet the same fence: it is not offered.
    assert.doesNotMatch(status.detail, /Verify/);
    assert.equal(loginUnchecked(a, now), true);
    // Without a renewal (a single account: a host renews it when it uses it) nothing failed: neutral.
    const single = { ...a, renewal: null };
    assert.deepEqual([accountStatus(single, true, false, now).tone, loginUnchecked(single, now)], ["neutral", false]);
    const [pool] = enginePools([a, account({ id: 2, label: "Bay", login_health: "ok" })]);
  });

  it("(d) expired 30 min ago, with sessions: past the 20-minute grace, neutral until a renewal failed", () => {
    const a = unchecked({ id: 1, proof_gap: "access_expired", access_expires_at: at(-30), ...checked(-60), sessions: sessions(3) });
    assert.equal(loginInUse(a, now), false);
    assert.deepEqual([accountStatus(a, true, false, now).tone, accountStatus(a, true, false, now).label], ["neutral", "Sign-in not checked"]);
    const failed = { ...a, renewal: { state: "failed" as const, due_at: at(-20), failure: { code: "runner_unavailable", at: at(-1), reason: null, attempts: 3 } } };
    assert.deepEqual([accountStatus(failed, true, false, now).tone, accountStatus(failed, true, false, now).label], ["warning", "Sign-in not checked"]);
  });

  it("(e) a single Codex account, check 40 min ago, in use: neutral", () => {
    const codex = unchecked({ id: 2, engine: "codex", label: "ChatGPT", proof_gap: "check_stale", access_expires_at: at(4 * 1440), ...checked(-40), sessions: sessions(6) });
    const status = accountStatus(codex, true, false, now);
    assert.deepEqual([status.tone, status.label], ["neutral", "Sign-in in use"]);
    assert.equal(status.detail, "Checked 40 min ago and in use. It is re-checked before anything is moved onto it.");
  });

  it("(f) check_stale without sessions: neutral (the policy re-proves it, D-10), words matching the check age", () => {
    const a = unchecked({ id: 2, engine: "codex", proof_gap: "check_stale", access_expires_at: at(4 * 1440), ...checked(-40) });
    const status = accountStatus(a, true, false, now);
    assert.deepEqual([status.tone, status.label], ["neutral", "Sign-in not checked"]);
    assert.equal(loginUnchecked(a, now), false);
    assert.equal(status.detail, "Last checked 40 min ago; a check proves a sign-in for 30 minutes, so it is not used as a switch target until a check proves it.");
    assert.doesNotMatch(status.detail, /for a while/);
  });

  it("(g) login_required stays Sign-in needed, sessions or not", () => {
    const a = account({ id: 1, login_health: "rejected", refresh_state: "login_required", proof_gap: "login_required", access_expires_at: at(8), ...checked(-1), sessions: sessions(3) });
    assert.deepEqual([accountStatus(a, true, false, now).tone, accountStatus(a, true, false, now).label], ["danger", "Sign-in needed"]);
    assert.equal(loginInUse(a, now), false);
  });

  it("needs a real host, a known expiry, a recent check and a proof gap it can explain", () => {
    const base = { proof_gap: "access_expired" as const, access_expires_at: at(8), ...checked(-1) };
    assert.equal(loginInUse(unchecked({ id: 1, ...base, sessions: sessions(0) }), now), false, "runner task only");
    assert.equal(loginInUse(unchecked({ id: 1, ...base, access_expires_at: null, sessions: sessions(3) }), now), false, "unknown expiry");
    assert.match(accountStatus(unchecked({ id: 1, ...base, access_expires_at: null, sessions: sessions(3) }), true, false, now).detail, /^The expiry of its access token is unknown/);
    assert.equal(loginInUse(unchecked({ id: 1, proof_gap: "check_stale", access_expires_at: at(4 * 1440), ...checked(-7 * 60), sessions: sessions(3) }), now), false, "check older than 6 h 15 min");
    assert.equal(loginInUse(unchecked({ id: 1, ...base, proof_gap: "never_checked", login_checked_at: null, verification_checked_at: null, sessions: sessions(3) }), now), false);
    assert.equal(loginInUse(unchecked({ id: 1, ...base, proof_gap: undefined, sessions: sessions(3) }), now), false, "older server");
    assert.equal(loginInUse(unchecked({ id: 1, ...base, refresh_expires_at: at(-1), sessions: sessions(3) }), now), false);
    assert.equal(loginInUse(unchecked({ id: 1, ...base, state: "paused", sessions: sessions(3) }), now), false);
    // Inside the proof margin, nobody on it: a warning that says the expiry, not "for a while".
    const idle = accountStatus(unchecked({ id: 1, ...base }), true, false, now);
    assert.equal(idle.label, "Sign-in not checked");
    assert.match(idle.detail, /^Its access token expires in 8 min, too soon to count as proven/);
    assert.equal(accountStatus(unchecked({ id: 1, proof_gap: "never_checked" }), true, false, now).detail, "Nothing has checked this sign-in yet, so it is not used as a switch target until a check proves it.");
    // Kimi/Grok: the server renews their short tokens and counts the login as proven while login_health reads unchecked.
    const kimi = accountStatus(account({ id: 9, engine: "kimi", login_health: "unchecked", proven: true, proof_gap: null, access_expires_at: at(10), ...checked(-2) }), true, false, now);
    assert.equal(kimi.label, "Sign-in not checked");
    assert.equal(kimi.detail, "The server counts this sign-in as proven, but its access token expires within 15 minutes, so it is not shown as OK until a renewed token is stored.");
    assert.doesNotMatch(kimi.detail, /Not proven/);
  });
});

describe("pool resets", () => {
  const now = Date.parse("2026-12-01T07:30:00Z");
  const weekly = (id: number, label: string, at: string | null, short: { used: number | null; at: string | null } = { used: null, at: null }) =>
    account({ id, label, usage: { fetched_at: null, stale: false, short_used_percent: short.used, short_resets_at: short.at, weekly_used_percent: 20, weekly_resets_at: at } });

  it("formats the time to a reset precisely enough to plan by", () => {
    const m = 60_000, h = 60 * m;
    assert.equal(untilPrecise(now + 40 * m, now), "40 minutes");
    assert.equal(untilPrecise(now + 1 * m, now), "1 minute");
    assert.equal(untilPrecise(now + 59 * m, now), "59 minutes");
    assert.equal(untilPrecise(now + 61 * m, now), "1 hour 1 minute");
    assert.equal(untilPrecise(now + 8 * h + 40 * m, now), "8 hours 40 minutes");
    assert.equal(untilPrecise(now + 3 * h, now), "3 hours");
    assert.equal(untilPrecise(now + 23 * h + 59 * m, now), "23 hours 59 minutes");
    assert.equal(untilPrecise(now + 24 * h, now), "1 day");
    assert.equal(untilPrecise(now + 38 * h + 20 * m, now), "1 day 14 hours");
    assert.equal(untilPrecise(now + 47 * h, now), "1 day 23 hours");
    assert.equal(untilPrecise(now + 48 * h, now), "2 days");
    assert.equal(untilPrecise(now + 4 * 24 * h + 3 * h, now), "4 days");
    assert.equal(untilPrecise(now + 4 * 24 * h + 13 * h, now), "5 days");
  });

  it("orders the weekly resets soonest first and names the account that gets capacity back next", () => {
    const pool = enginePools([
      weekly(1, "Private", "2026-12-06T14:59:59Z"),
      weekly(8, "Bay", "2026-12-04T11:00:00Z"),
      weekly(9, "Cod", "2026-12-08T03:00:00Z"),
    ])[0]!;
    assert.deepEqual(poolResets(pool, now).map((r) => [r.account.label, r.window, r.in]), [
      ["Bay", "weekly", "3 days"],
      ["Private", "weekly", "5 days"],
      ["Cod", "weekly", "7 days"],
    ]);
  });

  it("adds the next 5-hour reset where an account still has that window, and skips passed or unread windows", () => {
    const pool = enginePools([
      weekly(1, "Private", "2026-12-06T14:59:59Z", { used: 40, at: "2026-12-01T09:00:00Z" }),
      weekly(8, "Bay", "2026-11-30T11:00:00Z"),
      weekly(9, "Cod", "2026-12-08T03:00:00Z", { used: 0, at: null }),
      account({ id: 10, label: "Paused", state: "paused", usage: { fetched_at: null, stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: 5, weekly_resets_at: "2026-12-02T00:00:00Z" } }),
    ])[0]!;
    assert.deepEqual(poolResets(pool, now).map((r) => [r.account.label, r.window]), [["Private", "short"], ["Private", "weekly"], ["Cod", "weekly"]]);
  });
});

describe("sign-in vocabulary (docs/contracts/status-terms.json, P2-10)", () => {
  const contract = JSON.parse(readFileSync(new URL("../../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: { sign_in: Record<string, { en: string }> } };
  const now = Date.parse("2026-11-29T08:00:00Z");
  const states: ProviderAccount[] = [
    account({ id: 1, login_health: "ok", proven: true }),
    account({ id: 2, verification_state: "failed", verification_reason: "probe failed" }),
    account({ id: 3, login_health: "unchecked", proven: false, proof_gap: "never_checked" }),
    account({ id: 4, login_health: "unchecked", proven: false, proof_gap: "check_stale", login_checked_at: "2026-11-29T07:59:00Z", sessions: [{ id: "s", host_id: 3, expires_at: "2026-11-29T08:05:00Z" }] }),
    account({ id: 5, login_health: "ok", proven: false }),
  ];
  it("names a proven sign-in with the contract's words", () => {
    assert.equal(accountStatus(states[0]!, true, false, now).label, contract.groups.sign_in.ok!.en);
  });
  it("never calls a provider sign-in a login, in the label or its sentence", () => {
    for (const state of states) {
      const status = accountStatus(state, true, false, now);
      assert.doesNotMatch(`${status.label} ${status.detail}`, /\blogin\b/i, `account ${state.id}: ${status.label}`);
    }
  });
});

describe("pool at limit (quota_colour)", () => {
  const at = (id: number, short: number, weekly = 10) => account({ id, usage: { fetched_at: null, stale: false, short_used_percent: short, short_resets_at: null, weekly_used_percent: weekly, weekly_resets_at: null } });
  it("is true only when every usable account is at its limit", () => {
    assert.equal(poolAtLimit(enginePools([at(1, 100), at(2, 30, 100)])[0]!), true);
    assert.equal(poolAtLimit(enginePools([at(1, 100), at(2, 95)])[0]!), false, "one account at 95 % still has room");
    assert.equal(poolAtLimit(enginePools([at(1, 95)])[0]!), false, "near quota is not at limit");
    assert.equal(poolAtLimit({ usable: [] }), false, "no usable account is not a quota state");
  });
});

describe("not checked is neutral, except a sign-in whose renewal failed (D-10, refined 2026-12-15)", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const resting = account({
    id: 1, label: "Private", login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: at(-600), login_checked_at: at(-700),
    renewal: { state: "failed", due_at: at(-590), failure: { code: "runner_unavailable", at: at(-5), reason: "runner unreachable", attempts: 3 } },
  });
  const healing = [
    account({ id: 2, verification_state: "pending", login_health: "pending", proven: false, proof_gap: "not_verified" }),
    account({ id: 3, login_health: "unchecked", proven: false, proof_gap: "never_checked" }),
    account({ id: 4, login_health: "unchecked", proven: false, proof_gap: "check_stale", login_checked_at: at(-40) }),
    // A resting expired sign-in that nothing renews yet (no renewal): nothing failed, so neutral.
    account({ id: 6, login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: at(-600), login_checked_at: at(-700), renewal: null }),
  ];

  it("warns only for the sign-in whose renewal failed, and says why and what proves it", () => {
    const status = accountStatus(resting, true, false, now);
    assert.deepEqual([status.label, status.tone], ["Sign-in not checked", "warning"]);
    assert.match(status.detail, /^The server could not renew it: the credential check could not run, 3 times in a row\. /);
    assert.match(status.detail, /Verify in its actions proves it now\.$/);
    assert.equal(loginUnchecked(resting, now), true);
    for (const a of healing) {
      const s = accountStatus(a, true, false, now);
      assert.equal(s.tone, "neutral", `${s.label} (#${a.id})`);
      assert.doesNotMatch(s.detail, /Verify/);
      assert.equal(loginUnchecked(a, now), false, `#${a.id}`);
    }
    assert.equal(accountStatus(healing[0]!, true, false, now).label, "Not verified yet");
  });

  it("counts only it in the pool, and words the count as switch targets", () => {
    const ok = account({ id: 5, label: "Bay", login_health: "ok", proven: true });
    const [quiet] = enginePools([...healing, ok], now);
    assert.deepEqual(quiet!.unchecked, []);
    const [warned] = enginePools([resting, ...healing, ok], now);
    assert.deepEqual(warned!.unchecked.map((a) => a.id), [1]);
    assert.equal(notSwitchTargetsText(1), "1 not usable as a switch target");
    assert.equal(notSwitchTargetsText(2), "2 not usable as switch targets");
  });

  it("does not warn for a paused account or one in use", () => {
    assert.equal(accountStatus({ ...resting, state: "paused" }, true, false, now).tone, "neutral");
    const used = { ...resting, access_expires_at: at(-5), login_checked_at: at(-20), verification_checked_at: at(-20), sessions: [{ id: "s", host_id: 3, expires_at: at(5) }] };
    assert.deepEqual([accountStatus(used, true, false, now).label, accountStatus(used, true, false, now).tone], ["Sign-in in use", "neutral"]);
  });
});

describe("planned renewal (operator report 2026-12-15, account Buffies)", () => {
  // Access token expired 07:03, renewed 07:19: the server spends the refresh token only after the native window.
  const now = Date.parse("2026-12-15T07:08:00Z");
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const contract = JSON.parse(readFileSync(new URL("../../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: { sign_in: Record<string, { en: string; tone: string | null; glyph: string | null }> } };
  const clock = (iso: string) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(Date.parse(iso));
  const dueAt = at(5); // 07:13: expiry 07:03 + 10 min
  const buffies = (renewal: ProviderAccount["renewal"]) =>
    account({ id: 7, label: "Buffies", login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: at(-5), login_checked_at: at(-30), verification_checked_at: at(-30), renewal });
  const scheduled = buffies({ state: "scheduled", due_at: dueAt, failure: null });
  const failed = buffies({ state: "failed", due_at: dueAt, failure: { code: "login_rejected", at: at(6), reason: "invalid_grant", attempts: 1 } });
  const other = account({ id: 8, label: "Bay", login_health: "ok", proven: true });

  it("scheduled: a neutral badge with the local renewal time, and why it waits", () => {
    const status = accountStatus(scheduled, true, false, now);
    assert.deepEqual([status.label, status.tone, status.signIn], [`Renews at ${clock(dueAt)}`, "neutral", false]);
    assert.equal(status.label, contract.groups.sign_in.renews!.en.replace("{time}", clock(dueAt)));
    assert.equal(contract.groups.sign_in.renews!.tone, "muted");
    assert.equal(renewsText(dueAt), status.label);
    assert.equal(status.detail, `Its access token expired 5 min ago. The server renews it once no host can still be renewing the same sign-in, at ${clock(dueAt)}; until then it is not used as a switch target.`);
    assert.deepEqual(status.times.map((t) => [t.label, t.at]), [["Renews", dueAt], ["Access token expired", at(-5)], ["Last checked", at(-30)]]);
    assert.doesNotMatch(status.detail, /Verify/);
    assert.deepEqual([renewalState(scheduled, now), renewalPlanned(scheduled, now), loginUnchecked(scheduled, now)], ["scheduled", true, false]);
    // The two-part row reads the same.
    assert.equal(rowStatus(scheduled, true, new Map(), false, now).login.label, status.label);
    // Before expiry (within the proof margin) it is scheduled too, and says when the token expires.
    const soon = { ...scheduled, access_expires_at: at(8) };
    assert.match(accountStatus(soon, true, false, now).detail, /^Its access token expires in 8 min\. The server renews it/);
  });

  it("overdue: still neutral, says Renewal pending; the clock turns a scheduled row overdue", () => {
    const later = now + 25 * 60_000; // due 07:13 + 11 min grace has passed
    assert.equal(renewalState(scheduled, later), "overdue");
    const status = accountStatus(scheduled, true, false, later);
    assert.deepEqual([status.label, status.tone], [contract.groups.sign_in.renewal_pending!.en, "neutral"]);
    assert.match(status.detail, new RegExp(`The server renews it once no host can still be renewing the same sign-in; it was due at ${clock(dueAt)}`));
    assert.deepEqual(status.times.map((t) => t.label), ["Renewal due", "Access token expired", "Last checked"]);
    assert.equal(loginUnchecked(scheduled, later), false);
    const serverOverdue = buffies({ state: "overdue", due_at: dueAt, failure: null });
    assert.equal(accountStatus(serverOverdue, true, false, now).label, "Renewal pending");
  });

  it("recovering: neutral, says Repairing sign-in, never OK and in no count", () => {
    const row = buffies({ state: "recovering", due_at: at(9), failure: null });
    const status = accountStatus(row, true, false, now);
    assert.deepEqual([status.label, status.tone, status.signIn], [contract.groups.sign_in.repairing!.en, "neutral", false]);
    assert.match(status.detail, /asked for a newer one until .* a new sign-in is needed/);
    assert.deepEqual([needsAttention(row, now), loginUnchecked(row, now), renewalPlanned(row, now)], [false, false, true]);
    // Sessions on a host do not turn it into "Sign-in in use".
    const used = { ...row, sessions: [{ id: "s", host_id: 3, expires_at: at(5) }], login_checked_at: at(-5) } as typeof row;
    assert.equal(accountStatus(used, true, false, now).label, "Repairing sign-in");
  });

  it("failed: today's warning with its action (Verify only where a retry can help)", () => {
    const status = accountStatus(failed, true, false, now);
    assert.deepEqual([status.label, status.tone], ["Sign-in not checked", "warning"]);
    assert.match(status.detail, /^The server could not renew it: the provider rejected the sign-in\. /);
    assert.match(status.detail, /Sign in again as Buffies, or let a host that uses it upload a renewed sign-in\.$/);
    assert.equal(loginUnchecked(failed, now), true);
    // An unreachable runner: Verify retries the renewal.
    const outage = buffies({ state: "failed", due_at: dueAt, failure: { code: "runner_unavailable", at: at(20), reason: null, attempts: 3 } });
    assert.match(accountStatus(outage, true, false, now).detail, /^The server could not renew it: the credential check could not run, 3 times in a row\. .*Verify in its actions proves it now\.$/);
  });

  it("counts: scheduled and overdue are in no count, a failed one is (Accounts tab, Overview)", () => {
    for (const [row, when] of [[scheduled, now], [scheduled, now + 25 * 60_000]] as const) {
      const [pool] = enginePools([row, other], when);
      assert.deepEqual(pool!.unchecked, []);
      assert.deepEqual(pool!.attention, []);
      assert.equal(needsAttention(row, when), false);
    }
    const [pool] = enginePools([failed, other], now);
    assert.deepEqual(pool!.unchecked.map((a) => a.id), [7]);
  });
});

describe("an account the provider refused at its weekly limit (2026-12-15)", () => {
  const now = Date.parse("2026-12-15T15:22:19Z");
  const iso = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const hosts = new Map([[282, "tower-werkstatt.docker01.uggs.io"], [7, "mail.example"]]);
  const contract = JSON.parse(readFileSync(new URL("../../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: { account_now: Record<string, { en: string; tone: string | null }> } };
  const until = "2026-12-15T20:00:00Z";
  // Buffies: refused at the weekly limit yesterday, its newest reading two days old at 95 %.
  const buffies = account({
    id: 10, label: "Buffies", login_health: "ok", proven: true,
    quota_exhausted: { at: "2026-12-14T19:54:00Z", until, window: "long", source: "provider_reset" },
    pool: { score: 100, usable: true, emulation_blocked: false },
    usage: { fetched_at: "2026-12-13T16:30:00Z", stale: true, short_used_percent: 40, short_resets_at: "2026-12-13T19:00:00Z", weekly_used_percent: 95, weekly_resets_at: until },
  });
  const priv = account({ id: 1, label: "Private", login_health: "ok", proven: true, pool: { score: 30, usable: true, emulation_blocked: false } });
  const ics = account({ id: 9, label: "ICS", login_health: "ok", proven: true, pool: { score: 94, usable: true, emulation_blocked: false } });

  it("heads the row with At limit and the local time it is back, not the stale percentage", () => {
    const row = rowStatus(buffies, true, hosts, false, now);
    assert.equal(row.login.label, "OK");
    assert.deepEqual([row.usage?.kind, row.usage?.label, row.usage?.times], ["at_limit", `At limit · back ${hhmm(until)}`, [{ label: "Back", at: until }]]);
    assert.equal(row.usage?.label, contract.groups.account_now.at_limit!.en.replace("{time}", backTime(until, now)));
    assert.match(row.usage!.detail, /refused a turn at its weekly limit/);
    // The lagging reading says how old it is.
    assert.match(row.usage!.detail, /Its newest reading, 95% weekly, read 46 h ago, is older than the refusal\./);
    assert.equal(staleReadingText(buffies, "long", now), "95% weekly, read 46 h ago");
    assert.equal(staleReadingText({ ...buffies, usage: { ...buffies.usage, stale: false } }, "long", now), "");
    // A day or more out the time carries the day, so it never reads like today.
    const far = iso(30);
    assert.match(atLimitText(far, now), new RegExp(`^At limit · back \\S+ ${hhmm(far)}$`));
    assert.equal(atLimitText(iso(3), now), `At limit · back ${hhmm(iso(3))}`);
  });

  it("stays neutral while another account of the engine has room, and warns when none has", () => {
    assert.equal(atLimitWarns(buffies, [buffies, priv, ics], now), false);
    // ICS near its limit and Private refused too: no account takes the work.
    const refusedPriv = { ...priv, quota_exhausted: { at: "2026-12-15T10:00:00Z", until: iso(2), window: "short" as const, source: "provider_reset" } };
    assert.equal(atLimitWarns(buffies, [buffies, refusedPriv, ics], now), true);
    assert.equal(atLimitWarns(buffies, [buffies], now), true);
    // Accounts of other engines are not room.
    assert.equal(atLimitWarns(buffies, [buffies, { ...priv, engine: "codex" }], now), true);
    assert.equal(atLimitWarns(priv, [buffies, priv], now), false);
    assert.equal(contract.groups.account_now.at_limit!.tone, "muted");
  });

  it("disables Drain on it with the reason, but not Change drain, nor on a 5-hour refusal", () => {
    const drainable = { ...buffies, drain_max_percent: 100 };
    assert.equal(drainUnavailable(drainable, now), `Buffies is at its weekly limit until ${hhmm(until)}; a drain can start after the reset`);
    const running = { ...drainable, drain: { state: "active", phase: "waiting", target_percent: 100, weekly_percent: 95, until, ended_at: null, waiting_until: until, waiting_reason: "provider_limit" } } as unknown as ProviderAccount;
    assert.equal(drainUnavailable(running, now), null);
    const short = { ...drainable, quota_exhausted: { ...buffies.quota_exhausted!, window: "short" as const } };
    assert.equal(drainUnavailable(short, now), null);
  });

  it("words the server's 409 account_drain_provider_limit with the local time", () => {
    const error = Object.assign(new Error("Buffies is at its weekly limit until 2026-12-15T20:00:00Z; a drain can start after the reset"), { code: "account_drain_provider_limit", body: { until, window: "long" } });
    assert.equal(drainRefusedMessage(error, "Buffies", now), `Buffies is at its weekly limit until ${hhmm(until)}; a drain can start after the reset. Nothing changed; a running drain of another account goes on.`);
    assert.equal(drainRefusedMessage(Object.assign(new Error("x"), { code: "account_drain_at_target" }), "Buffies", now), null);
    assert.equal(drainRefusedMessage(null, "Buffies", now), null);
  });

  it("says In use with the session count instead of Active", () => {
    assert.equal(inUseText(1), contract.groups.account_now.in_use!.en.replace("{count} sessions", "1 session"));
    assert.equal(inUseText(6), contract.groups.account_now.in_use!.en.replace("{count}", "6"));
    const session = (id: string, host_id: number) => ({ id, host_id, expires_at: "2099-01-01T00:00:00Z" });
    const busy = rowStatus({ ...priv, sessions: [1, 2, 3, 4, 5, 6].map((n) => session(`s${n}`, 7)) }, true, hosts, false, now);
    assert.deepEqual([busy.usage?.kind, busy.usage?.label], ["active", "In use · 6 sessions"]);
  });
});

describe("sessions on a host that sends no usage reports (2026-12-15)", () => {
  const now = Date.parse("2026-12-15T15:22:19Z");
  const iso = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const hosts = new Map([[282, "tower-werkstatt.docker01.uggs.io"], [7, "mail.example"]]);
  // `host_reported_at` null: the host sent no usage report on record (tower-werkstatt, cxx 0.9.238).
  const session = (id: string, host_id: number, since: string | null, host_reported_at: string | null = null) => ({ id, host_id, since, host_reported_at, expires_at: "2099-01-01T00:00:00Z" });
  const reading = (fetched: string | null) => ({ fetched_at: fetched, stale: true, short_used_percent: 40, short_resets_at: null, weekly_used_percent: 95, weekly_resets_at: null });
  const buffies = account({ id: 10, label: "Buffies", login_health: "ok", proven: true, usage: reading(iso(-47)), sessions: [session("s1", 282, iso(-30)), session("s2", 0, iso(-30))] });
  const priv = account({ id: 1, label: "Private", login_health: "ok", proven: true, pool: { score: 30, usable: true, emulation_blocked: false } });

  it("names the host whose sessions held the account for two hours without a reading", () => {
    assert.deepEqual(silentUsageHosts(buffies, now), [282]);
    assert.equal(usageSilenceText(buffies, hosts, now), "tower-werkstatt reports no usage; readings may be behind");
    // Never read at all counts the same.
    assert.deepEqual(silentUsageHosts({ ...buffies, usage: reading(null) }, now), [282]);
    const two = { ...buffies, sessions: [...buffies.sessions, session("s3", 7, iso(-3))] };
    assert.equal(usageSilenceText(two, hosts, now), "tower-werkstatt and mail reports no usage; readings may be behind".replace("reports", "report"));
  });

  it("stays quiet for a host that reported since the session started: an idle session after its last turn", () => {
    // The statusline renders only while Claude Code draws; an idle session sends nothing, and that is no gap.
    assert.deepEqual(silentUsageHosts({ ...buffies, sessions: [session("s1", 282, iso(-30), iso(-29))] }, now), []);
    // A report from before the session started does not cover it.
    assert.deepEqual(silentUsageHosts({ ...buffies, sessions: [session("s1", 282, iso(-30), iso(-31))] }, now), [282]);
    // An older server sends no `host_reported_at`: unknown, never silent.
    assert.deepEqual(silentUsageHosts({ ...buffies, sessions: [{ id: "s1", host_id: 282, since: iso(-30), expires_at: "2099-01-01T00:00:00Z" }] }, now), []);
  });

  it("stays quiet for a fresh reading, a young session, the runner, an unknown start time and other engines", () => {
    assert.deepEqual(silentUsageHosts({ ...buffies, usage: reading(iso(-1)) }, now), []);
    assert.deepEqual(silentUsageHosts({ ...buffies, sessions: [session("s1", 282, iso(-1))] }, now), []);
    assert.deepEqual(silentUsageHosts({ ...buffies, sessions: [session("s2", 0, iso(-30))] }, now), []);
    assert.deepEqual(silentUsageHosts({ ...buffies, sessions: [session("s1", 282, null)] }, now), []);
    assert.deepEqual(silentUsageHosts({ ...buffies, engine: "codex" }, now), []);
    assert.equal(usageSilenceText({ ...buffies, usage: reading(iso(-1)) }, hosts, now), "");
  });

  it("warns only when a running drain or the pool's only candidate leans on the reading", () => {
    assert.equal(usageSilenceWarns(buffies, [buffies, priv], now), false);
    assert.equal(usageSilenceWarns(buffies, [buffies], now), true);
    const draining = { ...buffies, drain: { state: "active", phase: "open", target_percent: 100, weekly_percent: 95, until: iso(5), ended_at: null, waiting_until: null } } as unknown as ProviderAccount;
    assert.equal(usageSilenceWarns(draining, [draining, priv], now), true);
    assert.equal(usageSilenceWarns(priv, [buffies, priv], now), false);
  });
});
