/**
 * Owner-side plan observers, started with the control-plane owner:
 *
 * - the **detach observer**: `plans.coordinator_detached_at` follows the
 *   coordinator's connection. It is set when the coordinator's live session ends
 *   or has no proven transport attachment, and cleared when it is attached again.
 *   `plan_coordinate` lets another address take over five minutes after it was
 *   set (or at once when the session ended), and the console warns from it (C1).
 *   Presence starts empty after an owner restart, so every coordinator is
 *   stamped at boot and cleared as its session reconnects; five minutes is the
 *   reconnect grace.
 * - the **plan event publisher**: every committed change to a plan table
 *   publishes `plan.changed {plan_id, revision, tables}` once per plan, and
 *   `plans.changed` when list membership changes (created, state, archive,
 *   coordinator). This covers every writer: plan tools, console routes, the
 *   auto-ledger inside git, claim and watchdog commands, and this observer.
 */
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import { mutateOwnerState, withOwnerBackgroundScope } from '../../control-plane/state/runtime.js';
import type { OwnerStateChanges, OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ownerPresence, type ConnectionPresence } from '../../control-plane/presence.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { observeOwnerCommands } from '../../control-plane/state/runtime.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { PlanHead } from './contract.js';
import { coordinatorSession } from './module.js';
import { planAutoLedgerObserver } from './auto-ledger.js';
import { dispatchPlanNotices } from './notice-events.js';

const PLAN_TABLES = ['plans', 'planSteps', 'planHandoffs', 'planComplaints', 'planDecisions', 'planLedgerEntries'] as const;
const LIST_FIELDS = ['state', 'outcome', 'archivedAt', 'title', 'coordinatorAddressId', 'coordinatorDetachedAt', 'coordinatorAssignment'] as const;

/** Whether the plan's coordinator is attached right now (live session with a proven transport). */
export function coordinatorAttached(snapshot: OwnerStateSnapshot, presence: Pick<ConnectionPresence, 'hasSession'>, plan: PlanHead): boolean {
  const session = coordinatorSession(snapshot, plan);
  return Boolean(session && !session.endedAt && presence.hasSession(session.id, session.bindingGeneration));
}

/** The plans whose detachment stamp disagrees with the coordinator's connection. */
export function detachDrift(snapshot: OwnerStateSnapshot, presence: Pick<ConnectionPresence, 'hasSession'>): Array<{ id: string; detached: boolean }> {
  const out: Array<{ id: string; detached: boolean }> = [];
  for (const plan of snapshot.table('plans').all() as PlanHead[]) {
    if (plan.state === 'completed' || !plan.coordinatorAddressId) continue;
    const attached = coordinatorAttached(snapshot, presence, plan);
    if (attached && plan.coordinatorDetachedAt) out.push({ id: plan.id, detached: false });
    else if (!attached && !plan.coordinatorDetachedAt) out.push({ id: plan.id, detached: true });
  }
  return out;
}

function publishPlanChanges(snapshot: OwnerStateSnapshot, changes: OwnerStateChanges): void {
  const touched = new Map<string, Set<string>>();
  let membership = false;
  for (const table of PLAN_TABLES) {
    changes.forEach(table, (before, after) => {
      const row = (after ?? before) as { id: string; planId?: string } | undefined;
      if (!row) return;
      const planId = table === 'plans' ? row.id : row.planId;
      if (!planId) return;
      (touched.get(planId) ?? touched.set(planId, new Set()).get(planId)!).add(table);
      if (table === 'plans') {
        const a = before as Record<string, unknown> | undefined, b = after as Record<string, unknown> | undefined;
        if (!a || !b || LIST_FIELDS.some((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]))) membership = true;
      }
    });
  }
  for (const [planId, tables] of touched) {
    const plan = snapshot.table('plans').get(planId) as PlanHead | undefined;
    wsPublisher.publish('plan.changed', { plan_id: planId, revision: plan?.revision ?? null, state: plan?.state ?? null, tables: [...tables] });
  }
  if (membership) wsPublisher.publish('plans.changed', { plan_ids: [...touched.keys()] });
}

/** Start the auto-ledger observer, the detach observer and the plan event publisher on this owner. */
export function trackPlans(owner: OwnerRuntime): () => void {
  const presence = ownerPresence(owner);
  const stopObserver = observeOwnerCommands(owner, planAutoLedgerObserver);
  let pending = false,
    closed = false;
  const reconcile = () => {
    if (pending || closed) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (closed) return;
      const drift = detachDrift(owner.state.snapshot(), presence);
      if (!drift.length) return;
      // A system obligation, never part of the request whose commit triggered it (its scope and proofs).
      void withOwnerBackgroundScope(() => mutateOwnerState(owner, {
        kind: 'plan.coordinator_presence',
        payload: { plans: drift.map((entry) => entry.id) },
        prepare: (ctx) => {
          const view = ctx.draft.view();
          const now = new Date().toISOString();
          for (const entry of drift) {
            const plan = view.table('plans').get(entry.id) as PlanHead | undefined;
            if (!plan || plan.state === 'completed' || !plan.coordinatorAddressId) continue;
            const attached = coordinatorAttached(view, presence, plan);
            if (attached && plan.coordinatorDetachedAt) stageUpdate(ctx, 'plans', plan.id, { coordinatorDetachedAt: null });
            else if (!attached && !plan.coordinatorDetachedAt) stageUpdate(ctx, 'plans', plan.id, { coordinatorDetachedAt: now });
          }
          return null;
        },
      })).catch(() => {
        /* Owner command failures are handled by the executor; the next presence or state change retries. */
      });
    });
  };
  const stopPresence = presence.subscribe(reconcile);
  const stopState = owner.state.subscribe((snapshot, persistence, changes) => {
    if (closed) return;
    const tables = new Set(changes.tables());
    if (persistence === 'durable' && PLAN_TABLES.some((table) => tables.has(table))) {
      publishPlanChanges(snapshot, changes);
      dispatchPlanNotices(owner, snapshot, changes);
    }
    if (tables.has('plans') || tables.has('agentSessions') || tables.has('agentBusAddresses')) reconcile();
  });
  reconcile();
  return () => {
    closed = true;
    stopObserver();
    stopPresence();
    stopState();
  };
}
