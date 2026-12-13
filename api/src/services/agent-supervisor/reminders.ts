import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { Keyring } from '../../security/keyring.js';
import { stageCoordinationNotice } from '../../control-plane/state/coordination-notices.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { SUPERVISOR } from './policy.js';

/** Marks a status reminder on the bus. Coordination mail is never coalesced by key. */
export const SUPERVISOR_REMINDER_KEY = 'supervisor-reminder';
const ACTION =
  'Report current status with agent_work_state; deliver any outstanding result using its original work ID, or with agent_send where a reason above says the work can no longer take a result. Continue only existing authorized work.';

const sent = (ctx: OwnerMutationContext, addressId: string) =>
  ctx.draft
    .view()
    .messages.by('targetAddressId', addressId)
    .filter((m) => m.coalesceKey === SUPERVISOR_REMINDER_KEY && m.status !== 'canceled');

/** Whether this agent was sent a reminder after `since` that has not been withdrawn. */
function supervisorRemindedSince(ctx: OwnerMutationContext, addressId: string, since: string) {
  return sent(ctx, addressId).some((m) => m.createdAt > since);
}

/**
 * Whether a report from this agent answers a reminder: one sent after its last
 * progress, or one still queued. Watchdog progress can overtake a queued
 * reminder without the agent ever having seen it.
 */
export function supervisorReminderOpen(ctx: OwnerMutationContext, addressId: string, progress: string) {
  return sent(ctx, addressId).some((m) => m.status === 'queued' || m.createdAt > progress);
}

/** A status report answers every reminder the receiver has not claimed yet. */
export function stageWithdrawSupervisorReminders(ctx: OwnerMutationContext, addressId: string, now: string) {
  for (const message of sent(ctx, addressId))
    if (message.status === 'queued')
      stageUpdate(ctx, 'agentBusMessages', message.id, {
        status: 'canceled',
        canceledAt: now,
        lastErrorCode: 'supervisor_reminder_answered',
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: now,
      });
}

export type SupervisorRemind = (
  session: StateRow<'agentSessions'>,
  key: string,
  reason: string,
  marked: (staged: boolean) => void,
) => void;

interface Pending {
  session: StateRow<'agentSessions'>;
  reasons: Map<string, string>;
  marked: Array<(staged: boolean) => void>;
}

/**
 * One reconcile pass asks an agent for status at most once: every reason that is
 * due is collected first and sent as a single notice. An agent already reminded
 * within the interval is left alone, and its reasons stay due for the next one.
 */
export function supervisorReminders(ctx: OwnerMutationContext, keyring: Keyring, now: Date) {
  const pending = new Map<string, Pending>();
  const remind: SupervisorRemind = (session, key, reason, marked) => {
    const entry: Pending = pending.get(session.id) ?? { session, reasons: new Map(), marked: [] };
    // The same wait can be due as an accepted-work edge and as an explicit wait.
    if (!entry.reasons.has(key)) entry.reasons.set(key, reason);
    entry.marked.push(marked);
    pending.set(session.id, entry);
  };
  const flush = () => {
    const since = new Date(now.getTime() - SUPERVISOR.reminderSeconds * 1000).toISOString();
    for (const { session, reasons, marked } of pending.values()) {
      if (session.agentBusAddressId && supervisorRemindedSince(ctx, session.agentBusAddressId, since))
        continue;
      const staged = !!stageCoordinationNotice(
        ctx,
        keyring,
        session,
        `SUPERVISOR/1: ${[...reasons.values()].join('. ')}. ${ACTION}`,
        { deliveryClass: 'coordination', coalesceKey: SUPERVISOR_REMINDER_KEY, at: now.toISOString() },
      );
      for (const mark of marked) mark(staged);
    }
    pending.clear();
  };
  return { remind, flush };
}
