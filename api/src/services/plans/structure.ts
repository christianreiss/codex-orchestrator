/**
 * Structural plan commands: create, update and coordinate. Each runs inside one
 * owner command (`runPlanCommand`) and validates against the draft only.
 */
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type * as schema from '../../db/schema.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt } from '../../security/secret-box.js';
import { sha256Hex } from '../../security/hash.js';
import {
  COORDINATOR_TAKEOVER_MS,
  ORDER_MAX_BYTES,
  PlanError,
  planErrors,
  type DecisionInput,
  type PlanHead,
  type PlanRules,
  type StepInput,
  type StepRow,
  type planCoordinateInput,
  type planCreateInput,
  type planUpdateInput,
  type rulesInput,
  type targetInput,
} from './contract.js';
import { actorFor, assertRevision, loadOpenPlan, newToken, planAck, requireCoordinator, resolveToken, type PlanCaller, type PlanWork } from './owner.js';
import { assertDependencies, emptyChecksSummary } from './steps.js';
import { stageJournal } from './journal.js';
import { coordinatorSession, plansEnabled } from './module.js';
import { planSummary, structuralSnapshot } from './store.js';

export interface PlanDeps {
  keyring: Keyring;
  baseUrl?: string;
}

export function normalizeRules(input: z.infer<typeof rulesInput>, base?: PlanRules): PlanRules {
  const rules: PlanRules = {
    approvals: input.approvals ?? base?.approvals ?? [],
    prohibitions: input.prohibitions ?? base?.prohibitions ?? [],
    push: input.push ?? base?.push ?? 'on_instruction',
    deploy: input.deploy ?? base?.deploy ?? 'on_instruction',
    questions_policy: input.questions_policy ?? base?.questions_policy ?? 'ask',
    require_proven_review: input.require_proven_review ?? base?.require_proven_review ?? [],
  };
  const notes = input.notes ?? base?.notes;
  return notes ? { ...rules, notes } : rules;
}

type Criterion = { id: string; text: string; verify?: string; assessment?: Record<string, unknown> };

/** Criterion ids are unique; assessments survive a target edit for criteria that keep their id. */
export function normalizeTarget(input: z.infer<typeof targetInput>, previous?: { criteria?: Criterion[] }): { statement: string; criteria: Criterion[] } {
  const seen = new Set<string>();
  const kept = new Map((previous?.criteria ?? []).map((criterion) => [criterion.id, criterion.assessment]));
  const criteria = (input.criteria ?? []).map((criterion) => {
    if (seen.has(criterion.id)) throw planErrors.validation(`Duplicate criterion id ${criterion.id}`, 'target.criteria');
    seen.add(criterion.id);
    const assessment = kept.get(criterion.id);
    return { id: criterion.id, text: criterion.text, ...(criterion.verify ? { verify: criterion.verify } : {}), ...(assessment ? { assessment } : {}) };
  });
  return { statement: input.statement, criteria };
}

export function newStepRow(planId: string, input: StepInput, position: number, now: string): typeof schema.planSteps.$inferInsert {
  return {
    id: randomUUID(),
    planId,
    stepKey: input.key,
    position: input.position ?? position,
    kind: input.kind ?? null,
    title: input.title,
    goal: input.goal,
    dependsOn: [...new Set(input.depends_on ?? [])],
    status: 'pending',
    blockedReason: null,
    revision: 1,
    assigneeAddressId: null,
    assigneeSessionId: null,
    assigneeBindingGeneration: null,
    claimTokenHash: null,
    claimGeneration: 0,
    branch: null,
    worktree: null,
    links: {},
    result: null,
    acceptance: null,
    dropReason: null,
    checksSummary: emptyChecksSummary(),
    createdAt: now,
    updatedAt: now,
  };
}

/** The next free `<prefix><n>` key among `taken`. */
export function nextKey(prefix: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let n = used.size + 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

export function newDecisionRow(planId: string, input: DecisionInput, key: string, stepKeys: ReadonlySet<string>, now: string): typeof schema.planDecisions.$inferInsert {
  const options = input.options ?? [];
  const ids = new Set<string>();
  for (const option of options) {
    if (ids.has(option.id)) throw planErrors.validation(`Duplicate option id ${option.id}`, 'options');
    ids.add(option.id);
  }
  if (input.recommendation && options.length && !ids.has(input.recommendation.choice_id))
    throw planErrors.validation(`Recommendation ${input.recommendation.choice_id} is not one of the options`, 'recommendation.choice_id');
  for (const blocked of input.blocks ?? [])
    if (!stepKeys.has(blocked)) throw planErrors.validation(`Decision ${key} blocks unknown step ${blocked}`, 'blocks');
  return {
    id: randomUUID(),
    planId,
    decisionKey: key,
    batchKey: input.batch_key ?? null,
    batchGroup: input.batch_group ?? null,
    title: input.title,
    question: input.question,
    options: options as unknown as Record<string, unknown>[],
    recommendation: input.recommendation ?? null,
    blocksStepKeys: [...new Set(input.blocks ?? [])],
    state: 'open',
    questionRef: null,
    outcome: null,
    supersedes: null,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function slugify(title: string): string {
  const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56);
  return base || 'plan';
}

function freeSlug(work: PlanWork, wanted: string | undefined, title: string): string {
  const plans = work.ctx.draft.table('plans');
  if (wanted) {
    if (plans.by('slug', wanted).length) throw new PlanError(409, 'plan_slug_taken', `A plan with slug ${wanted} exists`);
    return wanted;
  }
  const base = slugify(title);
  let slug = base;
  for (let n = 2; plans.by('slug', slug).length; n++) slug = `${base}-${n}`;
  return slug;
}

function recordStructure(work: PlanWork, plan: PlanHead, caller: PlanCaller, revision: number, diff: Record<string, unknown> | null): void {
  const current = work.get('plans', plan.id)!;
  work.cold('planRevisions', {
    planId: plan.id,
    revision,
    kind: 'structural',
    at: work.now,
    actor: actorFor(caller) as unknown as Record<string, unknown>,
    diff,
    snapshot: JSON.stringify(structuralSnapshot(current, work.byPlan('planSteps', plan.id))),
  });
}

export function createPlan(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planCreateInput>, deps: PlanDeps) {
  if (!plansEnabled(work.ctx.snapshot)) throw planErrors.disabled();
  if (Buffer.byteLength(args.order, 'utf8') > ORDER_MAX_BYTES) throw planErrors.validation(`order exceeds ${ORDER_MAX_BYTES} bytes`, 'order');
  let projectId: number | null = null;
  if (args.project_slug) {
    const project = work.ctx.draft.table('coordProjects').by('slug', args.project_slug.toLowerCase())[0];
    if (!project) throw new PlanError(404, 'project_not_found', `Project ${args.project_slug} not found`);
    projectId = project.id;
  }
  const id = randomUUID();
  const slug = freeSlug(work, args.slug, args.title);
  const steps = (args.steps ?? []).map((step, index) => newStepRow(id, step, (index + 1) * 10, work.now));
  const keys = new Set<string>();
  for (const step of steps) {
    if (keys.has(step.stepKey)) throw planErrors.validation(`Duplicate step key ${step.stepKey}`, 'steps');
    keys.add(step.stepKey);
  }
  assertDependencies(steps.map((step) => ({ stepKey: step.stepKey, dependsOn: step.dependsOn })));
  const decisionKeys = new Set<string>();
  const decisions = (args.decisions ?? []).map((decision) => {
    const key = decision.key ?? nextKey('D-', decisionKeys);
    if (decisionKeys.has(key)) throw planErrors.validation(`Duplicate decision key ${key}`, 'decisions');
    decisionKeys.add(key);
    return newDecisionRow(id, decision, key, keys, work.now);
  });
  const token = newToken();
  const actor = actorFor(caller, { kind: 'coordinator', ref: { kind: 'coordinator', generation: 1 } });
  work.insert('plans', {
    id,
    slug,
    title: args.title,
    state: args.activate === false ? 'draft' : 'active',
    outcome: null,
    revision: 1,
    projectId,
    cardRef: args.card_ref ?? null,
    requester: args.requester,
    orderEnc: encrypt(args.order, deps.keyring),
    orderSha256: sha256Hex(args.order),
    orderSource: args.order_source ?? null,
    repo: args.repo ?? null,
    hostIds: [...new Set(args.host_ids ?? [])],
    rules: normalizeRules(args.rules) as unknown as Record<string, unknown>,
    startState: { sha: args.start_state.sha ?? null, version: args.start_state.version ?? null, known_problems: args.start_state.known_problems ?? [], observed_at: args.start_state.observed_at ?? work.now },
    target: normalizeTarget(args.target) as unknown as Record<string, unknown>,
    coordinatorAddressId: caller.addressId,
    coordinatorSessionId: caller.sessionId,
    coordinatorBindingGeneration: caller.bindingGeneration,
    coordinatorTokenHash: sha256Hex(token),
    coordinatorGeneration: 1,
    coordinatorDetachedAt: null,
    coordinatorAssignment: null,
    journalSeq: 0,
    journalTail: [],
    createdBy: actor as unknown as Record<string, unknown>,
    forceClose: null,
    createdAt: work.now,
    updatedAt: work.now,
    completedAt: null,
    archivedAt: null,
  });
  for (const step of steps) work.insert('planSteps', step);
  for (const decision of decisions) work.insert('planDecisions', decision);
  const plan = work.get('plans', id)!;
  recordStructure(work, plan, caller, 1, null);
  stageJournal(work, id, actor, { kind: 'system', text: `plan created with ${steps.length} steps and ${decisions.length} decisions` });
  return planAck(work, id, { kind: 'plan', revision: 1 }, deps.baseUrl, { coordinator_token: token, coordinator_generation: 1 });
}

export function updatePlan(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planUpdateInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const role = resolveToken(work, plan, caller, { coordinator_token: args.coordinator_token });
  requireCoordinator(role);
  assertRevision('Plan', args.expected_revision, plan, planSummary(plan));
  const actor = actorFor(caller, role);
  const diff: Record<string, unknown> = {};
  const head: Partial<PlanHead> = {};
  const patch = args.patch ?? {};
  if (patch.title !== undefined) head.title = diff.title = patch.title;
  if (patch.rules) head.rules = diff.rules = normalizeRules(patch.rules, plan.rules as unknown as PlanRules) as unknown as Record<string, unknown>;
  if (patch.start_state) head.startState = diff.start_state = { ...(plan.startState as Record<string, unknown>), ...patch.start_state };
  if (patch.repo !== undefined) head.repo = diff.repo = patch.repo;
  if (patch.host_ids) head.hostIds = diff.host_ids = [...new Set(patch.host_ids)];
  if (patch.card_ref !== undefined) head.cardRef = diff.card_ref = patch.card_ref;
  let target = patch.target ? normalizeTarget(patch.target, plan.target as { criteria?: Criterion[] }) : (plan.target as { statement: string; criteria: Criterion[] });
  if (patch.target) diff.target = true;
  if (args.criteria_assess?.length) {
    const criteria = target.criteria.map((criterion) => ({ ...criterion }));
    for (const assessed of args.criteria_assess) {
      const criterion = criteria.find((entry) => entry.id === assessed.id);
      if (!criterion) throw planErrors.validation(`Unknown target criterion ${assessed.id}`, 'criteria_assess');
      criterion.assessment = { met: assessed.met, evidence: assessed.evidence, by: actor, at: work.now };
    }
    target = { ...target, criteria };
    diff.criteria_assessed = args.criteria_assess.map((entry) => entry.id);
  }
  if (patch.target || args.criteria_assess?.length) head.target = target as unknown as Record<string, unknown>;
  if (args.state && args.state !== plan.state) {
    if (!['draft', 'active', 'paused'].includes(plan.state) || (args.state === 'paused' && plan.state !== 'active'))
      throw planErrors.transition(plan.state, args.state, plan.state === 'active' ? ['paused'] : ['active']);
    head.state = diff.state = args.state;
  }
  const existing = work.byPlan('planSteps', plan.id);
  const added: string[] = [];
  const keys = new Set(existing.map((step) => step.stepKey));
  let position = Math.max(0, ...existing.map((step) => step.position));
  for (const input of args.steps_add ?? []) {
    if (keys.has(input.key)) throw planErrors.validation(`Step ${input.key} exists`, 'steps_add');
    keys.add(input.key);
    position += 10;
    work.insert('planSteps', newStepRow(plan.id, input, position, work.now));
    added.push(input.key);
  }
  if (added.length) diff.steps_added = added;
  const patched: string[] = [];
  for (const change of args.steps_patch ?? []) {
    const step = work.byPlan('planSteps', plan.id).find((row) => row.stepKey === change.step_key);
    if (!step) throw planErrors.notFound('Step');
    assertRevision(`Step ${step.stepKey}`, change.expected_revision, step, { step_key: step.stepKey, revision: step.revision, status: step.status });
    const stepPatch: Partial<StepRow> = { revision: step.revision + 1 };
    if (change.title !== undefined) stepPatch.title = change.title;
    if (change.goal !== undefined) stepPatch.goal = change.goal;
    if (change.kind !== undefined) stepPatch.kind = change.kind;
    if (change.depends_on !== undefined) stepPatch.dependsOn = [...new Set(change.depends_on)];
    if (change.position !== undefined) stepPatch.position = change.position;
    work.patch('planSteps', step.id, stepPatch);
    patched.push(step.stepKey);
  }
  if (patched.length) diff.steps_patched = patched;
  if (!Object.keys(diff).length) throw planErrors.validation('Nothing to update', 'patch');
  assertDependencies(work.byPlan('planSteps', plan.id).map((step) => ({ stepKey: step.stepKey, dependsOn: step.dependsOn })));
  const revision = plan.revision + 1;
  work.patch('plans', plan.id, { ...head, revision });
  recordStructure(work, plan, caller, revision, diff);
  stageJournal(work, plan.id, actor, { kind: 'system', text: `revision ${revision}: changed ${Object.keys(diff).join(', ')}` });
  return planAck(work, plan.id, { kind: 'plan', revision }, deps.baseUrl);
}

/**
 * Take or renew coordination (D5). The same address rotates only its token, so
 * running subagents keep their hand-offs (the compaction case). Another address
 * takes over only from a coordinator whose session ended or that is detached
 * for five minutes, and then every active hand-off is revoked. A pending
 * operator assignment (P5) admits exactly the assigned address, which consumes
 * it; the assignment itself already revoked the hand-offs.
 */
export function coordinatePlan(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planCoordinateInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const assigned = (plan.coordinatorAssignment as { address_id?: string } | null)?.address_id ?? null;
  if (assigned && assigned !== caller.addressId)
    throw new PlanError(409, 'plan_coordinator_assigned', 'The operator assigned coordination of this plan to another agent.', {
      current: { assigned_address_id: assigned, address_id: plan.coordinatorAddressId, generation: plan.coordinatorGeneration },
      next_step: 'Stop coordinating; the assigned agent takes the plan with plan_coordinate.',
    });
  const same = plan.coordinatorAddressId === caller.addressId;
  if (!same && !assigned && plan.coordinatorAddressId) {
    const session = coordinatorSession(work.ctx.snapshot, plan);
    const ended = !session || Boolean(session.endedAt);
    const detached = plan.coordinatorDetachedAt !== null && Date.parse(plan.coordinatorDetachedAt) <= Date.parse(work.now) - COORDINATOR_TAKEOVER_MS;
    if (!ended && !detached)
      throw new PlanError(409, 'plan_coordinator_active', 'Another agent coordinates this plan and is still connected.', {
        current: { address_id: plan.coordinatorAddressId, generation: plan.coordinatorGeneration },
        next_step: 'Ask the coordinator, or the operator to assign coordination.',
      });
  }
  const token = newToken();
  const generation = plan.coordinatorGeneration + 1;
  let revoked = 0;
  if (!same) {
    for (const handoff of work.byPlan('planHandoffs', plan.id)) {
      if (handoff.state !== 'active') continue;
      work.patch('planHandoffs', handoff.id, { state: 'revoked' });
      revoked++;
    }
  }
  work.patch('plans', plan.id, {
    coordinatorAddressId: caller.addressId,
    coordinatorSessionId: caller.sessionId,
    coordinatorBindingGeneration: caller.bindingGeneration,
    coordinatorTokenHash: sha256Hex(token),
    coordinatorGeneration: generation,
    coordinatorDetachedAt: null,
    coordinatorAssignment: null,
  });
  const actor = actorFor(caller, { kind: 'coordinator', ref: { kind: 'coordinator', generation } });
  stageJournal(work, plan.id, actor, {
    kind: 'coordinator',
    text: assigned
      ? `coordination taken by the operator-assigned agent ${caller.addressId}, session ${caller.sessionId} (gen ${generation}): ${args.reason}`
      : same
      ? `coordinator token rotated by session ${caller.sessionId} (gen ${generation}): ${args.reason}`
      : `coordination taken over by agent ${caller.addressId} from ${plan.coordinatorAddressId ?? 'nobody'} (gen ${generation}, ${revoked} hand-offs revoked): ${args.reason}`,
  });
  return planAck(work, plan.id, { kind: 'coordinator', revision: generation }, deps.baseUrl, {
    coordinator_token: token,
    coordinator_generation: generation,
    handoffs_revoked: revoked,
  });
}
