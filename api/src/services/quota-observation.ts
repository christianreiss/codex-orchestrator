import { readEmulation, emulationObservation, emulatedWindow } from './quota-emulation.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { and, desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { providerAccounts, chatgptUsageSnapshots, claudeUsageSnapshots, grokUsageSnapshots, kimiUsageSnapshots, quotaEmulationStates } from '../db/schema.js';
import { isEngine, type Engine } from '../util/engine.js';
import { readQuotaPolicy } from './quota-policy.js';
import { readEffectiveReserve } from './account-drain/store.js';
import { reservedScore } from './account-selection.js';

export interface QuotaRecovery {
  account_id: number; window: 'short' | 'long'; native_session_id: string;
  reset_at: string | null; attempts: number; attempt_at: string | null;
  /** An operator resumed this stop (agent_quota_stops): the auto-resume switches do not apply. */
  stop_id?: string | null;
}
/**
 * Whether a quota recovery may wait for and resume after a reset. `override`
 * is an operator's explicit resume of one stopped session (services/quota-stops.ts):
 * it passes the auto-resume switches only; an unlimited account still never
 * gets a quota recovery.
 */
export async function quotaRecoveryAllowed(db: Pick<Database, 'select'>, engine: Engine, accountId: number, window: string | null, override = false) {
  const { effective: p } = await readQuotaPolicy(db, engine, accountId);
  return !p.unlimited && (override || (window === 'short' ? p.short_auto_resume : p.long_auto_resume));
}
export interface QuotaWindow {
  kind: 'short' | 'long'; used_percent: number; limit_seconds: number | null;
  resets_at: string | null; observed_at: string; source: string;
  status: 'fresh' | 'stale';
  action?: 'suggest_pause' | 'suggest_ignore' | 'hard_stop';
  started_at?: string | null;
  budget_weekly_percent?: number;
  consumed_weekly_percent?: number;
}
function latestReading<T extends { id: number }>(rows: readonly T[]): T | undefined {
  let latest: T | undefined;
  for (const row of rows) if (!latest || row.id > latest.id) latest = row;
  return latest;
}
export type QuotaSnapshot = Awaited<ReturnType<typeof quotaSnapshot>>;
export async function quotaSnapshot(db: Pick<Database, 'select'>, accountId: number, engine: Engine, now = Date.now()) {
  const owner = ownerRuntimeFor(db);
  owner?.assertOwner();
  const state = owner?.state.snapshot();
  const account = state ? state.table('providerAccounts').get(accountId) : (await db.select().from(providerAccounts).where(and(eq(providerAccounts.id, accountId), eq(providerAccounts.engine, engine))))[0];
  if (!account || account.engine !== engine || account.mergedIntoAccountId || !isEngine(account.engine)) return null;
  const policy = await readQuotaPolicy(db, engine, accountId);
  const windows: QuotaWindow[] = [];
  let latest: object | undefined;
  const add = (kind: 'short' | 'long', used: number | null | undefined, reset: string | null | undefined, seconds: number | null, observed: string | undefined, source: string, failed = false) => {
    if (typeof used !== 'number' || !Number.isFinite(used) || !observed) return;
    const resetAt = reset && Number.isFinite(Date.parse(reset)) ? reset : null;
    const fresh = !failed && Number.isFinite(Date.parse(observed)) && now - Date.parse(observed) <= 600000 && Date.parse(observed) <= now + 30000 && (!resetAt || Date.parse(resetAt) > now);
    windows.push({ kind, used_percent: used, limit_seconds: seconds, resets_at: resetAt, observed_at: observed, source, status: fresh ? 'fresh' : 'stale' });
  };
  if (engine === 'codex') {
    // Include failed refreshes: an older successful row must not hide an outage.
    const r = state ? latestReading(state.table('chatgptUsageSnapshots').by('accountId', accountId)) : (await db.select().from(chatgptUsageSnapshots).where(eq(chatgptUsageSnapshots.accountId, accountId)).orderBy(desc(chatgptUsageSnapshots.id)).limit(1))[0];
    latest = r;
    for (const [used, reset, seconds] of [[r?.primaryUsedPercent, r?.primaryResetAt, r?.primaryLimitSeconds], [r?.secondaryUsedPercent, r?.secondaryResetAt, r?.secondaryLimitSeconds]] as const) {
      if (typeof seconds === 'number' && seconds > 0) add(seconds < 86400 ? 'short' : 'long', used, reset, seconds, r?.fetchedAt, 'chatgpt_usage', r?.status !== 'ok');
    }
  } else if (engine === 'claude') {
    const r = state ? latestReading(state.table('claudeUsageSnapshots').by('accountId', accountId)) : (await db.select().from(claudeUsageSnapshots).where(eq(claudeUsageSnapshots.accountId, accountId)).orderBy(desc(claudeUsageSnapshots.id)).limit(1))[0];
    latest = r;
    // A reading the server took itself after a reset (claude-usage-read.ts) is not a statusline report.
    const source = r?.source === 'server_read' ? 'claude_server_read' : 'claude_statusline';
    add('short', r?.fiveHourUsedPercent, r?.fiveHourResetsAt, 18000, r?.fetchedAt, source);
    add('long', r?.sevenDayUsedPercent, r?.sevenDayResetsAt, 604800, r?.fetchedAt, source);
  } else if (engine === 'kimi') {
    const r = state ? state.table('kimiUsageSnapshots').get(accountId) : (await db.select().from(kimiUsageSnapshots).where(eq(kimiUsageSnapshots.accountId, accountId)).limit(1))[0];
    latest = r;
    add('short', r?.fiveHourUsedPercent, r?.fiveHourResetsAt, 18000, r?.fetchedAt ?? undefined, 'kimi_usage', !!r?.errorCode);
    add('long', r?.weeklyUsedPercent, r?.weeklyResetsAt, 604800, r?.fetchedAt ?? undefined, 'kimi_usage', !!r?.errorCode);
  } else {
    const r = state ? state.table('grokUsageSnapshots').get(accountId) : (await db.select().from(grokUsageSnapshots).where(eq(grokUsageSnapshots.accountId, accountId)).limit(1))[0];
    latest = r;
    if (r?.periodType === 'weekly' || r?.periodType === 'monthly') add('long', r.usedPercent, r.periodResetsAt, r.periodType === 'weekly' ? 604800 : null, r.fetchedAt ?? undefined, 'grok_subscription', !!r.errorCode);
  }
  const emulation = await readEmulation(db, engine);
  if (emulation.enabled && !policy.effective.unlimited && !windows.some(w => w.kind === 'short')) {
    const row = state ? state.table('quotaEmulationStates').get(accountId) : (await db.select().from(quotaEmulationStates).where(eq(quotaEmulationStates.accountId, accountId)))[0];
    const w = emulatedWindow(row, emulation, latest ? emulationObservation(engine, latest) : null, now);
    if (w) windows.push(w);
  }
  const short = windows.find(w => w.kind === 'short') ?? null;
  const emulation_status = !emulation.enabled ? 'off' : policy.effective.unlimited ? 'unlimited' : short?.source === 'emulated' ? short.status : short ? 'native' : 'unavailable';
  return { emulation, emulation_status, account_id: account.id, account_label: account.label, account_state: account.state, engine,
    unlimited: policy.effective.unlimited, policy: policy.effective,
    // Quota reserve (0-50): points kept for the operator; the fleet treats the account as that much fuller.
    // 0 while an overdrive drain suspends it.
    reserve_percent: policy.effective.unlimited ? 0 : await readEffectiveReserve(db, accountId, account.reservePercent),
    status: policy.effective.unlimited ? 'unlimited' : !windows.length ? 'unavailable' : windows.some(w => w.status === 'stale') ? 'stale' : 'fresh',
    windows, short: windows.find(w => w.kind === 'short') ?? null, long: windows.find(w => w.kind === 'long') ?? null,
    server_time: new Date(now).toISOString(),
  };
}

/** A provider error proves interruption; quota observations determine its scope. */
export function quotaInterruption(snapshot: QuotaSnapshot, explicit: boolean, retry?: string, now = Date.now()) {
  if (!snapshot || snapshot.unlimited || snapshot.account_state !== 'enabled') return null;
  const blocked = snapshot.windows.filter(w => w.source !== 'emulated' && w.used_percent >= 100 && w.status === 'fresh');
  if (!explicit && !blocked.length) return null;
  const window = blocked.find(w => w.kind === 'long') ?? blocked[0];
  // Without scope evidence do not guess that a weekly interruption is a short one.
  if (!window) return null;
  const enabled = window.kind === 'short' ? snapshot.policy.short_auto_resume : snapshot.policy.long_auto_resume;
  const times = [...blocked.map(w => Date.parse(w.resets_at ?? '')), Date.parse(retry ?? '')].filter(Number.isFinite);
  const reset = times.length ? Math.max(...times) : null;
  return { kind: window.kind, enabled, reset_at: reset === null ? null : new Date(reset).toISOString(),
    retry_at: new Date(Math.max(now, reset ?? now) + 60000).toISOString() };
}

export function quotaResumeGate(snapshot: QuotaSnapshot, kind: string | null, resetAt: string | null, attempts: number, attemptAt: string | null, now: number, override = false) {
  if (!snapshot || snapshot.unlimited || snapshot.account_state !== 'enabled') return { stop: 'quota_policy_disabled' };
  if (!override && !(kind === 'short' ? snapshot.policy.short_auto_resume : snapshot.policy.long_auto_resume)) return { stop: 'quota_auto_resume_disabled' };
  // With the quota reserve added (`reservedScore`): a resume never spends the operator's reserve.
  const reserve = snapshot.reserve_percent ?? 0;
  const blockers = snapshot.windows.filter(w => (w.source !== 'emulated' || w.action === 'hard_stop') && (reservedScore(w.used_percent, reserve) ?? 0) >= 100 && (w.status === 'fresh' || Date.parse(w.resets_at ?? '') > now));
  if (!override && blockers.some(w => w.kind === 'long' && !snapshot.policy.long_auto_resume)) return { stop: 'long_quota_limit' };
  const resets = [resetAt, ...blockers.map(w => w.resets_at)].map(v => Date.parse(v ?? '')).filter(Number.isFinite);
  const due = resets.length ? Math.max(...resets) + 60000 : 0;
  if (due > now) return { wait_until: new Date(due).toISOString() };
  return quotaAttemptGate(attempts, attemptAt, now);
}

/** The attempt budget of one quota recovery: four resumes, spaced 5, 15 and 30 minutes apart. */
export function quotaAttemptGate(attempts: number, attemptAt: string | null, now: number) {
  if (attempts >= 4) return { stop: 'quota_resume_attempts_exhausted' };
  if (attemptAt) {
    const retry = Date.parse(attemptAt) + [300, 900, 1800][Math.max(0, Math.min(attempts - 1, 2))]! * 1000;
    if (retry > now) return { wait_until: new Date(retry).toISOString() };
  }
  return { ready: true };
}
