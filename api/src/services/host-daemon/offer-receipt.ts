import type { DaemonSettings } from './policy.js';

export function offerDeadline(createdAt: string) {
  return Date.parse(createdAt) + 10 * 60_000;
}

export function offerPending(op: { status: string }) {
  return op.status === 'queued' || op.status === 'offered';
}

export function offerCapacity(settings: DaemonSettings | undefined, usedSlots: number) {
  return {
    used_slots: usedSlots,
    max_slots: settings?.max_parallel ?? null,
    daemon_expires_at: settings?.expires_at ?? null,
  };
}

export function offerReceipt(
  op: { status: string; createdAt: string },
  capacity: ReturnType<typeof offerCapacity> | null,
) {
  const deadline = offerDeadline(op.createdAt);
  let wait = null;
  if (capacity && offerPending(op)) {
    const now = Date.now();
    let stage = op.status === 'offered' ? 'awaiting_acceptance' : 'awaiting_offer';
    const daemonDeadline = capacity.daemon_expires_at ? Date.parse(capacity.daemon_expires_at) : Infinity;
    if (now >= daemonDeadline && daemonDeadline <= deadline) stage = 'daemon_deadline_elapsed';
    else if (now >= deadline) stage = 'offer_deadline_elapsed';
    wait = { stage, ...capacity };
  }
  return { status: op.status, offer_expires_at: new Date(deadline).toISOString(), wait };
}
