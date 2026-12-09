import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import type { Env } from '../env.js';
import { agentSessions } from '../db/schema.js';
import { quotaSnapshot, type QuotaSnapshot, type QuotaWindow } from '../services/quota-observation.js';
import { createQuotaNoticeQueue } from './quota-notice-queue.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import { readFleetEngineState } from '../services/engine-switch.js';
import { isEngine } from '../util/engine.js';
import type { PoolRecommendation } from '../services/account-policy.js';

export function quotaNoticeId(key: string) {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
}
export async function warnQuotaSessions(db: Database, notify: (ids: string[], content: string, key: string) => Promise<unknown>) {
  const engines = await readFleetEngineState(db, { fresh: true });
  const sessions = await db.select().from(agentSessions).where(and(isNull(agentSessions.endedAt), eq(agentSessions.status, 'active')));
  const snapshots = new Map<number, Awaited<ReturnType<typeof quotaSnapshot>>>();
  for (const session of sessions) {
    if (Date.parse(session.heartbeatAt) < Date.now() - 90000 || !session.providerAccountId || !session.agentBusAddressId || !isEngine(session.engine) || !engines[session.engine]) continue;
    if (!snapshots.has(session.providerAccountId)) snapshots.set(session.providerAccountId, await quotaSnapshot(db, session.providerAccountId, session.engine));
    const q = snapshots.get(session.providerAccountId);
    if (!q || q.unlimited || !['enabled', 'paused'].includes(q.account_state)) continue;
    for (const w of q.windows) {
      const threshold = w.kind === 'short' ? q.policy.short_warn_percent : q.policy.long_warn_percent;
      // A usable reset timestamp identifies a period across samples and restarts.
      if (w.status !== 'fresh' || !w.resets_at || threshold === null || w.used_percent < threshold) continue;
      const level = w.used_percent >= 100 ? 'limit' : 'warning';
      const id = quotaNoticeId([session.agentBusAddressId, q.account_id, w.kind, w.resets_at, level, ...(w.source === 'emulated' ? [w.action] : [])].join(':'));
      const content = quotaNoticeContent(q, w);
      await notify([session.agentBusAddressId], content, id);
    }
  }
}
/**
 * A warning about a drained account asks nothing of the agent: the account is
 * high on purpose (a session moved onto it learns of the drain from ACCOUNT/1).
 * The limit notice still goes out.
 */
export function quotaNoticeSkipped(level: 'warning' | 'limit', pool: PoolRecommendation | null | undefined): boolean {
  return level === 'warning' && pool?.drain_target_percent !== undefined;
}
export function quotaNoticeContent(q: NonNullable<QuotaSnapshot>, w: QuotaWindow, pool?: PoolRecommendation | null) {
  const level = w.used_percent >= 100 ? 'limit' : 'warning';
  // In a pool, the account's limit is not the agent's limit: name the other
  // accounts and only advise pausing when the whole pool is exhausted.
  if (pool && pool.action !== 'pause') {
    const advice = w.source === 'emulated' && w.action === 'hard_stop'
      ? "This account's local budget blocks new managed work; switch accounts to continue."
      : "Do not stop working because of this account's quota.";
    return `QUOTA/1 ${level}: ${q.engine} account ${q.account_label}; ${w.source === 'emulated' ? 'emulated ' : ''}${w.kind} window ${Math.round(w.used_percent * 10) / 10}% used. Reset ${w.resets_at}; observed ${w.observed_at}. ${pool.message} ${advice} Use account_status for the pool and quota_get for current policy.`;
  }
  const recommendation = w.source === 'emulated'
    ? w.action === 'suggest_ignore' ? 'Continue working; ignore this local budget recommendation.'
      : w.action === 'hard_stop' ? 'Finish the current turn; new managed work is blocked until reset.'
      : 'Pause before more work until the reset.'
    : 'Save a continuation checkpoint and assess remaining work before more delegation.';
  return `QUOTA/1 ${level}: ${q.engine} account ${q.account_label}; ${w.source === 'emulated' ? 'emulated ' : ''}${w.kind} window ${Math.round(w.used_percent * 10) / 10}% used. Reset ${w.resets_at}; observed ${w.observed_at}. ${recommendation} This notice does not pause work. Use quota_get for current policy.`;
}

export function startQuotaWorker(app: FastifyInstance, db: Database, _env: Env, _keyring: Keyring) {
  const worker = createQuotaNoticeQueue(requireOwnerRuntime(db), requireOwnerMaintenanceCommands(db),
    error => app.log.warn({ err: error }, 'owner quota notice failed'));
  app.addHook('onClose', () => worker.close());
}
