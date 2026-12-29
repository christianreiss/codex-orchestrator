/** The completion gate (D7): typed blockers, empty when the plan may complete. */
import type { z } from 'zod';
import { planErrors, type ComplaintRow, type DecisionRow, type LedgerRow, type PlanActor, type PlanHead, type StepRow, type planCompleteInput } from './contract.js';
import { isTerminal } from './steps.js';
import { openLedger } from './ledger.js';
import { actorFor, assertRevision, loadOpenPlan, planAck, requireCoordinator, resolveToken, type PlanCaller, type PlanWork } from './owner.js';
import { stageJournal } from './journal.js';
import { reconcileServerRefs } from './auto-ledger.js';
import { frozenView, liveView, planSummary } from './store.js';
import type { PlanDeps } from './structure.js';
import { stageProjectChangelogEntry } from '../project-changelog.js';
import { isTruthyFlagValue } from '../settings.js';
import { PROJECT_CHANGELOG_ENABLED_FLAG } from '../project-changelog-flags.js';

export interface PlanBlockers {
  steps: { step_key: string; status: string }[];
  complaints: { complaint_key: string; step_key: string }[];
  decisions: { decision_key: string; state: 'open' | 'asked' }[];
  criteria: { id: string }[];
  ledger: { id: string; kind: string; locator: string; state: 'active' | 'removed' }[];
}

export function planBlockers(input: {
  plan: Pick<PlanHead, 'target'>;
  steps: readonly StepRow[];
  complaints: readonly ComplaintRow[];
  decisions: readonly DecisionRow[];
  ledger: readonly LedgerRow[];
}): PlanBlockers {
  const stepKey = new Map(input.steps.map((step) => [step.id, step.stepKey]));
  const criteria = ((input.plan.target as { criteria?: Array<{ id: string; assessment?: { evidence?: string } }> }).criteria ?? []);
  return {
    // A dropped step without a reason never exists: dropping requires one.
    steps: input.steps.filter((step) => !isTerminal(step.status)).map((step) => ({ step_key: step.stepKey, status: step.status })),
    complaints: input.complaints
      .filter((complaint) => complaint.state === 'open')
      .map((complaint) => ({ complaint_key: complaint.complaintKey, step_key: stepKey.get(complaint.stepId) ?? '' })),
    decisions: input.decisions
      .filter((decision) => decision.state === 'open' || decision.state === 'asked')
      .map((decision) => ({ decision_key: decision.decisionKey, state: decision.state as 'open' | 'asked' })),
    criteria: criteria.filter((criterion) => !criterion.assessment?.evidence).map((criterion) => ({ id: criterion.id })),
    ledger: openLedger(input.ledger).map((entry) => ({ id: entry.id, kind: entry.kind, locator: entry.locator, state: entry.state as 'active' | 'removed' })),
  };
}

export function hasBlockers(blockers: PlanBlockers): boolean {
  return Object.values(blockers).some((list) => list.length > 0);
}

/** How each kind of blocker is cleared, in the order of `PlanBlockers`. */
const CLEAR_BLOCKER: Record<keyof PlanBlockers, string> = {
  steps: 'steps: plan_step claim or handoff, update status review with result (or claim with status review and result), then plan_review accept, each for several steps at once with steps; or drop a pending step (update status dropped).',
  complaints: 'complaints: plan_complaint resolve or reject.',
  decisions: 'decisions: plan_decision decide, record_answer or withdraw (an asked one settles through its question).',
  criteria: 'criteria: plan_update criteria_assess [{id, met, evidence}] with the plan expected_revision (it bumps the revision).',
  ledger: 'ledger: plan_ledger mark_removed, then verify with evidence, or keep with a reason_class; each with the entry expected_revision (plan_get section ledger, state open, compact true).',
};

/** The `next_step` of a `plan_incomplete` refusal: one line per kind that blocks. */
export function clearBlockersHint(blockers: PlanBlockers): string {
  return (Object.keys(CLEAR_BLOCKER) as Array<keyof PlanBlockers>)
    .filter((kind) => blockers[kind].length > 0)
    .map((kind) => CLEAR_BLOCKER[kind])
    .join(' ');
}

/**
 * Archive a plan into cold storage (D2) in the caller's command: the `final`
 * revision snapshot gets every step, decision, complaint, hand-off and ledger
 * entry unchanged, then the owned child rows are deleted and the head becomes
 * `completed`. Force-close (operator, P5) reuses it with its leftovers.
 */
export function stagePlanFinal(
  work: PlanWork,
  planId: string,
  actor: PlanActor,
  input: { outcome: string; summary: string; forceClose?: { reason: string; leftovers: string[] } },
): number {
  stageJournal(work, planId, actor, { kind: 'system', text: `plan ${input.forceClose ? 'force-closed' : 'completed'}: ${input.outcome}` });
  const plan = work.get('plans', planId)!;
  const revision = plan.revision + 1;
  const view = liveView(work.ctx.draft, plan);
  const report = {
    outcome: input.outcome,
    summary: input.summary,
    at: work.now,
    by: actor,
    checks: view.steps.reduce(
      (sum, step) => {
        const summary = step.checksSummary as { total?: number; fail?: number; error?: number };
        return { total: sum.total + (summary.total ?? 0), failed: sum.failed + (summary.fail ?? 0) + (summary.error ?? 0) };
      },
      { total: 0, failed: 0 },
    ),
    ...(input.forceClose ? { force_close: input.forceClose } : {}),
  };
  const final = { ...plan, state: 'completed', outcome: input.outcome, revision, completedAt: work.now, coordinatorTokenHash: null, updatedAt: work.now };
  work.cold('planRevisions', {
    planId,
    revision,
    kind: 'final',
    at: work.now,
    actor: actor as unknown as Record<string, unknown>,
    diff: { state: 'completed', outcome: input.outcome },
    snapshot: JSON.stringify(frozenView({ ...view, plan: final }, report)),
  });
  for (const table of ['planHandoffs', 'planComplaints', 'planDecisions', 'planLedgerEntries', 'planSteps'] as const) work.removePlanRows(table, planId);
  work.patch('plans', planId, {
    state: 'completed',
    outcome: input.outcome,
    revision,
    completedAt: work.now,
    coordinatorTokenHash: null,
    ...(input.forceClose ? { forceClose: { by: actor, ...input.forceClose } } : {}),
  });
  return revision;
}

/**
 * A canceled plan (`closing`, set by the operator) completes with outcome
 * `canceled` once its ledger is clear; its steps, decisions, complaints and
 * criteria no longer block, because the work was called off.
 */
export function closingBlockers(blockers: PlanBlockers): PlanBlockers {
  return { steps: [], complaints: [], decisions: [], criteria: [], ledger: blockers.ledger };
}

export function completePlan(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planCompleteInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const role = resolveToken(work, plan, caller, { coordinator_token: args.coordinator_token });
  requireCoordinator(role);
  assertRevision('Plan', args.expected_revision, plan, planSummary(plan));
  if (plan.state === 'draft') throw planErrors.state('draft', 'activate it before completing');
  if (plan.state === 'closing' && args.outcome !== 'canceled') throw planErrors.state('closing', 'the operator canceled it; complete it with outcome canceled');
  // The net under the auto-ledger: server rows that ended without a watched command verify here.
  reconcileServerRefs(work, plan.id);
  const all = planBlockers(liveView(work.ctx.draft, work.get('plans', plan.id)!));
  const blockers = plan.state === 'closing' ? closingBlockers(all) : all;
  if (hasBlockers(blockers)) throw planErrors.incomplete(blockers, clearBlockersHint(blockers));
  const actor = actorFor(caller, role);
  let changelog: 'appended' | 'skipped_no_project' | 'skipped_module_off' | null = null;
  if (args.changelog) {
    if (plan.projectId === null) changelog = 'skipped_no_project';
    else if (!isTruthyFlagValue(work.ctx.snapshot.setting(PROJECT_CHANGELOG_ENABLED_FLAG), true)) changelog = 'skipped_module_off';
    else {
      stageProjectChangelogEntry(work.ctx, { projectId: plan.projectId, title: args.changelog.title, body: args.changelog.body, kind: 'change', tags: ['plan'], hostId: caller.hostId });
      changelog = 'appended';
    }
  }
  const revision = stagePlanFinal(work, plan.id, actor, { outcome: args.outcome, summary: args.summary });
  return planAck(work, plan.id, { kind: 'plan', revision, status: 'completed' }, deps.baseUrl, { outcome: args.outcome, blockers, changelog });
}
