/**
 * Golden output of the account rules. A grid of account rows (every engine, login,
 * usage, drain and session shape the rules branch on) goes through every rule and
 * wording function with a fixed clock; the JSON must stay byte-identical when the
 * rules move. `account-state.golden.json` is generated once and never regenerated:
 * a diff means a rule changed.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { it, mock } from "node:test";
import type { ProviderAccount } from "../../api/accounts";

// Clock words ("At limit · back 09:30") follow the viewer's locale and zone: the golden pins both
// (en-GB, UTC) so it reads the same on every machine and in CI.
const NativeDateTimeFormat = Intl.DateTimeFormat;
Intl.DateTimeFormat = function (locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
  return new NativeDateTimeFormat(locales ?? "en-GB", { timeZone: "UTC", ...options });
} as unknown as typeof Intl.DateTimeFormat;
const mod: string = "./account-state.ts";
const s = (await import(mod)) as typeof import("./account-state");
const GOLDEN = new URL("./account-state.golden.json", import.meta.url);
const now = Date.parse("2026-11-29T08:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

const base = (id: number, engine: ProviderAccount["engine"], patch: Record<string, unknown> = {}): ProviderAccount =>
  ({
    id, engine, label: `Account ${id}`, state: "enabled", verification_state: "verified", verification_reason: null,
    verification_checked_at: at(-30), generation: 1, refresh_state: "idle", sessions: [],
    usage: { fetched_at: at(-5), stale: false, short_used_percent: 10, short_resets_at: at(120), weekly_used_percent: 20, weekly_resets_at: at(60 * 48) },
    ...patch,
  }) as ProviderAccount;
const usage = (patch: Record<string, unknown>) => ({ fetched_at: at(-5), stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, ...patch });
const drain = (patch: Record<string, unknown>) => ({ state: "active", phase: "open", target_percent: 90, weekly_percent: 40, until: at(600), ended_at: null, waiting_until: null, started_by: "operator", ...patch });

const rows: ProviderAccount[] = [
  base(1, "claude"),
  base(2, "claude", { label: "Claude", email: "a@example.test" }),
  base(3, "claude", { label: "Claude account", usage: usage({ short_used_percent: 95, short_resets_at: at(30), weekly_used_percent: 85, weekly_resets_at: at(600) }) }),
  base(4, "claude", { state: "paused" }),
  base(5, "claude", { state: "removing" }),
  base(6, "claude", { verification_state: "failed", verification_reason: "bad token", login_health: "failed" }),
  base(7, "claude", { verification_state: "pending", login_health: "pending" }),
  base(8, "claude", { refresh_state: "login_required", login_health: "rejected", login_rejected_host: "mail.example", login_rejected_at: at(-5), refresh_expires_at: at(-60), access_expires_at: at(-3000) }),
  base(9, "claude", { login_health: "unchecked", proof_gap: "access_expired", access_expires_at: at(-10), login_checked_at: at(-60), sessions: [{ id: "s1", host_id: 3, expires_at: at(60) }] }),
  base(10, "claude", { login_health: "unchecked", proof_gap: "check_stale", access_expires_at: at(500), login_checked_at: at(-600) }),
  base(11, "claude", { login_health: "ok", proven: false, proof_gap: "check_stale" }),
  base(12, "claude", { login_health: "ok", proven: true, sessions: [{ id: "s2", host_id: 0, expires_at: at(60) }, { id: "s3", host_id: 4, expires_at: at(60) }, { id: "s4", host_id: 5, expires_at: at(60) }] }),
  base(13, "claude", { quota_exhausted: { at: at(-10), until: at(90), window: "short", source: "refusal" } }),
  base(14, "claude", { drain: drain({}) }),
  base(15, "claude", { drain: drain({ phase: "queued" }) }),
  base(16, "claude", { drain: drain({ phase: "waiting", waiting_until: at(45), waiting_reason: "quota" }) }),
  base(17, "claude", { drain: drain({ state: "returning", ended_at: at(-1), ended_reason: "target_reached" }) }),
  base(18, "claude", { drain: drain({ started_by: "auto", pull_room: false }) }),
  base(19, "claude", { drain: drain({ overdrive: true }), reserve_percent: 20 }),
  base(20, "claude", { pool: { score: 100, used: 85, reserve_percent: 15, short: 40, weekly: 85, usable: true, emulation_blocked: false }, reserve_percent: 15, drain_ceiling_percent: 100, sessions: [{ id: "s5", host_id: 2, expires_at: at(60) }] }),
  base(21, "claude", { pool: { score: 92, used: 92, reserve_percent: 0, short: 50, weekly: 92, usable: true, emulation_blocked: false }, drain_ceiling_percent: 90 }),
  base(22, "claude", { quota_policy: { unlimited: true }, usage: usage({ short_used_percent: 99, weekly_used_percent: 99 }) }),
  base(23, "claude", { usage: usage({ short_used_percent: 30, short_resets_at: at(-5), weekly_used_percent: 40, weekly_resets_at: at(-1), source: "server_read", server_read: { outcome: "read", at: at(-2), reason: null } }) }),
  base(24, "claude", { usage: usage({ short_used_percent: null, weekly_used_percent: null, server_read: { outcome: "access_expired", at: at(-2), reason: null } }) }),
  base(25, "claude", { usage: usage({ supported: false }) }),
  base(26, "claude", { quota_snapshot: { emulation: { enabled: true, window_hours: 8, action: "block", auto_resume: true }, short: { source: "emulated", used_percent: 61.4, limit_seconds: 28800, resets_at: at(200), status: "ok" } }, reserve_percent: 10, pool: { score: 71, used: 61, reserve_percent: 10, short: 61, weekly: 20, usable: true, emulation_blocked: false } }),
  base(30, "codex", { usage: usage({ short_used_percent: 82, short_resets_at: at(100), weekly_used_percent: 12, weekly_resets_at: at(60 * 24 * 3) }) }),
  base(31, "codex", { usage: usage({ short_used_percent: 5, weekly_used_percent: 7, weekly_resets_at: at(60 * 24 * 2) }) }),
  base(40, "grok", { usage: usage({ current_window: { used_percent: 33, period: "weekly", starts_at: null, resets_at: at(60 * 24 * 4), shared: null } }) }),
  base(41, "grok", { usage: usage({ current_window: { used_percent: 81, period: "monthly", starts_at: null, resets_at: at(60 * 24 * 20), shared: null } }) }),
  base(42, "grok", { usage: usage({ current_window: null, checked_at: at(-3) }) }),
  base(43, "grok", { usage: usage({ current_window: null, checked_at: null }) }),
  base(50, "kimi", { usage: usage({ windows: [{ kind: "five_hour", used_percent: 20, resets_at: at(60) }, { kind: "weekly", used_percent: 55, resets_at: at(60 * 24 * 5) }, { kind: "month_total", used_percent: 10, resets_at: at(60 * 24 * 10) }] }) }),
  base(51, "kimi", { usage: usage({ windows: [], checked_at: at(-3) }) }),
];
const names = new Map([[2, "host-two.example"], [3, "host-three.example"], [4, "host-four.example"], [5, "host-five.example"]]);

function snapshot() {
  const out: Record<string, unknown> = {};
  out.sorted = s.sortAccounts(rows, now).map((a) => a.id);
  out.nearQuotaCounted = s.nearQuotaCounted(rows).map((a) => a.id);
  out.poolCoveredIds = [...s.poolCoveredIds(rows, now)].sort((a, b) => a - b);
  out.pools = s.enginePools(rows, now).map((p) => ({
    engine: p.engine, pooled: p.pooled, nearQuota: p.nearQuota, avgShort: p.avgShort, avgWeekly: p.avgWeekly,
    reporting: p.reporting, shortReporting: p.shortReporting, weeklyReporting: p.weeklyReporting, best: p.best?.id ?? null,
    usable: p.usable.map((a) => a.id), headroom: p.headroom.map((a) => a.id), high: p.high.map((a) => a.id), unread: p.unread.map((a) => a.id),
    attention: p.attention.map((a) => a.id), unchecked: p.unchecked.map((a) => a.id), draining: p.draining.map((a) => a.id),
    detail: s.poolDetailText(p), resets: s.poolResets(p, now).map((r) => [r.account.id, r.window, r.at, r.in]), order: s.poolResetOrderText(p, now),
  }));
  out.rows = Object.fromEntries(rows.map((a) => {
    const covered = s.poolCoveredIds(rows, now).has(a.id);
    return [a.id, {
      loginHealth: s.loginHealthOf(a, now), attention: s.needsAttention(a, now), unchecked: s.loginUnchecked(a, now),
      inUse: s.loginInUse(a, now), okUnproven: s.loginOkUnproven(a, now), nearQuota: s.isNearQuota(a), usable: s.isUsable(a),
      score: s.poolScore(a), reserved: s.reservedScore(a), reserve: s.reservePercent(a), headroom: s.hasHeadroom(a), peak: s.peakUsage(a),
      resetPassed: s.resetPassed(a, now), unread: s.unreadText(a, now), serverRead: s.serverReadNote(a), longReset: s.longResetAt(a, now),
      hosts: s.sessionHosts(a), name: s.displayName(a), draining: s.isDraining(a), liveDrain: s.liveDrain(a), exhausted: s.quotaExhausted(a, now),
      status: s.accountStatus(a, true, covered, now), statusOff: s.accountStatus(a, false, covered, now), statusNoUsage: s.accountStatus(a, true, covered, now, false),
      rowStatus: s.rowStatus(a, true, names, covered, now), rowStatusOff: s.rowStatus(a, false, names, covered, now),
      usageState: s.usageState(a, names, now), drainBadge: s.drainBadge(a, now), cells: s.usageCells(a),
      age: s.readingAge(a.verification_checked_at, now), score_text: s.scoreText(a),
    }];
  }));
  return `${JSON.stringify(out, null, 1)}\n`;
}

it("keeps the account rules and their wording byte-identical", (t) => {
  // Functions without a clock argument read Date.now(): pin it.
  mock.timers.enable({ apis: ["Date"], now });
  t.after(() => mock.timers.reset());
  const actual = snapshot();
  if (!existsSync(GOLDEN)) writeFileSync(GOLDEN, actual);
  assert.equal(actual, readFileSync(GOLDEN, "utf8"));
});
