/**
 * Coordinator notices (§4.4): what the operator or a question answer did to a
 * plan, told to the plan's coordinator after the commit.
 *
 * The events are read from the committed table changes, so every writer is
 * covered the same way: the console routes, the project question hook (console
 * inbox, agent portal) and the agent tools. A replayed command commits nothing
 * and so sends nothing. `notice_id = plan:<id>:<journal_seq>` (per address, see
 * `planNoticeId`), so a retry collapses into the message already queued.
 */
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import type { OwnerStateChanges, OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { flat } from './brief.js';
import type { PlanHead } from './contract.js';
import { noticePlanAddress, type PlanNotifier } from './notices.js';

export interface PlanNoticeEvent {
  planId: string;
  /** Who is told. Null names the plan's coordinator as of the commit. */
  addressId: string | null;
  line: string;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const actorOf = (value: unknown): { kind?: string; id?: string } => (value && typeof value === 'object' ? (value as { kind?: string; id?: string }) : {});

/** The events a commit holds for the coordinator, in table order. Pure. */
export function planNoticeEvents(snapshot: OwnerStateSnapshot, changes: OwnerStateChanges): PlanNoticeEvent[] {
  const events: PlanNoticeEvent[] = [];
  const coordinatorOf = (planId: string) => (snapshot.table('plans').get(planId) as PlanHead | undefined)?.coordinatorAddressId ?? null;

  changes.forEach('planDecisions', (before, after) => {
    if (!after || (after.state !== 'answered' && after.state !== 'decided')) return;
    if (before && before.state === after.state && same(before.outcome, after.outcome)) return;
    const outcome = (after.outcome ?? {}) as { text?: string; source?: string; by?: unknown };
    const by = actorOf(outcome.by);
    if (by.kind === 'agent' && by.id === coordinatorOf(after.planId)) return;
    const text = flat(outcome.text ?? '', 160);
    const line =
      outcome.source === 'console' && before
        ? `the operator overrode decision ${after.decisionKey}: ${text}.`
        : after.state === 'decided'
          ? `decision ${after.decisionKey} was decided by an agent: ${text}.`
          : `decision ${after.decisionKey} was answered: ${text}.`;
    events.push({ planId: after.planId, addressId: null, line });
  });

  changes.forEach('planSteps', (before, after) => {
    const acceptance = after?.acceptance as { independence?: string; verdict?: string; evidence?: string } | null | undefined;
    if (!after || acceptance?.independence !== 'human' || same(before?.acceptance, acceptance)) return;
    const verdict = acceptance.verdict === 'accepted' ? 'accepted' : 'rejected';
    events.push({ planId: after.planId, addressId: null, line: `the operator ${verdict} step ${after.stepKey}: ${flat(acceptance.evidence ?? '', 160)}.` });
  });

  changes.forEach('planComplaints', (before, after) => {
    if (before || !after || actorOf(after.raisedBy).kind !== 'admin') return;
    const step = snapshot.table('planSteps').get(after.stepId);
    events.push({ planId: after.planId, addressId: null, line: `the operator opened complaint ${after.complaintKey}${step ? ` on step ${step.stepKey}` : ''}: ${flat(after.text, 160)}.` });
  });

  changes.forEach('plans', (before, after) => {
    if (!before || !after?.coordinatorAssignment || same(before.coordinatorAssignment, after.coordinatorAssignment)) return;
    if (before.coordinatorAddressId && before.coordinatorAddressId !== after.coordinatorAddressId)
      events.push({ planId: after.id, addressId: before.coordinatorAddressId, line: 'the operator reassigned coordination of this plan to another agent; you no longer coordinate it.' });
    events.push({ planId: after.id, addressId: after.coordinatorAddressId, line: 'the operator assigned coordination of this plan to you.' });
  });
  return events;
}

/** One notice per plan and address: the lines of one commit are joined, so none collapses into another. */
export async function sendPlanNotices(notify: PlanNotifier | undefined, snapshot: OwnerStateSnapshot, events: PlanNoticeEvent[]): Promise<number> {
  const grouped = new Map<string, { plan: PlanHead; addressId: string; lines: string[] }>();
  for (const event of events) {
    const plan = snapshot.table('plans').get(event.planId) as PlanHead | undefined;
    const addressId = event.addressId ?? plan?.coordinatorAddressId ?? null;
    if (!plan || !addressId) continue;
    const entry = grouped.get(`${plan.id}:${addressId}`) ?? grouped.set(`${plan.id}:${addressId}`, { plan, addressId, lines: [] }).get(`${plan.id}:${addressId}`)!;
    entry.lines.push(event.line);
  }
  let sent = 0;
  for (const entry of grouped.values()) if (await noticePlanAddress(notify, snapshot, entry.plan, entry.addressId, entry.lines.join(' '))) sent++;
  return sent;
}

// ── wiring ─────────────────────────────────────────────────────────────────

const notifiers = new Map<object, PlanNotifier>();

/**
 * Registers the bus sender for the owner bound to `handle` (the database
 * handle). Returns the unregister function. Several handles may coexist.
 */
export function registerPlanNotifier(handle: object, notify: PlanNotifier): () => void {
  notifiers.set(handle, notify);
  return () => {
    if (notifiers.get(handle) === notify) notifiers.delete(handle);
  };
}

function notifierOf(owner: OwnerRuntime): PlanNotifier | undefined {
  for (const [handle, notify] of notifiers) {
    try {
      if (ownerRuntimeFor(handle) === owner) return notify;
    } catch {
      /* the handle has no bound owner */
    }
  }
  return undefined;
}

/** Called by the plan observer for every durable commit that touched a plan table. Never throws. */
export function dispatchPlanNotices(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, changes: OwnerStateChanges): void {
  const notify = notifierOf(owner);
  if (!notify) return;
  try {
    const events = planNoticeEvents(snapshot, changes);
    if (events.length) void sendPlanNotices(notify, snapshot, events).catch(() => {});
  } catch {
    /* a notice never undoes a plan write */
  }
}
