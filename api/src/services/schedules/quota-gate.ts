import { eq } from 'drizzle-orm';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { agentSessions } from '../../db/schema.js';
import { isEngine } from '../../util/engine.js';
import type { QuotaRecovery } from '../quota-observation.js';
import { quotaRecoveryGate, type QuotaGate } from '../quota-pool.js';
import { quotaSwitchWatchdog } from '../watchdog-lifecycle.js';

type ScheduleQuota = Omit<QuotaRecovery, 'window'> & { window: string | null; switchSince?: string | null };

/** A watchdog owns its quota recovery. A persistent wake can also carry one directly on its run. */
export function scheduleQuota(
  watchdog: StateRow<'agentWatchdogs'> | null | undefined,
  recorded: QuotaRecovery | null | undefined,
): ScheduleQuota | null | undefined {
  if (!watchdog?.quotaAccountId) return recorded;
  return {
    account_id: watchdog.quotaAccountId,
    window: watchdog.quotaWindow,
    reset_at: watchdog.quotaResetAt,
    native_session_id: watchdog.nativeSessionId,
    attempts: watchdog.quotaAttempts,
    attempt_at: watchdog.quotaAttemptAt,
    stop_id: watchdog.quotaStopId ?? recorded?.stop_id,
    switchSince: quotaSwitchWatchdog(watchdog) ? watchdog.createdAt : null,
  };
}

export async function scheduleQuotaGate(
  db: PersistenceTransaction,
  target: StateRow<'agentBusAddresses'> | undefined,
  quota: ScheduleQuota,
  phase: 'queue' | 'delivery',
  now: number,
): Promise<QuotaGate> {
  if (!target) return { stop: 'quota_native_session_changed' };
  if (!isEngine(target.engine)) return { stop: 'quota_policy_disabled' };
  const owner = ownerRuntimeFor(db);
  const sessionId = target.currentSessionId;
  const session = !sessionId ? undefined
    : owner ? owner.state.snapshot().sessions.get(sessionId)
    : (await db.select({
        hostId: agentSessions.hostId, providerSessionId: agentSessions.providerSessionId,
        providerAccountId: agentSessions.providerAccountId, endedAt: agentSessions.endedAt,
      }).from(agentSessions).where(eq(agentSessions.id, sessionId)).limit(1))[0];
  return quotaRecoveryGate(db, {
    engine: target.engine, target, session, now,
    scope: session && !session.endedAt ? { hostId: session.hostId, leaseId: session.providerSessionId ?? null } : null,
    override: !!quota.stop_id,
    switchSince: quota.switchSince,
    // Queueing reserves one attempt. Recheck the live account and native session when offering
    // or accepting that same message, without applying the backoff for the next attempt.
    quota: phase === 'delivery' ? { ...quota, attempts: 0, attempt_at: null } : quota,
  });
}
