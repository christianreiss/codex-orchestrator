/**
 * The operator's plan commands (§4.3): human review, decline, complaints,
 * decision override, coordinator assignment, cancel, force-close and archive.
 * Each runs as one owner command under the principal `admin:<user>` with the
 * route's `request_id`, so a retried console call replays its stored result.
 *
 * Capabilities are enforced by the route inventory (`plans.review` and
 * `plans.manage`); these functions only enforce plan state.
 */
import { z } from 'zod';
import {
  PLAN_OUTCOMES,
  PLAN_RESTING_MS,
  PlanError,
  planErrors,
  REQUEST_ID_RE,
  stepInput,
  type DecisionRow,
  type PlanActor,
  type PlanHead,
  type PlanStanding,
  type StepRow,
} from './contract.js';
import { assertRevision, loadOpenPlan, loadStep, planAck, type PlanWork } from './owner.js';
import { assertMove, isTerminal } from './steps.js';
import { closeHandoffs, stageComplaintOpen } from './step-commands.js';
import { stageJournal } from './journal.js';
import { flat } from './brief.js';
import { liveView } from './store.js';
import { hasBlockers, planBlockers, stagePlanFinal } from './completion.js';
import { openLedger } from './ledger.js';
import { reconcileServerRefs } from './auto-ledger.js';
import type { PlanDeps } from './structure.js';

const requestId = z.string().regex(REQUEST_ID_RE, 'request_id must match ^[A-Za-z0-9._:-]{8,64}$');
const revision = z.number().int().min(1);
const text = (max: number) => z.string().trim().min(1).max(max);
const key = stepInput.shape.key;

export const adminReviewInput = z.object({ request_id: requestId, expected_revision: revision, verdict: z.enum(['accept', 'reject']), evidence: text(4000) }).strict();
export const adminDeclineInput = z.object({ request_id: requestId, expected_revision: revision, reason: text(2000) }).strict();
export const adminComplaintInput = z.object({
  request_id: requestId,
  step: key,
  text: text(4000),
  complaint_key: key.optional(),
  mode: z.enum(['reopen', 'follow_up']).optional(),
  follow_up: stepInput.optional(),
}).strict();
export const adminOverrideInput = z.object({ request_id: requestId, expected_revision: revision, choice_id: z.string().trim().min(1).max(64).optional(), text: text(4000) }).strict();
export const adminAssignInput = z.object({ request_id: requestId, address_id: z.string().uuid(), reason: text(1000).optional() }).strict();
export const adminCancelInput = z.object({ request_id: requestId, reason: text(2000) }).strict();
export const adminForceCloseInput = z.object({
  request_id: requestId,
  reason: text(2000),
  confirm_slug: z.string().trim().min(1).max(64),
  outcome: z.enum(PLAN_OUTCOMES.filter((outcome) => outcome !== 'succeeded') as ['partial', 'failed', 'canceled']).optional(),
}).strict();
export const adminArchiveInput = z.object({ request_id: requestId }).strict();
export const adminStateInput = z.object({ enabled: z.boolean() }).strict();

export interface AdminPlanCaller {
  userId: number;
}

export function adminActor(admin: AdminPlanCaller): PlanActor {
  return { kind: 'admin', id: String(admin.userId) };
}

const stepCurrent = (step: StepRow) => ({ step_key: step.stepKey, status: step.status, revision: step.revision });

/** A step's active hand-offs (both purposes) and its claim end: nobody may write to it any more. */
function fenceStep(work: PlanWork, step: StepRow): Partial<StepRow> {
  closeHandoffs(work, step, 'work');
  closeHandoffs(work, step, 'review');
  return { assigneeAddressId: null, assigneeSessionId: null, assigneeBindingGeneration: null, claimTokenHash: null };
}

/** Operator acceptance or rejection: independence `human`. */
export function adminReview(work: PlanWork, admin: AdminPlanCaller, planRef: string, stepKey: string, args: z.infer<typeof adminReviewInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  const step = loadStep(work, plan, stepKey);
  assertRevision(`Step ${step.stepKey}`, args.expected_revision, step, stepCurrent(step));
  const verdict = args.verdict === 'accept' ? 'accepted' : 'reopened';
  assertMove(step, verdict);
  const actor = adminActor(admin);
  const acceptance = {
    verdict: args.verdict === 'accept' ? 'accepted' : 'rejected',
    independence: 'human',
    reviewer: { kind: 'admin', id: actor.id },
    evidence: args.evidence,
    at: work.now,
  };
  closeHandoffs(work, step, 'review');
  const next = work.patch('planSteps', step.id, { status: verdict, acceptance, revision: step.revision + 1 });
  stageJournal(work, plan.id, actor, { kind: 'status', stepKey: step.stepKey, text: `${step.stepKey} ${acceptance.verdict} (human): ${flat(args.evidence, 200)}` });
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision: next.revision, status: next.status }, deps.baseUrl, { independence: 'human' });
}

/** Any non-terminal step → `declined` (operator only), with its hand-offs and claim ended. */
export function adminDecline(work: PlanWork, admin: AdminPlanCaller, planRef: string, stepKey: string, args: z.infer<typeof adminDeclineInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  const step = loadStep(work, plan, stepKey);
  assertRevision(`Step ${step.stepKey}`, args.expected_revision, step, stepCurrent(step));
  assertMove(step, 'declined');
  const actor = adminActor(admin);
  const next = work.patch('planSteps', step.id, { ...fenceStep(work, step), status: 'declined', dropReason: args.reason, blockedReason: null, revision: step.revision + 1 });
  stageJournal(work, plan.id, actor, { kind: 'status', stepKey: step.stepKey, text: `${step.stepKey} ${step.status} → declined by the operator: ${flat(args.reason, 200)}` });
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision: next.revision, status: next.status }, deps.baseUrl);
}

/** An operator complaint against an accepted (or reviewed) step. */
export function adminComplaint(work: PlanWork, admin: AdminPlanCaller, planRef: string, args: z.infer<typeof adminComplaintInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  const step = loadStep(work, plan, args.step);
  if (step.status !== 'accepted' && step.status !== 'review') throw planErrors.state(step.status, 'an operator complaint targets an accepted or reviewed step');
  const opened = stageComplaintOpen(work, plan, step, adminActor(admin), { text: args.text, key: args.complaint_key, mode: args.mode, followUp: args.follow_up });
  return planAck(work, plan.id, { kind: 'complaint', key: opened.key, revision: 1, status: 'open' }, deps.baseUrl, { plan_revision: opened.planRevision });
}

/**
 * Override a settled decision (agent `decided`, or `answered`). The old outcome
 * moves to `supersedes`; every accepted step the decision blocked gets a system
 * complaint "decision changed" (mode reopen), so the change never silently
 * rewrites finished work (R12). Asked decisions settle through their question.
 */
export function adminOverride(work: PlanWork, admin: AdminPlanCaller, planRef: string, decisionKey: string, args: z.infer<typeof adminOverrideInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  const decision = work.byPlan('planDecisions', plan.id).find((row) => row.decisionKey === decisionKey);
  if (!decision) throw planErrors.notFound('Decision');
  if (decision.state === 'asked') throw planErrors.decisionAsked(decision.questionRef);
  assertRevision(`Decision ${decision.decisionKey}`, args.expected_revision, decision, { decision_key: decision.decisionKey, state: decision.state, revision: decision.revision });
  if (decision.state !== 'decided' && decision.state !== 'answered') throw planErrors.transition(decision.state, 'answered', []);
  const options = decision.options as unknown as Array<{ id: string; label: string }>;
  const choice = args.choice_id ? options.find((option) => option.id === args.choice_id) : undefined;
  if (args.choice_id && !choice) throw planErrors.validation(`choice_id ${args.choice_id} is not one of the options`, 'choice_id');
  const actor = adminActor(admin);
  const outcome = { ...(choice ? { choice_id: choice.id } : {}), text: args.text, by: actor, at: work.now, source: 'console' };
  const next = work.patch('planDecisions', decision.id, { state: 'answered', outcome, supersedes: { ...(decision.outcome as Record<string, unknown>), state: decision.state }, revision: decision.revision + 1 });
  stageJournal(work, plan.id, actor, { kind: 'decision', text: `decision ${decision.decisionKey} overridden by the operator: ${flat(args.text, 200)}` });
  const system: PlanActor = { kind: 'system', id: 'decision-override' };
  const reopened: string[] = [];
  for (const blocked of decision.blocksStepKeys) {
    const step = work.byPlan('planSteps', plan.id).find((row) => row.stepKey === blocked);
    if (step?.status !== 'accepted') continue;
    stageComplaintOpen(work, plan, step, system, { text: `decision ${decision.decisionKey} changed: ${flat(args.text, 600)}`, mode: 'reopen' });
    reopened.push(step.stepKey);
  }
  return planAck(work, plan.id, { kind: 'decision', key: decision.decisionKey, revision: next.revision, status: 'answered' }, deps.baseUrl, { reopened });
}

/**
 * Assign recovery coordination to an agent address. Coordination moves to that
 * address at once without a token (the previous coordinator token stops
 * working); the assigned agent takes it with plan_coordinate, which consumes
 * the assignment. Hand-offs are revoked here, because the assignee's take-over
 * is a same-address rotation that keeps them.
 */
export function adminAssignCoordinator(work: PlanWork, admin: AdminPlanCaller, planRef: string, args: z.infer<typeof adminAssignInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  const address = work.ctx.draft.table('agentBusAddresses').get(args.address_id.toLowerCase());
  if (!address || !address.enabled || address.archivedAt) throw new PlanError(404, 'plan_address_not_found', 'No enabled agent address with that id.');
  let revoked = 0;
  for (const handoff of work.byPlan('planHandoffs', plan.id)) {
    if (handoff.state !== 'active') continue;
    work.patch('planHandoffs', handoff.id, { state: 'revoked' });
    revoked++;
  }
  const actor = adminActor(admin);
  const session = address.currentSessionId ? work.ctx.draft.table('agentSessions').get(address.currentSessionId) : undefined;
  work.patch('plans', plan.id, {
    coordinatorAddressId: address.id,
    coordinatorSessionId: session?.id ?? null,
    coordinatorBindingGeneration: session ? address.bindingGeneration : null,
    coordinatorTokenHash: null,
    coordinatorDetachedAt: null,
    coordinatorAssignment: { address_id: address.id, by: actor, at: work.now, ...(args.reason ? { reason: args.reason } : {}), previous_address_id: plan.coordinatorAddressId },
  });
  stageJournal(work, plan.id, actor, {
    kind: 'coordinator',
    text: `operator assigned coordination to agent ${address.id} (was ${plan.coordinatorAddressId ?? 'nobody'}; ${revoked} hand-offs revoked)${args.reason ? `: ${flat(args.reason, 300)}` : ''}`,
  });
  return planAck(work, plan.id, { kind: 'coordinator', revision: plan.coordinatorGeneration }, deps.baseUrl, { assigned_address_id: address.id, handoffs_revoked: revoked });
}

/**
 * Cancel: no new work starts (`closing`, outcome `canceled`); the ledger gate
 * still applies. A plan whose ledger is already clear completes in the same
 * command; otherwise its coordinator completes it with outcome `canceled` once
 * the ledger is cleared, or the operator force-closes it.
 */
export function adminCancel(work: PlanWork, admin: AdminPlanCaller, planRef: string, args: z.infer<typeof adminCancelInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  if (plan.state === 'closing') throw planErrors.state('closing', 'it is already canceled');
  const actor = adminActor(admin);
  reconcileServerRefs(work, plan.id);
  work.patch('plans', plan.id, { state: 'closing', outcome: 'canceled' });
  stageJournal(work, plan.id, actor, { kind: 'system', text: `plan canceled by the operator: ${flat(args.reason, 400)}` });
  const ledger = openLedger(work.byPlan('planLedgerEntries', plan.id));
  if (!ledger.length) {
    const revision = stagePlanFinal(work, plan.id, actor, { outcome: 'canceled', summary: `Canceled by the operator: ${args.reason}` });
    return planAck(work, plan.id, { kind: 'plan', revision, status: 'completed' }, deps.baseUrl, { outcome: 'canceled', completed: true, open_ledger: [] });
  }
  return planAck(work, plan.id, { kind: 'plan', revision: plan.revision, status: 'closing' }, deps.baseUrl, {
    outcome: 'canceled',
    completed: false,
    open_ledger: ledger.map((entry) => ({ id: entry.id, kind: entry.kind, locator: entry.locator, state: entry.state })),
  });
}

/** Force-close: archive now, with the reason and every uncleared ledger entry recorded as left behind. */
export function adminForceClose(work: PlanWork, admin: AdminPlanCaller, planRef: string, args: z.infer<typeof adminForceCloseInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, planRef);
  if (args.confirm_slug !== plan.slug)
    throw new PlanError(422, 'plan_confirm_mismatch', 'Type the plan slug to confirm force-closing it.', { field_errors: [{ field: 'confirm_slug', reason: 'mismatch', message: 'does not match the plan slug' }] });
  reconcileServerRefs(work, plan.id);
  const leftovers = openLedger(work.byPlan('planLedgerEntries', plan.id)).map((entry) => entry.id);
  const blockers = planBlockers(liveView(work.ctx.draft, work.get('plans', plan.id)!));
  const outcome = args.outcome ?? (plan.state === 'closing' && plan.outcome ? plan.outcome : 'canceled');
  const actor = adminActor(admin);
  const revision = stagePlanFinal(work, plan.id, actor, { outcome, summary: `Force-closed by the operator: ${args.reason}`, forceClose: { reason: args.reason, leftovers } });
  return planAck(work, plan.id, { kind: 'plan', revision, status: 'completed' }, deps.baseUrl, { outcome, leftovers, blockers: hasBlockers(blockers) ? blockers : null });
}

/** Archive hides a completed plan from default lists; nothing else changes. */
export function adminArchive(work: PlanWork, admin: AdminPlanCaller, planRef: string, deps: PlanDeps) {
  const plans = work.ctx.draft.table('plans');
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const plan = (UUID.test(planRef) ? plans.get(planRef.toLowerCase()) : plans.by('slug', planRef.toLowerCase())[0]) as PlanHead | undefined;
  if (!plan) throw planErrors.notFound();
  if (plan.state !== 'completed') throw planErrors.state(plan.state, 'only a completed plan can be archived');
  if (plan.archivedAt) return planAck(work, plan.id, { kind: 'plan', revision: plan.revision, status: 'completed' }, deps.baseUrl, { archived_at: plan.archivedAt });
  work.patch('plans', plan.id, { archivedAt: work.now });
  return planAck(work, plan.id, { kind: 'plan', revision: plan.revision, status: 'completed' }, deps.baseUrl, { archived_at: work.now });
}

/** Where a plan stands (`PLAN_STANDINGS`). Any work on a resting plan, or an agent coming back, moves it on by itself. */
export function planStanding(
  plan: Pick<PlanHead, 'state' | 'updatedAt' | 'coordinatorDetachedAt'>,
  decisions: readonly Pick<DecisionRow, 'state'>[],
  connected: boolean,
  now = Date.now(),
): PlanStanding {
  if (plan.state === 'completed') return 'finished';
  if (connected) return plan.state === 'active' ? 'working' : 'open';
  if (decisions.some((decision) => decision.state === 'asked')) return 'open';
  const quietSince = Math.max(Date.parse(plan.updatedAt), plan.coordinatorDetachedAt ? Date.parse(plan.coordinatorDetachedAt) : 0);
  return now - quietSince >= PLAN_RESTING_MS ? 'resting' : 'open';
}

/** Whether the operator is needed on a plan (C1): asked decisions, or a lost coordinator with nobody assigned, until the plan rests. */
export function operatorAttention(
  plan: PlanHead,
  decisions: readonly Pick<DecisionRow, 'state'>[],
  coordinator: { connected: boolean; takeover_open: boolean },
  standing: PlanStanding,
): { decisions: number; coordinator_lost: boolean } {
  const assigned = Boolean((plan.coordinatorAssignment as { address_id?: string } | null)?.address_id);
  return {
    decisions: plan.state === 'completed' ? 0 : decisions.filter((decision) => decision.state === 'asked').length,
    coordinator_lost: plan.state !== 'completed' && standing !== 'resting' && !assigned && coordinator.takeover_open,
  };
}

/** Steps an operator could still act on (for the list's counts). */
export function stepCounts(steps: readonly Pick<StepRow, 'status'>[]) {
  return { accepted: steps.filter((step) => step.status === 'accepted').length, terminal: steps.filter((step) => isTerminal(step.status)).length, total: steps.length };
}
