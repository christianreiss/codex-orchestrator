/**
 * The console's account words against the server's account codes. The rules
 * (who needs attention, what is near quota, how accounts are pooled and
 * ordered) live once, in `src/services/account-view.ts`; the console's
 * `frontend/src/lib/components/accounts/account-state.ts` imports them and
 * adds the words. The same `GET /admin/accounts` rows go through both, and
 * every server code must map to the console's label through the table
 * documented in docs/interface-api.md › Companion API 2 › Accounts. A word
 * changed on one side only fails here, and so does a rule written into the
 * console again (see the last test).
 *
 * The console module is import-free at runtime; it is loaded through a string
 * path (as frontend-path-coverage.test.ts does) so `tsc` never pulls the
 * frontend's `$lib` types into the api program.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as view from '../../../src/services/account-view.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';
import type { AccountRow, LoginCode, UsageCode, UsageNote } from '../../../src/services/account-view.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const NOW = Date.parse('2026-11-29T08:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

type Row = AccountRow & Record<string, unknown>;
interface Times { label: string; at: string }
interface ConsoleModule {
  accountStatus(a: Row, engineOn: boolean, poolCovered: boolean, now: number, withUsage?: boolean): { tone: string; label: string; signIn: boolean };
  rowStatus(a: Row, engineOn: boolean, hosts: Map<number, string>, poolCovered: boolean, now: number): { login: { tone: string; label: string; signIn: boolean }; usage: { kind: string; label: string; times: Times[] } | null; sessions: number };
  usageCells(a: Row): { short: { label: string | null; used: number | null; reset: string | null } | null; long: { label: string | null; used: number | null; reset: string | null } | null; note: string | null };
  enginePools(rows: Row[]): Array<{ engine: string; pooled: boolean; nearQuota: boolean; best: Row | null; avgShort: number | null; avgWeekly: number | null; usable: Row[]; headroom: Row[]; attention: Row[]; unchecked: Row[]; draining: Row[]; high: Row[] }>;
  serverReadNote(a: Row): string | null;
  unreadText(a: Row, now: number): string;
  resetPassed(a: Row, now: number): boolean;
  poolCoveredIds(rows: Row[]): Set<number>;
  sortAccounts(rows: Row[], now?: number): Row[];
  displayName(a: Row): string;
  isNearQuota(a: Row): boolean;
  readingAge(at: string | null, now: number): string;
  usageLevel(used: number | null | undefined): string;
}
let web: ConsoleModule;
beforeAll(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  web = (await import(join(REPO, 'frontend/src/lib/components/accounts/account-state.ts'))) as ConsoleModule;
});
afterAll(() => vi.useRealTimers());

// --- The documented code ↔ console label tables -----------------------------

const LOGIN_LABEL: Record<LoginCode, string> = {
  removing: 'Removing', rejected: 'Sign-in needed', failed: 'Sign-in failed', paused: 'Paused', engine_off: 'Engine off',
  pending: 'Not verified yet', limit: 'Usage limit reached', in_use: 'Sign-in in use', unchecked: 'Sign-in not checked', unproven: 'Sign-in not recently checked', ok: 'Sign-in OK',
};
/** The row status says "OK" for a proven login (`rowStatus`). */
const ROW_LOGIN_LABEL: Record<LoginCode, string> = { ...LOGIN_LABEL, ok: 'OK' };
/**
 * A planned renewal keeps the code `unchecked` (older apps word it "Sign-in not checked", neutral);
 * the console words it from `renewal` (status-terms `sign_in.renews` / `sign_in.renewal_pending`),
 * which the companion sends as `login.renewal`.
 */
const clock = (iso: string) => new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(Date.parse(iso));
const loginLabel = (table: Record<LoginCode, string>, code: LoginCode, account: Row): string => {
  if (code !== 'unchecked' || !view.renewalPlanned(account, NOW)) return table[code];
  if (view.renewalState(account, NOW) === 'recovering') return 'Repairing sign-in';
  return view.renewalState(account, NOW) === 'scheduled' ? `Renews at ${clock(account.renewal!.due_at)}` : 'Renewal pending';
};
const renewalFailed = (minutes: number): view.RenewalRow => ({ state: 'failed', due_at: at(minutes), failure: { code: 'unverifiable', at: at(minutes + 1), reason: null, attempts: 1 } });
/** The local time a refused account is back (console `backTime`): the clock, with the day from 20 h out. */
const back = (iso: string) => {
  const at = Date.parse(iso);
  return at - NOW < 20 * 3_600_000 ? clock(iso) : `${new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(at)} ${clock(iso)}`;
};
/** Status-terms `account_now`: "In use · N sessions" and "At limit · back {time}" (2026-12-15). */
type UsageLabel = string | ((account: Row, until: string | null) => string);
const USAGE_LABEL: Record<UsageCode, { kind: string; label: UsageLabel; time: string | null }> = {
  active: { kind: 'active', label: (a) => `In use · ${a.sessions.length} ${a.sessions.length === 1 ? 'session' : 'sessions'}`, time: null },
  cooldown_refused: { kind: 'at_limit', label: (_a, until) => `At limit · back ${back(until!)}`, time: 'Back' },
  cooldown_ceiling: { kind: 'cooldown', label: 'Cooldown', time: 'Resets' },
  reserve: { kind: 'reserve', label: 'Reserve', time: 'Resets' },
  draining: { kind: 'draining', label: 'Draining', time: 'Ends' },
  drain_waiting: { kind: 'draining', label: 'Draining', time: 'Back' },
  drain_queued: { kind: 'draining', label: 'Drain queued', time: null },
  drain_done: { kind: 'draining', label: 'Drain done', time: 'Done' },
};
const NOTE_TEXT: Record<UsageNote, string> = {
  unsupported: 'Quota not reported by this provider',
  no_reading: 'Usage unavailable',
  waiting: 'Waiting for usage data',
};
const UNREAD_TEXT = { reset_passed: 'not read since its reset', never_read: 'no reading yet' } as const;
const SERVER_READ_TEXT: Record<string, string> = {
  read_by_server: 'Read by the server from Anthropic after the reset; no session had reported since.',
  no_window: "Not read since the reset: Anthropic's answer carried no current window.",
  access_expired: 'Not read since the reset: its access token has expired, and a usage read never spends the refresh token.',
  no_credentials: 'Not read since the reset: there is no verified sign-in to read it with.',
  rejected: 'Not read since the reset: Anthropic refused its access token.',
  unavailable: 'Not read since the reset: Anthropic did not answer; the server tries again later.',
};
const cellLabel = (cell: view.UsageCell) =>
  cell.kind === 'emulated' ? `Emulated ${cell.hours}h` : cell.kind === 'monthly' ? 'Monthly' : cell.kind === 'period' ? 'Period' : null;
const ageText = (age: ReturnType<typeof view.readingAge>) => (age ? `${age.value} ${age.unit} ago` : '');

// --- Fixtures: every login, usage and drain state, engines and readings -----

let nextId = 1;
function row(patch: Partial<Row> = {}): Row {
  const id = (patch.id as number | undefined) ?? nextId++;
  return {
    id, engine: 'claude', label: `Account ${id}`, state: 'enabled', verification_state: 'verified', verification_reason: null, verification_checked_at: at(-5),
    generation: 1, refresh_state: 'idle', login_health: 'ok', proven: true, proof_gap: null, login_checked_at: at(-5), access_expires_at: at(120), sessions: [],
    usage: { fetched_at: at(-2), stale: false, short_used_percent: 10, short_resets_at: at(100), weekly_used_percent: 20, weekly_resets_at: at(3000) },
    pool: { score: 20, short: 10, weekly: 20, usable: true },
    drain: null, drain_ceiling_percent: 95, quota_policy: { unlimited: false },
    ...patch,
  } as Row;
}
const usage = (short: number | null, weekly: number | null, extra: Partial<AccountRow['usage']> = {}): AccountRow['usage'] => ({
  fetched_at: at(-2), stale: false, short_used_percent: short, short_resets_at: at(100), weekly_used_percent: weekly, weekly_resets_at: at(3000), ...extra,
});
const scored = (short: number | null, weekly: number | null, more: Partial<Row> = {}): Partial<Row> => ({
  usage: usage(short, weekly), pool: { score: short === null && weekly === null ? null : Math.max(short ?? 0, weekly ?? 0), short, weekly, usable: true }, ...more,
});
/** A reading with a quota reserve: the pool score carries it, `used` is the raw figure. */
const reserved = (short: number, weekly: number, reserve: number, more: Partial<Row> = {}): Partial<Row> => ({
  usage: usage(short, weekly), pool: { score: Math.min(100, Math.max(short, weekly) + reserve), used: Math.max(short, weekly), reserve_percent: reserve, short, weekly, usable: true }, ...more,
});
const drain = (patch: Partial<view.DrainRow>): view.DrainRow => ({
  state: 'active', phase: 'open', target_percent: 95, weekly_percent: 71, until: at(4000), ended_at: null, waiting_until: null, ...patch,
});
const session = (host_id: number) => ({ id: `s${host_id}-${nextId++}`, host_id, expires_at: at(5) });

/** Unchecked logins with and without evidence that they work (operator report 2026-11-30). */
function inUseRows(): Row[] {
  const unchecked = (patch: Partial<Row>) => row({ login_health: 'unchecked', proven: false, ...patch });
  const used = [session(3), session(3), session(4), session(4), session(5)];
  return [
    // (a) Private: access token expires in 8 min (inside the proof margin), checked a minute ago, 5 sessions
    unchecked({ label: 'Private', proof_gap: 'access_expired', access_expires_at: at(8), login_checked_at: at(-1), verification_checked_at: at(-1), sessions: used }),
    // (b) expired 10 min ago, the host has not uploaded the renewed login yet
    unchecked({ proof_gap: 'access_expired', access_expires_at: at(-10), login_checked_at: at(-25), verification_checked_at: at(-25), sessions: [session(3)] }),
    // (c) incident 2026-11-29: expired three days ago, nobody on it, its renewal failed
    unchecked({ proof_gap: 'access_expired', access_expires_at: at(-3 * 1440), login_checked_at: at(-3 * 1440 - 60), verification_checked_at: at(-3 * 1440 - 60), renewal: renewalFailed(-3 * 1440 + 10) }),
    // (d) expired 30 min ago, with sessions: past the 20-minute grace, its renewal failed
    unchecked({ proof_gap: 'access_expired', access_expires_at: at(-30), login_checked_at: at(-60), verification_checked_at: at(-60), sessions: [session(3)], renewal: renewalFailed(-20) }),
    // (e) a single Codex account nobody re-proves: check 40 min ago, token valid for days, in use
    unchecked({ engine: 'codex', label: 'ChatGPT', proof_gap: 'check_stale', access_expires_at: at(4 * 1440), login_checked_at: at(-40), verification_checked_at: at(-40), sessions: [session(6)] }),
    // (f) check_stale without sessions
    unchecked({ proof_gap: 'check_stale', access_expires_at: at(4 * 1440), login_checked_at: at(-40), verification_checked_at: at(-40) }),
    // in use, but the check is older than the worker's interval (6 h 15 min)
    unchecked({ proof_gap: 'check_stale', access_expires_at: at(4 * 1440), login_checked_at: at(-7 * 60), verification_checked_at: at(-7 * 60), sessions: [session(3)] }),
    // only the server's runner task on it: no host renews it
    unchecked({ proof_gap: 'access_expired', access_expires_at: at(8), login_checked_at: at(-1), verification_checked_at: at(-1), sessions: [session(0)] }),
    // an OAuth head of unknown expiry (companion rows read no body)
    unchecked({ proof_gap: 'access_expired', access_expires_at: null, login_checked_at: at(-1), verification_checked_at: at(-1), sessions: [session(3)] }),
    // never checked, and an older server without proof_gap
    unchecked({ proof_gap: 'never_checked', login_checked_at: null, verification_checked_at: null, sessions: [session(3)] }),
    unchecked({ proven: undefined, proof_gap: undefined, access_expires_at: at(8), login_checked_at: at(-1), sessions: [session(3)] }),
    // the refresh token itself expired: in use is no evidence then
    row({ login_health: 'rejected', proven: false, proof_gap: 'login_required', refresh_expires_at: at(-5), access_expires_at: at(8), sessions: [session(3)] }),
  ];
}

const fixtures: Row[] = [
  // Logins
  row({ state: 'removing', sessions: [session(3)] }),
  row({ login_health: 'rejected', refresh_state: 'login_required', proven: false, proof_gap: 'login_required' }),
  row({ login_health: 'failed', verification_state: 'failed', verification_reason: 'bad token', proven: false, proof_gap: 'not_verified', pool: { score: 20, usable: false } }),
  row({ state: 'paused', pool: { score: 20, usable: false } }),
  row({ login_health: 'pending', verification_state: 'pending', proven: false, proof_gap: 'not_verified', pool: { score: null, usable: false } }),
  row({ login_health: 'unchecked', proven: false, proof_gap: 'access_expired', access_expires_at: at(-3 * 1440), renewal: renewalFailed(-3 * 1440 + 10) }),
  // A planned renewal (2026-12-15): scheduled, and pending past its time; both neutral.
  row({ login_health: 'unchecked', proven: false, proof_gap: 'access_expired', access_expires_at: at(-5), renewal: { state: 'scheduled', due_at: at(5), failure: null } }),
  row({ login_health: 'unchecked', proven: false, proof_gap: 'access_expired', access_expires_at: at(-40), renewal: { state: 'scheduled', due_at: at(-30), failure: null } }),
  // A refused login a host may still repair (2026-12-29): neutral, never OK, also with sessions on it.
  row({ login_health: 'unchecked', proven: false, proof_gap: 'access_expired', access_expires_at: at(-40), renewal: { state: 'recovering', due_at: at(6), failure: null } }),
  row({ login_health: 'unchecked', proven: false, proof_gap: 'access_expired', access_expires_at: at(-15), login_checked_at: at(-16), verification_checked_at: at(-16), sessions: [session(3)], renewal: { state: 'recovering', due_at: at(6), failure: null } }),
  row({ login_health: 'ok', proven: false, proof_gap: 'check_stale' }),
  row({ login_health: undefined, proven: undefined, access_expires_at: at(-60) }),
  // Sign-in in use (2026-11-30): unchecked, but sessions on a host and a recent check
  ...inUseRows(),
  // Usage
  row({ sessions: [session(3), session(4), session(0)] }),
  row({ quota_exhausted: { until: at(240) }, sessions: [session(3)] }),
  row({ quota_exhausted: { until: at(-10) } }),
  row({ ...scored(97, 40), drain_ceiling_percent: 90 }),
  row({ ...scored(97, 40), drain_ceiling_percent: null }),
  row({ ...scored(88, 99), drain_ceiling_percent: 90, usage: { ...usage(88, 99), weekly_resets_at: at(-5) } }),
  // Quota reserve: at the ceiling only with it added (Reserve), below it, and over it as used (Cooldown)
  row({ ...reserved(40, 75, 20), drain_ceiling_percent: 90, sessions: [session(3)] }),
  row({ ...reserved(40, 50, 20), drain_ceiling_percent: 90 }),
  row({ ...reserved(92, 50, 20), drain_ceiling_percent: 90 }),
  row({ drain: drain({}), ...scored(30, 88) }),
  row({ drain: drain({ phase: 'waiting', waiting_until: at(90), waiting_reason: 'short_window' }) }),
  row({ drain: drain({ phase: 'waiting', waiting_reason: 'no_reading' }) }),
  row({ drain: drain({ phase: 'queued' }) }),
  row({ drain: drain({ state: 'returning', phase: 'returning', ended_at: at(-30) }) }),
  row({ drain: drain({ state: 'ended', phase: 'ended', ended_at: at(-30) }) }),
  // Readings: emulated, stale, no reading, unlimited, unsupported
  row({ quota_snapshot: { short: { source: 'emulated', used_percent: 42.4, limit_seconds: 28800, resets_at: at(200) } } }),
  row({ usage: { ...usage(50, 60), stale: true, fetched_at: '2026-11-27T13:00:00Z' } }),
  row({ ...scored(null, null) }),
  row({ ...scored(null, null), label: 'Claude', email: 'ops@example.test' }),
  row({ ...scored(99, 99), quota_policy: { unlimited: true }, pool: { score: 0, short: null, weekly: null, usable: true } }),
  row({ engine: 'codex', label: 'ChatGPT', usage: { ...usage(null, null), supported: false }, pool: { score: null, usable: true } }),
  row({ engine: 'codex', label: 'ChatGPT 2', ...scored(85, 81) }),
  row({ engine: 'codex', ...scored(91, 96) }),
  // A window past its reset (scored as no reading) and the server's own read after a reset
  row({ usage: { ...usage(40, 86), weekly_resets_at: at(-20) }, pool: { score: 40, short: 40, weekly: null, usable: true } }),
  row({ usage: { ...usage(55, 70), short_resets_at: at(-1), weekly_resets_at: at(-1) }, pool: { score: null, short: null, weekly: null, usable: true } }),
  row({ usage: { ...usage(5, 30), source: 'server_read' } }),
  ...['read', 'no_window', 'access_expired', 'no_credentials', 'rejected', 'unavailable'].map((outcome) =>
    row({ usage: { ...usage(null, null), source: 'statusline', server_read: { outcome, at: at(-3), reason: null } }, pool: { score: null, short: null, weekly: null, usable: true } })),
  // Thresholds: near quota at 80 (and headroom below it)
  row({ ...scored(80, 10) }),
  row({ ...scored(79, 10) }),
  // Grok: monthly, weekly, an unnamed period, none yet, none at all
  ...[
    { used_percent: 40, period: 'monthly', resets_at: at(20_000) },
    { used_percent: 82, period: 'weekly', resets_at: at(5000) },
    { used_percent: 12, period: null, resets_at: null },
  ].map((current_window) => row({ engine: 'grok', label: 'Grok', usage: { fetched_at: at(-1), stale: true, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, checked_at: at(-1), current_window }, pool: { score: null, usable: true } })),
  row({ engine: 'grok', usage: { fetched_at: null, stale: true, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, checked_at: at(-1), current_window: null }, pool: { score: null, usable: true } }),
  row({ engine: 'grok', usage: { fetched_at: null, stale: true, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, current_window: null }, pool: { score: null, usable: true } }),
  // Kimi: windows with month totals, none
  row({ engine: 'kimi', label: 'Kimi Code 2', usage: { fetched_at: at(-3), stale: false, windows: [
    { kind: 'five_hour', used_percent: 33, resets_at: at(60) }, { kind: 'weekly', used_percent: 79, resets_at: at(4000) },
    { kind: 'month_total', used_percent: 12, resets_at: null }, { kind: 'month_code', used_percent: 4, resets_at: null },
  ] }, pool: { score: 79, short: 33, weekly: 79, usable: true } }),
  row({ engine: 'kimi', usage: { fetched_at: null, stale: true, windows: [] }, pool: { score: null, usable: true } }),
];

// Pools of their own: no usable account, a whole pool near quota, one login broken.
const poolSets: Row[][] = [
  fixtures,
  [row({ id: 901, state: 'paused', pool: { score: 10, usable: false } }), row({ id: 902, state: 'paused', pool: { score: 10, usable: false } })],
  [row({ id: 903, ...scored(90, 90) }), row({ id: 904, ...scored(85, 10) })],
  [row({ id: 905, ...scored(90, 90) }), row({ id: 906, ...scored(10, 10), verification_state: 'failed', login_health: 'failed' })],
  [row({ id: 907, ...scored(10, 87) }), row({ id: 908, ...scored(null, null) })],
  [row({ id: 909, ...scored(null, 86), login_health: 'unchecked', proven: false }), row({ id: 910, ...scored(null, 15), label: 'Bay' }), row({ id: 911, ...scored(3, 79) })],
  [row({ id: 920, label: 'Private', usage: { ...usage(55, 86), short_resets_at: at(-1), weekly_resets_at: at(-1) }, pool: { score: null, short: null, weekly: null, usable: true } }), row({ id: 921, label: 'Bay', ...scored(10, 15) })],
  [row({ id: 922, ...scored(null, null) }), row({ id: 923, ...scored(10, 15) }), row({ id: 924, ...scored(20, 30) }), row({ id: 925, usage: { ...usage(55, 86), weekly_resets_at: at(-1) }, pool: { score: 55, short: 55, weekly: null, usable: true } })],
  [row({ id: 926, label: 'Fresh', ...scored(null, null) }), row({ id: 927, label: 'Private', usage: { ...usage(55, 86), weekly_resets_at: at(-1), short_resets_at: at(-1) }, pool: { score: null, short: null, weekly: null, usable: true } }), row({ id: 928, label: 'Bay', ...scored(10, 15) })],
  [row({ id: 913, engine: 'codex', ...scored(91, 96) })],
  // A login in use is not counted in the header; an unchecked one beside it still is.
  [inUseRows()[0]!, row({ id: 929, label: 'Bay', ...scored(10, 15) })],
  [inUseRows()[0]!, inUseRows()[3]!, row({ id: 930, label: 'Cod', ...scored(10, 15) })],
  [inUseRows()[4]!],
  [row({ id: 914, ...scored(80, 10) }), row({ id: 915, ...scored(10, 80) })],
  [row({ id: 916, ...scored(79, 10) }), row({ id: 917, ...scored(10, 80) })],
  // Grok as the server scores it: the billing window is the score, a monthly one no weekly value.
  [row({ id: 918, engine: 'grok', usage: fixtures.find((r) => r.engine === 'grok')!.usage, pool: { score: 40, short: null, weekly: null, usable: true } }), row({ id: 919, engine: 'grok', usage: fixtures.find((r) => r.engine === 'grok')!.usage, pool: { score: 82, short: null, weekly: 82, usable: true } })],
  [row({ id: 912, engine: 'grok', usage: fixtures.find((r) => r.engine === 'grok')!.usage, pool: { score: null, usable: true } })],
];

describe('Sign-in in use (operator report 2026-11-30)', () => {
  const rows = inUseRows();
  const codes = rows.map((r) => view.accountStatus(r, true, NOW, false).code);
  it('reads an unchecked login with sessions and a recent check as in use, never as a warning', () => {
    expect(codes).toEqual(['in_use', 'in_use', 'unchecked', 'unchecked', 'in_use', 'unchecked', 'unchecked', 'unchecked', 'unchecked', 'unchecked', 'unchecked', 'rejected']);
    expect(view.accountStatus(rows[0]!, true, NOW).tone).toBe('neutral');
    // 2026-12-15 (refining D-10): only an expired access token on a login not in use whose renewal
    // failed counts and warns; no renewal, a stale or missing check, an older server's row are neutral.
    const counted = [false, false, true, true, false, false, false, false, false, false, false, false];
    expect(rows.map((r) => view.loginUnchecked(r, NOW))).toEqual(counted);
    expect(rows.map((r) => view.accountStatus(r, true, NOW, false).tone)).toEqual(
      codes.map((code, i) => (code === 'rejected' ? 'danger' : counted[i] ? 'warning' : 'neutral')),
    );
  });
  it('reads a pending login as neutral (D-10)', () => {
    const pending = row({ login_health: 'pending', verification_state: 'pending', proven: false, proof_gap: 'not_verified' });
    expect(view.accountStatus(pending, true, NOW)).toEqual({ code: 'pending', tone: 'neutral', signIn: false });
    expect(view.loginUnchecked(pending, NOW)).toBe(false);
  });
  it('keeps the header OK for a pool whose only unproven login is in use', () => {
    const [pool] = view.enginePools([rows[0]!, row({ label: 'Bay', ...scored(10, 15) })], NOW);
    expect(view.poolState(pool!)).toEqual({ code: 'ok', tone: 'ok', count: 0 });
    // Still never the least-used pick: it is not proven.
    expect(pool!.best?.label).toBe('Bay');
  });
  it('bounds the check age by the verification worker interval', async () => {
    const { LOGIN_CHECK_GRACE_MS } = await import('../../../src/services/account-login-health.js');
    // What the accounts route uses: the worker's longest interval plus the grace.
    const maxAgeMs = Number(loadTestEnv().AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS ?? 21600) * 1000 + LOGIN_CHECK_GRACE_MS;
    expect(view.IN_USE_CHECK_MAX_AGE_MS).toBe(maxAgeMs);
    expect((await import(join(REPO, 'frontend/src/lib/components/accounts/account-state.ts'))).IN_USE_CHECK_MAX_AGE_MS).toBe(maxAgeMs);
  });
});

describe('account view parity with the console', () => {
  it('reads every login state as the console does, in both status forms', () => {
    const seen = new Set<string>();
    for (const engineOn of [true, false]) {
      for (const account of fixtures) {
        for (const withUsage of [true, false]) {
          const code = view.accountStatus(account, engineOn, NOW, withUsage);
          const web1 = web.accountStatus(account, engineOn, false, NOW, withUsage);
          expect([loginLabel(LOGIN_LABEL, code.code, account), code.tone, code.signIn], `#${account.id} engineOn=${engineOn} withUsage=${withUsage}`).toEqual([web1.label, web1.tone, web1.signIn]);
          seen.add(code.code);
        }
        const mine = view.rowStatus(account, engineOn, NOW);
        const theirs = web.rowStatus(account, engineOn, new Map(), false, NOW);
        expect([loginLabel(ROW_LOGIN_LABEL, mine.login.code, account), mine.login.tone, mine.login.signIn, mine.sessions], `row #${account.id}`).toEqual([theirs.login.label, theirs.login.tone, theirs.login.signIn, theirs.sessions]);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(LOGIN_LABEL).sort());
  });

  it('reads every usage state as the console does, with the same time', () => {
    const seen = new Set<string>();
    for (const account of fixtures) {
      const mine = view.rowStatus(account, true, NOW).usage;
      const theirs = web.rowStatus(account, true, new Map(), false, NOW).usage;
      if (!mine || !theirs) {
        expect([mine, theirs], `#${account.id}`).toEqual([null, null]);
        continue;
      }
      seen.add(mine.code);
      const expected = USAGE_LABEL[mine.code];
      const label = typeof expected.label === 'function' ? expected.label(account, mine.until) : expected.label;
      expect([expected.kind, label], `#${account.id}`).toEqual([theirs.kind, theirs.label]);
      const time = theirs.times[0];
      expect(time ? [time.label, time.at] : null, `#${account.id} time`).toEqual(mine.until ? [expected.time, mine.until] : null);
      if (mine.code === 'draining' || mine.code === 'drain_waiting' || mine.code === 'drain_queued') expect(mine.target_percent).toBe(account.drain!.target_percent);
    }
    expect([...seen].sort()).toEqual(Object.keys(USAGE_LABEL).sort());
  });

  it('maps every reading to the console usage cells and notes', () => {
    const notes = new Set<string>();
    for (const account of fixtures) {
      const mine = view.usageCells(account);
      const theirs = web.usageCells(account);
      const cell = (c: view.UsageCell | null) => (c ? { label: cellLabel(c), used: c.used, reset: c.reset, ...(c.reserve ? { reserve: c.reserve } : {}) } : null);
      expect({ short: cell(mine.short), long: cell(mine.long), note: mine.note ? NOTE_TEXT[mine.note] : null }, `#${account.id}`).toEqual(theirs);
      if (mine.note) notes.add(mine.note);
      expect(view.isNearQuota(account), `#${account.id} near quota`).toBe(web.isNearQuota(account));
      expect(view.displayName(account)).toBe(web.displayName(account));
      const note = view.serverReadNote(account);
      expect(note === null ? null : SERVER_READ_TEXT[note], `#${account.id} server read`).toBe(web.serverReadNote(account));
      expect(view.resetPassed(account, NOW)).toBe(web.resetPassed(account, NOW));
      expect(UNREAD_TEXT[view.unreadText(account, NOW)]).toBe(web.unreadText(account, NOW));
    }
    expect([...notes].sort()).toEqual(Object.keys(NOTE_TEXT).sort());
  });

  it('judges pools and covered accounts as the console does', () => {
    const codes = new Set<string>();
    for (const rows of poolSets) {
      const mine = view.enginePools(rows, NOW);
      const theirs = web.enginePools(rows);
      expect(mine.map((p) => p.engine)).toEqual(theirs.map((p) => p.engine));
      mine.forEach((pool, i) => {
        const other = theirs[i]!;
        const ids = (list: Row[] | AccountRow[]) => list.map((a) => a.id);
        expect({ pooled: pool.pooled, near: pool.nearQuota, best: pool.best?.id ?? null, short: pool.avgShort, weekly: pool.avgWeekly, usable: ids(pool.usable), headroom: ids(pool.headroom), attention: ids(pool.attention), unchecked: ids(pool.unchecked), draining: ids(pool.draining), high: ids(pool.high) }, pool.engine)
          .toEqual({ pooled: other.pooled, near: other.nearQuota, best: other.best?.id ?? null, short: other.avgShort, weekly: other.avgWeekly, usable: ids(other.usable), headroom: ids(other.headroom), attention: ids(other.attention), unchecked: ids(other.unchecked), draining: ids(other.draining), high: ids(other.high) });
        const state = view.poolState(pool);
        codes.add(state.code);
        expect(ids(pool.unread), `${pool.engine} unread`).toEqual(ids((other as unknown as { unread: Row[] }).unread));
      });
      expect([...view.poolCoveredIds(rows, NOW)].sort()).toEqual([...web.poolCoveredIds(rows)].sort());
    }
    expect([...codes].sort()).toEqual(['logins_attention', 'logins_unchecked', 'near_quota', 'no_usable', 'ok', 'pool_near_quota']);
  });

  it('orders and ranks accounts as the console does', () => {
    expect(view.sortAccounts(fixtures, NOW).map((a) => a.id)).toEqual(web.sortAccounts(fixtures, NOW).map((a) => a.id));
    // By the next long reset (2026-12-10): soonest first, problems in their reset place, unknown last.
    const resets = [
      row({ id: 901, usage: usage(10, 20, { weekly_resets_at: at(5000) }) }),
      row({ id: 902, usage: usage(10, 20, { weekly_resets_at: at(1000) }), login_health: 'failed', verification_state: 'failed', proven: false }),
      row({ id: 903, usage: usage(10, null, { weekly_resets_at: at(200) }) }),
      row({ id: 904, state: 'paused', usage: usage(10, 20, { weekly_resets_at: at(100) }) }),
      row({ id: 905, usage: usage(10, 20, { weekly_resets_at: at(-60) }) }),
      row({ id: 906, quota_policy: { unlimited: true }, usage: usage(10, 20, { weekly_resets_at: at(50) }) }),
      row({ id: 907, engine: 'grok', usage: usage(null, null, { current_window: { used_percent: 5, period: 'weekly', resets_at: at(10) } }) }),
      row({ id: 908, usage: usage(10, 20, { weekly_resets_at: at(2000) }) }),
    ];
    expect(view.sortAccounts(resets, NOW).map((a) => a.id)).toEqual([902, 908, 901, 903, 904, 905, 906, 907]);
    expect(web.sortAccounts(resets, NOW).map((a) => a.id)).toEqual(view.sortAccounts(resets, NOW).map((a) => a.id));
  });

  it('ages readings and colours bars as the console does', () => {
    for (const reading of [null, at(-12), '2026-11-27T13:00:00Z', '2026-11-20T08:00:00Z', at(0), 'not a time'])
      expect(ageText(view.readingAge(reading, NOW))).toBe(web.readingAge(reading, NOW));
    // UsageCell.svelte colours the bar by the shared level, never by numbers of its own.
    const source = readFileSync(join(REPO, 'frontend/src/lib/components/accounts/UsageCell.svelte'), 'utf8');
    expect(source, 'UsageCell.svelte reads the shared level').toMatch(/\busageLevel\(used\)/);
    expect(source, 'UsageCell.svelte has no threshold of its own').not.toMatch(/\bused\s*[<>]=?\s*\d/);
    const levels = [79.9, 80, 94.9, 95, null];
    expect(levels.map(view.usageLevel)).toEqual(['ok', 'warn', 'warn', 'critical', 'none']);
    expect(levels.map(web.usageLevel)).toEqual(levels.map(view.usageLevel));
  });
});

describe('one copy of the rules', () => {
  // The console keeps the names of the shared rules as thin wrappers over `account-view.ts`. A body
  // written into the console again is a second copy of the rule, which this file cannot keep in step.
  const source = readFileSync(join(REPO, 'frontend/src/lib/components/accounts/account-state.ts'), 'utf8');
  const shared = [
    'liveDrain', 'isDraining', 'quotaExhausted', 'peakUsage', 'isNearQuota', 'isUsable', 'poolScore', 'reservedScore', 'resetPassed',
    'hasHeadroom', 'loginHealthOf', 'needsAttention', 'loginUnchecked', 'loginInUse', 'loginOkUnproven', 'sessionHosts', 'isDefaultLabel',
    'displayName', 'longResetAt', 'sortAccounts', 'poolCoveredIds', 'enginePools',
  ];
  it('imports the server module and declares no body for a shared rule', () => {
    expect(source).toMatch(/import \* as rules from "(?:\.\.\/)+api\/src\/services\/account-view\.ts"/);
    for (const name of shared) {
      expect(source, `${name} is a wrapper`).not.toMatch(new RegExp(`function ${name}\\b`));
      expect(source, `${name} delegates to the rules`).toMatch(new RegExp(`export const ${name} = [^\\n]*(?:\\n[^\\n]*)?rules\\.${name}\\(`));
    }
    for (const name of ['NEAR_QUOTA_PERCENT', 'IN_USE_CHECK_MAX_AGE_MS', 'IN_USE_EXPIRED_GRACE_MS', 'usageLevel'])
      expect(source).toContain(`export const ${name} = rules.${name};`);
  });
  it('exports every shared name the server module exports', () => {
    for (const name of shared) expect(typeof (view as unknown as Record<string, unknown>)[name], name).toBe('function');
  });
});

