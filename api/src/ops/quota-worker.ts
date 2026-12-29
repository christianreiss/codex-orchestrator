import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import type { Env } from '../env.js';
import { type QuotaSnapshot, type QuotaWindow } from '../services/quota-observation.js';
import { createQuotaNoticeQueue } from './quota-notice-queue.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import type { PoolRecommendation } from '../services/account-policy.js';
import { sha256Hex } from '../security/hash.js';

export function quotaNoticeId(key: string) {
  const h = sha256Hex(key);
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
}
/**
 * A warning about a drained account asks nothing of the agent: the account is
 * high on purpose (a session moved onto it learns of the drain from ACCOUNT/1).
 * The limit notice still goes out.
 */
export function quotaNoticeSkipped(level: 'warning' | 'limit', pool: PoolRecommendation | null | undefined): boolean {
  return level === 'warning' && pool?.drain_target_percent !== undefined;
}
/**
 * The text of a QUOTA/1 notice. In a pool it carries the pool's recommendation
 * (`AccountSwitchService.sessionPoolView`, the same as quota_get) whatever its
 * action: also when pausing is right, the agent reads why no other account can
 * take the session. Without one (a single account) it advises on this account alone.
 */
export function quotaNoticeContent(q: NonNullable<QuotaSnapshot>, w: QuotaWindow, pool?: PoolRecommendation | null) {
  const level = w.used_percent >= 100 ? 'limit' : 'warning';
  const head = `QUOTA/1 ${level}: ${q.engine} account ${q.account_label}; ${w.source === 'emulated' ? 'emulated ' : ''}${w.kind} window ${Math.round(w.used_percent * 10) / 10}% used. Reset ${w.resets_at}; observed ${w.observed_at}.${pool ? ` ${pool.message}` : ''}`;
  // In a pool, the account's limit is not the agent's limit, unless the session cannot leave the account:
  // `continue` naming an account is a session without live switching (`poolRecommendation`).
  if (pool && pool.action !== 'pause') {
    const advice = w.source === 'emulated' && w.action === 'hard_stop'
      ? "This account's local budget blocks new managed work; switch accounts to continue."
      : pool.action === 'continue' && pool.account_id !== null
        ? 'This session keeps its account until then, so save a continuation checkpoint.'
        : "Do not stop working because of this account's quota.";
    return `${head} ${advice} Use account_status for the pool and quota_get for current policy.`;
  }
  const recommendation = w.source === 'emulated'
    ? w.action === 'suggest_ignore' ? 'Continue working; ignore this local budget recommendation.'
      : w.action === 'hard_stop' ? 'Finish the current turn; new managed work is blocked until reset.'
      : 'Pause before more work until the reset.'
    : 'Save a continuation checkpoint and assess remaining work before more delegation.';
  return `${head} ${recommendation} This notice does not pause work. Use ${pool ? 'account_status for the pool and ' : ''}quota_get for current policy.`;
}

export function startQuotaWorker(app: FastifyInstance, db: Database, _env: Env, _keyring: Keyring) {
  const worker = createQuotaNoticeQueue(requireOwnerRuntime(db), requireOwnerMaintenanceCommands(db),
    error => app.log.warn({ err: error }, 'owner quota notice failed'));
  app.addHook('onClose', () => worker.close());
}
