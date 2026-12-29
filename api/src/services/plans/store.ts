/**
 * Plan reads: open plans from owner RAM, completed plans from their cold
 * `final` snapshot (D2), and the wire views every tool returns. Token hashes
 * never leave this module.
 */
import { and, desc, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { planRevisions } from '../../db/schema.js';
import type { EntityView } from '../../control-plane/state/store.js';
import type { OwnedTableName } from '../../control-plane/state/catalog.js';
import type { ComplaintRow, DecisionRow, HandoffRow, LedgerRow, PlanHead, StepRow } from './contract.js';
import type { PlanView } from './brief.js';

export interface TableSource {
  table<K extends OwnedTableName>(name: K): EntityView<K>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function findPlan(source: TableSource, ref: string): PlanHead | undefined {
  const plans = source.table('plans');
  return (UUID_RE.test(ref) ? plans.get(ref.toLowerCase()) : plans.by('slug', ref.toLowerCase())[0]) as PlanHead | undefined;
}

const byPosition = (a: StepRow, b: StepRow) => a.position - b.position || a.stepKey.localeCompare(b.stepKey);

/** The live rows of an open plan; a completed plan has none left in RAM. */
export function liveView(source: TableSource, plan: PlanHead): PlanView {
  return {
    plan,
    steps: [...(source.table('planSteps').by('planId', plan.id) as StepRow[])].sort(byPosition),
    decisions: [...(source.table('planDecisions').by('planId', plan.id) as DecisionRow[])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.decisionKey.localeCompare(b.decisionKey)),
    complaints: [...(source.table('planComplaints').by('planId', plan.id) as ComplaintRow[])].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    ledger: [...(source.table('planLedgerEntries').by('planId', plan.id) as LedgerRow[])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    handoffs: [...(source.table('planHandoffs').by('planId', plan.id) as HandoffRow[])].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
}

/** The frozen state of a completed plan. Its head stays owned; the head in RAM wins for state fields. */
export async function finalView(db: Database, plan: PlanHead): Promise<PlanView> {
  const [row] = await db
    .select({ snapshot: planRevisions.snapshot })
    .from(planRevisions)
    .where(and(eq(planRevisions.planId, plan.id), eq(planRevisions.kind, 'final')))
    .orderBy(desc(planRevisions.revision))
    .limit(1);
  if (!row) return { plan, steps: [], decisions: [], complaints: [], ledger: [], handoffs: [] };
  const frozen = JSON.parse(row.snapshot) as Omit<PlanView, 'plan'> & { plan: PlanHead };
  return { ...frozen, plan: { ...frozen.plan, ...plan } };
}

export async function viewOf(db: Database, source: TableSource, plan: PlanHead): Promise<PlanView> {
  return plan.state === 'completed' ? finalView(db, plan) : liveView(source, plan);
}

// ── wire views ─────────────────────────────────────────────────────────────

export function planSummary(plan: PlanHead) {
  return {
    id: plan.id,
    slug: plan.slug,
    title: plan.title,
    state: plan.state,
    outcome: plan.outcome,
    revision: plan.revision,
    project_id: plan.projectId,
    coordinator: plan.coordinatorAddressId
      ? { address_id: plan.coordinatorAddressId, session_id: plan.coordinatorSessionId, generation: plan.coordinatorGeneration, detached_at: plan.coordinatorDetachedAt }
      : null,
    journal_seq: plan.journalSeq,
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
    completed_at: plan.completedAt,
    archived_at: plan.archivedAt,
  };
}

export function handoffView(handoff: HandoffRow) {
  return { id: handoff.id, label: handoff.label, purpose: handoff.purpose, state: handoff.state, issued_by_session_id: handoff.issuedBySessionId, created_at: handoff.createdAt, updated_at: handoff.updatedAt };
}

export function stepView(step: StepRow, handoffs: readonly HandoffRow[] = []) {
  return {
    id: step.id,
    step_key: step.stepKey,
    position: step.position,
    kind: step.kind,
    title: step.title,
    goal: step.goal,
    depends_on: step.dependsOn,
    status: step.status,
    blocked_reason: step.blockedReason,
    revision: step.revision,
    assignee: step.assigneeAddressId ? { address_id: step.assigneeAddressId, session_id: step.assigneeSessionId, binding_generation: step.assigneeBindingGeneration, claim_generation: step.claimGeneration } : null,
    branch: step.branch,
    worktree: step.worktree,
    links: step.links,
    result: step.result,
    acceptance: step.acceptance,
    drop_reason: step.dropReason,
    checks_summary: step.checksSummary,
    handoffs: handoffs.filter((row) => row.stepId === step.id).map(handoffView),
    updated_at: step.updatedAt,
  };
}

export function decisionView(decision: DecisionRow) {
  return {
    id: decision.id,
    decision_key: decision.decisionKey,
    batch_key: decision.batchKey,
    batch_group: decision.batchGroup,
    title: decision.title,
    question: decision.question,
    options: decision.options,
    recommendation: decision.recommendation,
    blocks: decision.blocksStepKeys,
    state: decision.state,
    question_ref: decision.questionRef,
    outcome: decision.outcome,
    supersedes: decision.supersedes,
    revision: decision.revision,
    updated_at: decision.updatedAt,
  };
}

export function complaintView(complaint: ComplaintRow, steps: readonly StepRow[]) {
  return {
    id: complaint.id,
    complaint_key: complaint.complaintKey,
    step_key: steps.find((step) => step.id === complaint.stepId)?.stepKey ?? null,
    text: complaint.text,
    raised_by: complaint.raisedBy,
    state: complaint.state,
    resolution: complaint.resolution,
    follow_up_step_key: complaint.followUpStepId ? steps.find((step) => step.id === complaint.followUpStepId)?.stepKey ?? null : null,
    revision: complaint.revision,
    updated_at: complaint.updatedAt,
  };
}

export function ledgerView(entry: LedgerRow, steps: readonly StepRow[]) {
  const createdBy = { ...(entry.createdBy as Record<string, unknown>) };
  return {
    id: entry.id,
    kind: entry.kind,
    locator: entry.locator,
    host_id: entry.hostId,
    purpose: entry.purpose,
    step_key: entry.stepId ? steps.find((step) => step.id === entry.stepId)?.stepKey ?? null : null,
    server_ref: entry.serverRef,
    origin: entry.origin,
    state: entry.state,
    keep: entry.keep,
    verification: entry.verification,
    created_by: createdBy,
    revision: entry.revision,
    created_at: entry.createdAt,
    updated_at: entry.updatedAt,
  };
}

/** What clearing an entry needs, without who recorded or verified it (`plan_get` section ledger, `compact`). */
export function ledgerCompactView(entry: LedgerRow, steps: readonly StepRow[]) {
  const { id, kind, locator, host_id, step_key, state, revision } = ledgerView(entry, steps);
  return { id, kind, locator, host_id, step_key, state, revision };
}

/** The `final` snapshot body: everything but the encrypted order and every token hash. */
export function frozenView(view: PlanView, report: Record<string, unknown>): Record<string, unknown> {
  return {
    plan: { ...view.plan, coordinatorTokenHash: null, report },
    steps: view.steps.map((step) => ({ ...step, claimTokenHash: null })),
    decisions: view.decisions,
    complaints: view.complaints,
    ledger: view.ledger,
    handoffs: view.handoffs.map((handoff) => ({ ...handoff, tokenHash: '' })),
  };
}

/** A structural snapshot: base, start, target, rules and the step list without results (§3.8). */
export function structuralSnapshot(plan: PlanHead, steps: readonly StepRow[]): Record<string, unknown> {
  return {
    title: plan.title,
    slug: plan.slug,
    project_id: plan.projectId,
    card_ref: plan.cardRef,
    requester: plan.requester,
    order_sha256: plan.orderSha256,
    repo: plan.repo,
    host_ids: plan.hostIds,
    rules: plan.rules,
    start_state: plan.startState,
    target: plan.target,
    state: plan.state,
    steps: [...steps].sort(byPosition).map((step) => ({ step_key: step.stepKey, position: step.position, kind: step.kind, title: step.title, goal: step.goal, depends_on: step.dependsOn })),
  };
}
