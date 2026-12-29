/**
 * Step commands: claim, hand-off, update, release, review, complaints, checks
 * and journal lines. Token fencing follows D5: the coordinator acts on every
 * step; a hand-off or claim token only on its own step, and never reviews the
 * result it submitted.
 */
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { sha256Hex } from '../../security/hash.js';
import {
  PlanError,
  planErrors,
  type HandoffRow,
  type PlanActor,
  type PlanHead,
  type PlanRules,
  type ReviewEntry,
  type StepRow,
  type StepInput,
  type StepStatus,
  type TokenRef,
  type planCheckInput,
  type planComplaintInput,
  type planJournalInput,
  type planReviewInput,
  type planStepInput,
} from './contract.js';
import {
  actorFor,
  assertRevision,
  loadOpenPlan,
  loadStep,
  newToken,
  planAck,
  requireCoordinator,
  requireStepToken,
  resolveToken,
  type PlanCaller,
  type PlanWork,
  type TokenInput,
  type TokenRole,
} from './owner.js';
import { addCheckToSummary, assertDependencies, assertMove, assertUpdateMove, IN_REVIEW_HINT, OTHER_REVIEWER_HINT, waitingOn } from './steps.js';
import { stageJournal } from './journal.js';
import { flat } from './brief.js';
import { newStepRow, nextKey, type PlanDeps } from './structure.js';
import { structuralSnapshot } from './store.js';

const stepCurrent = (step: StepRow) => ({ step_key: step.stepKey, status: step.status, revision: step.revision });

function assertActive(plan: PlanHead, what: string): void {
  if (plan.state !== 'active') throw planErrors.state(plan.state, `${what} needs an active plan`);
}

function assertReady(work: PlanWork, plan: PlanHead, step: StepRow, force: boolean | undefined, actor: PlanActor): void {
  const waiting = waitingOn(step, work.byPlan('planSteps', plan.id), work.byPlan('planDecisions', plan.id));
  if (!waiting.steps.length && !waiting.decisions.length) return;
  if (!force) throw planErrors.notReady(waiting);
  stageJournal(work, plan.id, actor, {
    kind: 'status',
    stepKey: step.stepKey,
    text: `forced start of ${step.stepKey} while waiting on ${[...waiting.steps, ...waiting.decisions].join(', ')}`,
  });
}

/** Revoke a step's active hand-offs of one purpose; `reported` marks the one that just wrote its result back. */
export function closeHandoffs(work: PlanWork, step: StepRow, purpose: 'work' | 'review', reported?: string): void {
  for (const handoff of work.byPlan('planHandoffs', step.planId)) {
    if (handoff.stepId !== step.id || handoff.purpose !== purpose || handoff.state !== 'active') continue;
    work.patch('planHandoffs', handoff.id, { state: handoff.id === reported ? 'reported' : 'revoked' });
  }
}

function sameToken(a: TokenRef | undefined, b: TokenRef): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === 'handoff' && b.kind === 'handoff') return a.id === b.id;
  if (a.kind === 'claim' && b.kind === 'claim') return a.step_id === b.step_id && a.generation === b.generation;
  return a.kind === 'coordinator';
}

function handoffBrief(plan: PlanHead, step: StepRow, handoff: Pick<HandoffRow, 'label' | 'purpose'>, token: string, steps: readonly StepRow[]): string {
  const rules = plan.rules as unknown as PlanRules;
  const repo = plan.repo as { origin?: string; target_branch?: string } | null;
  const accepted = step.dependsOn.filter((key) => steps.find((row) => row.stepKey === key)?.status === 'accepted');
  const lines = [
    `PLAN-HANDOFF/1 plan=${plan.slug} step=${step.stepKey} label=${flat(handoff.label, 64)} purpose=${handoff.purpose} token=${token}`,
    `Goal: ${flat(step.goal, 600)}  Depends on (accepted): ${accepted.length ? accepted.join(', ') : 'none'}`,
    ...(repo?.origin ? [`Repo: ${flat(repo.origin, 200)} target ${flat(repo.target_branch, 120)}; record your worktree and branch with plan_ledger add before creating them.`] : []),
    `Rules: push ${rules.push} · deploy ${rules.deploy}${rules.prohibitions.length ? ` · never: ${rules.prohibitions.slice(0, 6).map((rule) => flat(rule, 80)).join('; ')}` : ''}.`,
    handoff.purpose === 'review'
      ? 'Review: read the diff and the step goal, not the author’s conclusion; then plan_review {verdict, evidence} with this token as handoff_token.'
      : 'Write back with this token as handoff_token: plan_check per check run (counts + log_ref), plan_ledger add before creating anything, plan_journal for progress, plan_step update status=review with result {summary, shas} when done.',
    'You may not: verify or keep ledger entries, review your own result, decide or complete. Never call plan_coordinate. Never delete local ledger files.',
  ];
  return lines.join('\n');
}

/**
 * Several steps in one command (feedback f8a34d49): the single-step command once per entry, in order, on the
 * same draft, so every rule holds per step as in a call of its own. A refusal names its entry; thrown out of
 * `prepare`, it discards the draft, so nothing of the call is written. The answer keeps what each entry's own
 * acknowledgement says about its step.
 */
function everyStep<T extends { step: string }>(work: PlanWork, planRef: string, entries: readonly T[], deps: PlanDeps, run: (entry: T) => Record<string, unknown>) {
  const steps = entries.map((entry, index) => {
    try {
      const { object_key, object_revision, status, independence, complaints } = run(entry);
      return { object_key, object_revision, status, independence, complaints };
    } catch (error) {
      throw error instanceof PlanError ? planErrors.inEntry(error, index, entry.step) : error;
    }
  });
  return planAck(work, loadOpenPlan(work, planRef).id, { kind: 'steps' }, deps.baseUrl, { steps });
}

export function stepCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planStepInput>, deps: PlanDeps): Record<string, unknown> {
  if (args.steps) {
    const { steps, ...shared } = args;
    // Submitting work already done is the one step action that needs no token per step: each entry claims its
    // step and leaves the result to that claim. The claim tokens are not answered, a step in review takes none.
    if (args.action !== 'claim' || args.status !== 'review') throw planErrors.validation('steps submits results: action claim with status review', 'steps');
    return everyStep(work, args.plan, steps, deps, (entry) => stepCommand(work, caller, { ...shared, ...entry }, deps));
  }
  const plan = loadOpenPlan(work, args.plan);
  const step = loadStep(work, plan, args.step!);
  switch (args.action) {
    case 'claim':
      return claimStep(work, caller, plan, step, args, deps);
    case 'handoff':
      return handoffStep(work, caller, plan, step, args, deps);
    case 'update':
      return updateStep(work, caller, plan, step, args, deps);
    case 'release':
      return releaseStep(work, caller, plan, step, args, deps);
  }
}

function claimStep(work: PlanWork, caller: PlanCaller, plan: PlanHead, step: StepRow, args: z.infer<typeof planStepInput>, deps: PlanDeps) {
  assertActive(plan, 'claim');
  if (step.status !== 'pending' && step.status !== 'reopened') throw planErrors.transition(step.status, 'in_progress', [], step.status === 'review' ? IN_REVIEW_HINT : undefined);
  // claim with status review and result: work done already (by this agent or its native
  // subagents) is submitted in the same call. The result is still the claim token's, so
  // plan_review stays a separate call by another token (feedback 6d351fb3).
  if (args.status !== undefined && args.status !== 'review') throw planErrors.validation('claim takes only status review (with result)', 'status');
  if (args.status === 'review' && !args.result) throw planErrors.validation('status review needs result {summary, shas}', 'result');
  if (args.result && args.status !== 'review') throw planErrors.validation('result is submitted with status review', 'result');
  const actor = actorFor(caller);
  assertReady(work, plan, step, args.force, actor);
  const token = newToken();
  const generation = step.claimGeneration + 1;
  const claimActor: PlanActor = { ...actor, token: { kind: 'claim', step_id: step.id, generation } };
  const next = work.patch('planSteps', step.id, {
    status: args.result ? 'review' : 'in_progress',
    assigneeAddressId: caller.addressId,
    assigneeSessionId: caller.sessionId,
    assigneeBindingGeneration: caller.bindingGeneration,
    claimTokenHash: sha256Hex(token),
    claimGeneration: generation,
    blockedReason: null,
    ...(args.result ? { result: { ...args.result, at: work.now, by: claimActor } } : {}),
    revision: step.revision + 1,
  });
  stageJournal(work, plan.id, claimActor, { kind: 'status', stepKey: step.stepKey, text: `${step.stepKey} claimed by agent ${caller.addressId}` });
  if (args.result) stageJournal(work, plan.id, claimActor, { kind: 'status', stepKey: step.stepKey, text: `${step.stepKey} in_progress → review` });
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision: next.revision, status: next.status }, deps.baseUrl, { claim_token: token, claim_generation: generation });
}

function handoffStep(work: PlanWork, caller: PlanCaller, plan: PlanHead, step: StepRow, args: z.infer<typeof planStepInput>, deps: PlanDeps) {
  const role = resolveToken(work, plan, caller, args);
  requireCoordinator(role);
  if (!args.label) throw planErrors.validation('handoff needs a label (e.g. p7-sec)', 'label');
  const purpose = args.purpose ?? 'work';
  const actor = actorFor(caller, role);
  let status = step.status;
  let revision = step.revision;
  if (purpose === 'work') {
    assertActive(plan, 'a work hand-off');
    if (step.status !== 'pending' && step.status !== 'reopened') throw planErrors.transition(step.status, 'in_progress', [], step.status === 'review' ? IN_REVIEW_HINT : undefined);
    assertReady(work, plan, step, args.force, actor);
    closeHandoffs(work, step, 'work');
    // A delegated step has no separate assignee: an earlier claim token must not come back to life.
    const next = work.patch('planSteps', step.id, {
      status: 'in_progress',
      blockedReason: null,
      assigneeAddressId: null,
      assigneeSessionId: null,
      assigneeBindingGeneration: null,
      claimTokenHash: null,
      revision: step.revision + 1,
    });
    status = next.status;
    revision = next.revision;
  } else if (step.status !== 'review') {
    throw planErrors.state(step.status, 'a review hand-off needs a step in review');
  }
  const token = newToken();
  const handoff = {
    id: randomUUID(),
    planId: plan.id,
    stepId: step.id,
    purpose,
    label: args.label,
    tokenHash: sha256Hex(token),
    issuedBySessionId: caller.sessionId,
    issuedCoordinatorAddressId: caller.addressId,
    state: 'active',
    createdAt: work.now,
    updatedAt: work.now,
  };
  work.insert('planHandoffs', handoff);
  stageJournal(work, plan.id, actor, { kind: 'status', stepKey: step.stepKey, text: `${step.stepKey} handed off (${purpose}) to ${args.label}` });
  const current = work.get('planSteps', step.id)!;
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision, status }, deps.baseUrl, {
    handoff_token: token,
    handoff_id: handoff.id,
    brief: handoffBrief(work.get('plans', plan.id)!, current, handoff, token, work.byPlan('planSteps', plan.id)),
  });
}

function updateStep(work: PlanWork, caller: PlanCaller, plan: PlanHead, step: StepRow, args: z.infer<typeof planStepInput>, deps: PlanDeps) {
  const role = resolveToken(work, plan, caller, args);
  requireStepToken(role, step, ['work']);
  assertRevision(`Step ${step.stepKey}`, args.expected_revision, step, stepCurrent(step));
  const actor = actorFor(caller, role);
  const patch: Partial<StepRow> = {};
  let journal: string | null = null;
  if (args.result && args.status !== 'review') throw planErrors.validation('result is submitted with status review', 'result');
  if (args.status && args.status !== step.status) {
    const to = args.status as StepStatus;
    if (step.status === 'blocked') {
      // Unblocking returns to the status it was blocked from; anything else is not a way out.
      assertUpdateMove(step, to);
      patch.status = to;
      patch.blockedReason = null;
    } else if (to === 'review') {
      assertUpdateMove(step, 'review');
      if (!args.result) throw planErrors.validation('status review needs result {summary, shas}', 'result');
      patch.status = 'review';
      patch.result = { ...args.result, at: work.now, by: actor };
      closeHandoffs(work, step, 'work', role.kind === 'handoff' ? role.handoff.id : undefined);
    } else if (to === 'blocked') {
      assertUpdateMove(step, 'blocked');
      if (!args.blocked_reason) throw planErrors.validation('status blocked needs blocked_reason', 'blocked_reason');
      patch.status = 'blocked';
      patch.blockedReason = { ...args.blocked_reason, previous: step.status };
    } else if (to === 'dropped') {
      requireCoordinator(role);
      assertUpdateMove(step, 'dropped');
      if (!args.drop_reason) throw planErrors.validation('status dropped needs drop_reason', 'drop_reason');
      patch.status = 'dropped';
      patch.dropReason = args.drop_reason;
    } else {
      // in_progress, pending and reopened are entered by claim, hand-off, release or unblocking only.
      assertUpdateMove(step, to);
      throw planErrors.transition(step.status, to, []);
    }
    journal = `${step.stepKey} ${step.status} → ${patch.status}${patch.status === 'blocked' ? `: ${flat(args.blocked_reason?.text, 200)}` : patch.status === 'dropped' ? `: ${flat(args.drop_reason, 200)}` : ''}`;
  } else if (args.status === 'review' && step.status === 'review') {
    throw planErrors.transition('review', 'review', [], IN_REVIEW_HINT);
  }
  if (args.branch !== undefined) patch.branch = args.branch;
  if (args.worktree !== undefined) patch.worktree = args.worktree;
  if (args.links !== undefined) patch.links = { ...(step.links as Record<string, unknown>), ...args.links };
  if (!Object.keys(patch).length) throw planErrors.validation('Nothing to update', 'status');
  const next = work.patch('planSteps', step.id, { ...patch, revision: step.revision + 1 });
  if (journal) stageJournal(work, plan.id, actor, { kind: 'status', stepKey: step.stepKey, text: journal });
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision: next.revision, status: next.status }, deps.baseUrl);
}

function releaseStep(work: PlanWork, caller: PlanCaller, plan: PlanHead, step: StepRow, args: z.infer<typeof planStepInput>, deps: PlanDeps) {
  const role = resolveToken(work, plan, caller, args);
  requireStepToken(role, step, ['work']);
  assertRevision(`Step ${step.stepKey}`, args.expected_revision, step, stepCurrent(step));
  if (step.status !== 'in_progress') throw planErrors.transition(step.status, 'pending', []);
  const to = step.result || step.acceptance ? 'reopened' : 'pending';
  closeHandoffs(work, step, 'work');
  const next = work.patch('planSteps', step.id, {
    status: to,
    assigneeAddressId: null,
    assigneeSessionId: null,
    assigneeBindingGeneration: null,
    claimTokenHash: null,
    revision: step.revision + 1,
  });
  stageJournal(work, plan.id, actorFor(caller, role), { kind: 'status', stepKey: step.stepKey, text: `${step.stepKey} released → ${to}` });
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision: next.revision, status: next.status }, deps.baseUrl);
}

function openComplaint(work: PlanWork, plan: PlanHead, step: StepRow, actor: PlanActor, text: string, key?: string): string {
  const taken = work.byPlan('planComplaints', plan.id).map((row) => row.complaintKey);
  const complaintKey = key ?? nextKey('C-', taken);
  if (taken.includes(complaintKey)) throw planErrors.validation(`Complaint ${complaintKey} exists`, 'complaint_key');
  work.insert('planComplaints', {
    id: randomUUID(),
    planId: plan.id,
    stepId: step.id,
    complaintKey,
    text,
    raisedBy: actor as unknown as Record<string, unknown>,
    state: 'open',
    resolution: null,
    followUpStepId: null,
    revision: 1,
    createdAt: work.now,
    updatedAt: work.now,
  });
  return complaintKey;
}

export function reviewCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planReviewInput>, deps: PlanDeps) {
  const { steps, ...shared } = args;
  if (!steps) return reviewStep(work, caller, shared as SingleReview, deps);
  // A review hand-off covers one step, so only the coordinator can review several.
  if (!args.coordinator_token) throw planErrors.tokenRequired('the coordinator token (a review hand-off covers one step)');
  return everyStep(work, args.plan, steps, deps, (entry) => reviewStep(work, caller, { ...shared, ...entry }, deps));
}

type SingleReview = ReviewEntry & TokenInput & { plan: string };

function reviewStep(work: PlanWork, caller: PlanCaller, args: SingleReview, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const step = loadStep(work, plan, args.step);
  const role = resolveToken(work, plan, caller, args, { review: true });
  if (role.kind === 'claim') throw planErrors.tokenInvalid('A claim token cannot review.');
  if (role.kind === 'handoff') requireStepToken(role, step, ['review']);
  assertRevision(`Step ${step.stepKey}`, args.expected_revision, step, stepCurrent(step));
  const verdict = args.verdict === 'accept' ? 'accepted' : 'reopened';
  assertMove(step, verdict);
  const result = step.result as { by?: PlanActor } | null;
  if (sameToken(result?.by?.token, role.ref)) throw planErrors.tokenInvalid('The token that submitted the result cannot review it.', OTHER_REVIEWER_HINT);
  const independence = result?.by?.id && result.by.id !== caller.addressId ? 'proven' : 'declared';
  const rules = plan.rules as unknown as PlanRules;
  if (independence === 'declared' && step.kind && rules.require_proven_review.includes(step.kind)) throw planErrors.independence(step.kind);
  const actor = actorFor(caller, role);
  const acceptance = {
    verdict: args.verdict === 'accept' ? 'accepted' : 'rejected',
    independence,
    reviewer: { kind: 'agent', id: caller.addressId, ...(role.kind === 'handoff' ? { handoff_label: role.handoff.label } : {}) },
    evidence: args.evidence,
    at: work.now,
  };
  closeHandoffs(work, step, 'review', role.kind === 'handoff' ? role.handoff.id : undefined);
  const next = work.patch('planSteps', step.id, { status: verdict, acceptance, revision: step.revision + 1 });
  const complaints = (args.complaints ?? []).map((complaint) => openComplaint(work, plan, step, actor, complaint.text, complaint.complaint_key));
  stageJournal(work, plan.id, actor, {
    kind: 'status',
    stepKey: step.stepKey,
    text: `${step.stepKey} ${acceptance.verdict} (${independence})${complaints.length ? `, complaints ${complaints.join(', ')}` : ''}`,
  });
  return planAck(work, plan.id, { kind: 'step', key: step.stepKey, revision: next.revision, status: next.status }, deps.baseUrl, { independence, complaints });
}

/**
 * Open a complaint against a step (the coordinator's tool, the operator's route
 * and a decision override share it). `reopen` (default) moves an accepted or
 * reviewed step to `reopened`; `follow_up` keeps it and adds a step that depends
 * on it, as a structural revision.
 */
export function stageComplaintOpen(
  work: PlanWork,
  plan: PlanHead,
  step: StepRow,
  actor: PlanActor,
  input: { text: string; key?: string; mode?: 'reopen' | 'follow_up'; followUp?: StepInput },
): { key: string; planRevision: number } {
  const mode = input.mode ?? 'reopen';
  const key = openComplaint(work, plan, step, actor, input.text, input.key);
  const complaint = work.byPlan('planComplaints', plan.id).find((row) => row.complaintKey === key)!;
  const head = work.get('plans', plan.id)!;
  let revision = head.revision;
  if (mode === 'follow_up') {
    const followUp = input.followUp;
    if (!followUp) throw planErrors.validation('follow_up mode needs follow_up {key, title, goal}', 'follow_up');
    if (work.byPlan('planSteps', plan.id).some((row) => row.stepKey === followUp.key)) throw planErrors.validation(`Step ${followUp.key} exists`, 'follow_up.key');
    const position = Math.max(0, ...work.byPlan('planSteps', plan.id).map((row) => row.position)) + 10;
    const row = newStepRow(plan.id, { ...followUp, depends_on: [...new Set([step.stepKey, ...(followUp.depends_on ?? [])])] }, position, work.now);
    work.insert('planSteps', row);
    assertDependencies(work.byPlan('planSteps', plan.id).map((entry) => ({ stepKey: entry.stepKey, dependsOn: entry.dependsOn })));
    work.patch('planComplaints', complaint.id, { followUpStepId: row.id });
    revision = head.revision + 1;
    work.patch('plans', plan.id, { revision });
    const current = work.get('plans', plan.id)!;
    work.cold('planRevisions', {
      planId: plan.id,
      revision,
      kind: 'structural',
      at: work.now,
      actor: actor as unknown as Record<string, unknown>,
      diff: { steps_added: [row.stepKey], complaint: key },
      snapshot: JSON.stringify(structuralSnapshot(current, work.byPlan('planSteps', plan.id))),
    });
  } else {
    const current = work.get('planSteps', step.id)!;
    if (current.status === 'accepted' || current.status === 'review') {
      if (current.status === 'review') closeHandoffs(work, current, 'review');
      work.patch('planSteps', step.id, { status: 'reopened', revision: current.revision + 1 });
    }
  }
  stageJournal(work, plan.id, actor, { kind: 'status', stepKey: step.stepKey, text: `complaint ${key} on ${step.stepKey} (${mode}): ${flat(input.text, 300)}` });
  return { key, planRevision: revision };
}

export function complaintCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planComplaintInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const role = resolveToken(work, plan, caller, args);
  const actor = actorFor(caller, role);
  if (args.action === 'open') {
    if (!args.step) throw planErrors.validation('open needs step', 'step');
    if (!args.text) throw planErrors.validation('open needs text', 'text');
    const step = loadStep(work, plan, args.step);
    // Reviewers raise complaints through plan_review {verdict: reject, complaints}.
    requireCoordinator(role);
    const opened = stageComplaintOpen(work, plan, step, actor, { text: args.text, key: args.complaint_key, mode: args.mode, followUp: args.follow_up });
    return planAck(work, plan.id, { kind: 'complaint', key: opened.key, revision: 1, status: 'open' }, deps.baseUrl, { plan_revision: opened.planRevision });
  }
  requireCoordinator(role);
  if (!args.complaint) throw planErrors.validation(`${args.action} needs complaint`, 'complaint');
  if (!args.resolution) throw planErrors.validation(`${args.action} needs resolution`, 'resolution');
  const complaint = work.byPlan('planComplaints', plan.id).find((row) => row.complaintKey === args.complaint);
  if (!complaint) throw planErrors.notFound('Complaint');
  assertRevision(`Complaint ${complaint.complaintKey}`, args.expected_revision, complaint, { complaint_key: complaint.complaintKey, state: complaint.state, revision: complaint.revision });
  if (complaint.state !== 'open') throw planErrors.transition(complaint.state, args.action === 'resolve' ? 'resolved' : 'rejected', []);
  const state = args.action === 'resolve' ? 'resolved' : 'rejected';
  const next = work.patch('planComplaints', complaint.id, { state, resolution: args.resolution, revision: complaint.revision + 1 });
  stageJournal(work, plan.id, actor, { kind: 'status', text: `complaint ${complaint.complaintKey} ${state}: ${flat(args.resolution, 300)}` });
  return planAck(work, plan.id, { kind: 'complaint', key: complaint.complaintKey, revision: next.revision, status: state }, deps.baseUrl);
}

export function checkCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planCheckInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const step = loadStep(work, plan, args.step);
  const role = resolveToken(work, plan, caller, args);
  requireStepToken(role, step, ['work']);
  const actor = actorFor(caller, role);
  const id = randomUUID();
  work.cold('planChecks', {
    id,
    planId: plan.id,
    stepId: step.id,
    name: args.name,
    command: args.command ?? null,
    outcome: args.outcome,
    counts: args.counts ?? null,
    commitSha: args.commit_sha ?? null,
    logRef: args.log_ref ?? null,
    ranBy: actor as unknown as Record<string, unknown>,
    ranAt: args.ran_at,
    createdAt: work.now,
  });
  // An append: no step revision, so a subagent's checks never conflict with its own step update.
  work.patch('planSteps', step.id, { checksSummary: addCheckToSummary(step.checksSummary, { id, name: args.name, outcome: args.outcome, ran_at: args.ran_at }) });
  const counts = args.counts?.total !== undefined ? ` ${args.counts.passed ?? 0}/${args.counts.total}` : '';
  stageJournal(work, plan.id, actor, { kind: 'status', stepKey: step.stepKey, text: `check ${flat(args.name, 120)}: ${args.outcome}${counts}` });
  return planAck(work, plan.id, { kind: 'check', key: id, status: args.outcome }, deps.baseUrl, { check_id: id, checks_summary: work.get('planSteps', step.id)!.checksSummary });
}

export function journalCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planJournalInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const role: TokenRole = resolveToken(work, plan, caller, args);
  const step = args.step ? loadStep(work, plan, args.step) : null;
  const seq = stageJournal(work, plan.id, actorFor(caller, role), { kind: 'note', text: args.text, stepKey: step?.stepKey ?? null });
  return planAck(work, plan.id, { kind: 'journal', key: String(seq) }, deps.baseUrl);
}

