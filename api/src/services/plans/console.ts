/**
 * The console's plan reads (§4.3, §8): the module state, the list with the
 * operator's attention flags, and the full detail. Everything is built from the
 * wire views in `store.ts`, so no token hash leaves the server. The verbatim
 * order is decrypted here: the route requires `plans.read`.
 */
import { z } from 'zod';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { jsonRecord } from '../agent-messaging/normalize.js';
import { COORDINATOR_TAKEOVER_MS, PLAN_STANDINGS, PLAN_STATES, PLAN_VIEWS, type PlanHead, type PlanListView, type PlanStanding } from './contract.js';
import { currentStep, type PlanView } from './brief.js';
import { coordinatorConnected, coordinatorSession, plansEnabled } from './module.js';
import { complaintView, decisionView, handoffView, ledgerView, planSummary, stepView } from './store.js';
import { isReady, waitingOn } from './steps.js';
import { operatorAttention, planStanding, stepCounts } from './admin.js';
import { hasBlockers, planBlockers } from './completion.js';
import { renderPlanBrief } from './brief.js';
import { boardBatchKey } from './questions.js';

export const adminListQuery = z.object({
  project: z.string().trim().min(1).max(191).optional(),
  state: z.enum(PLAN_STATES).optional(),
  view: z.enum(Object.keys(PLAN_VIEWS) as [PlanListView, ...PlanListView[]]).optional(),
  attention: z.enum(['1', 'true', '0', 'false']).optional(),
  archived: z.enum(['1', 'true', '0', 'false']).optional(),
  q: z.string().trim().max(200).optional(),
  cursor: z.string().regex(/^\d{1,6}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

export const adminJournalQuery = z.object({
  cursor: z.string().regex(/^\d{1,9}$/).optional(),
  step: z.string().trim().min(1).max(32).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();

const truthy = (value: string | undefined) => value === '1' || value === 'true';

/** Who coordinates, whether they are attached, and whether another address may take over now. */
export function coordinatorView(snapshot: OwnerStateSnapshot, plan: PlanHead, now = Date.now()) {
  if (!plan.coordinatorAddressId) return null;
  const address = snapshot.addresses.get(plan.coordinatorAddressId);
  const session = coordinatorSession(snapshot, plan);
  const ended = !session || Boolean(session.endedAt);
  const detachedFor = plan.coordinatorDetachedAt ? now - Date.parse(plan.coordinatorDetachedAt) : null;
  const assignment = plan.coordinatorAssignment as Record<string, unknown> | null;
  return {
    address_id: plan.coordinatorAddressId,
    name: address?.displayAlias ?? address?.launchName ?? null,
    host_id: address?.hostId ?? null,
    engine: address?.engine ?? null,
    session_id: session?.id ?? plan.coordinatorSessionId,
    generation: plan.coordinatorGeneration,
    connected: plan.state !== 'completed' && coordinatorConnected(snapshot, plan),
    detached_at: plan.coordinatorDetachedAt,
    session_ended: ended,
    // C1 (b): a coordinator detached at least five minutes, or whose session ended.
    takeover_open: plan.state !== 'completed' && (ended || (detachedFor !== null && detachedFor >= COORDINATOR_TAKEOVER_MS)),
    token_issued: Boolean(plan.coordinatorTokenHash),
    assignment: assignment ? { address_id: assignment.address_id ?? null, at: assignment.at ?? null, by: assignment.by ?? null, reason: assignment.reason ?? null } : null,
  };
}

/** Hosts whose live sessions can receive the plan re-injection (P3 reports `plan_notice_version`). */
export function protocolHosts(snapshot: OwnerStateSnapshot): { ready: number; outdated: number } {
  const versions = new Map<number, number>();
  for (const session of snapshot.sessions.all()) {
    if (session.endedAt) continue;
    const version = Number(jsonRecord(session.adapterCapabilities)?.plan_notice_version ?? 0) || 0;
    versions.set(session.hostId, Math.max(versions.get(session.hostId) ?? 0, version));
  }
  let ready = 0;
  for (const version of versions.values()) if (version >= 1) ready++;
  return { ready, outdated: versions.size - ready };
}

export function adminState(snapshot: OwnerStateSnapshot) {
  const plans = snapshot.table('plans').all() as PlanHead[];
  return {
    enabled: plansEnabled(snapshot),
    protocol_hosts: protocolHosts(snapshot),
    open_plans: plans.filter((plan) => plan.state !== 'completed').length,
    // The navigation's mark: how many plans an agent is on right now.
    working_plans: plans.filter((plan) => plan.state === 'active' && coordinatorConnected(snapshot, plan)).length,
  };
}

function projectOf(snapshot: OwnerStateSnapshot, projectId: number | null) {
  if (projectId === null) return null;
  const project = snapshot.table('coordProjects').get(projectId);
  return { id: projectId, slug: project?.slug ?? null };
}

/** One list row; `view` is the live view, or the final snapshot's for a completed plan. */
export function listRow(snapshot: OwnerStateSnapshot, view: PlanView, now = Date.now()) {
  const plan = view.plan;
  const coordinator = coordinatorView(snapshot, plan, now);
  const standing = planStanding(plan, view.decisions, coordinator?.connected ?? false, now);
  const attention = operatorAttention(plan, view.decisions, { connected: coordinator?.connected ?? false, takeover_open: coordinator?.takeover_open ?? false }, standing);
  return {
    id: plan.id,
    slug: plan.slug,
    title: plan.title,
    state: plan.state,
    outcome: plan.outcome,
    standing,
    revision: plan.revision,
    project: projectOf(snapshot, plan.projectId),
    current_step: currentStep(view)?.stepKey ?? null,
    steps: stepCounts(view.steps),
    operator_decisions: attention.decisions,
    coordinator,
    coordinator_connected: coordinator?.connected ?? false,
    needs_operator: attention.decisions > 0 || attention.coordinator_lost,
    coordinator_lost: attention.coordinator_lost,
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
    completed_at: plan.completedAt,
    archived_at: plan.archivedAt,
  };
}

/**
 * The list order (§8): plans that need the operator (answerable decisions)
 * first, then lost coordinators, then by standing (work under way, open,
 * resting, finished), then most recent activity. A page break therefore never
 * splits one group into two.
 */
export function sortRows<T extends { operator_decisions: number; coordinator_lost: boolean; standing: PlanStanding; updated_at: string; slug: string }>(rows: T[]): T[] {
  return rows.sort(
    (a, b) =>
      Number(b.operator_decisions > 0) - Number(a.operator_decisions > 0) ||
      Number(b.coordinator_lost) - Number(a.coordinator_lost) ||
      PLAN_STANDINGS.indexOf(a.standing) - PLAN_STANDINGS.indexOf(b.standing) ||
      b.updated_at.localeCompare(a.updated_at) ||
      a.slug.localeCompare(b.slug),
  );
}

export const inView = (view: PlanListView, standing: PlanStanding): boolean => (PLAN_VIEWS[view] as readonly PlanStanding[]).includes(standing);

/** Per tab: how many plans it lists, and how many of them need the operator. */
export function viewCounts(rows: readonly { standing: PlanStanding; needs_operator: boolean }[]): Record<PlanListView, { total: number; needs_operator: number }> {
  const count = (view: PlanListView) => {
    const listed = rows.filter((row) => inView(view, row.standing));
    return { total: listed.length, needs_operator: listed.filter((row) => row.needs_operator).length };
  };
  return { progress: count('progress'), open: count('open'), finished: count('finished') };
}

export function listFilter(snapshot: OwnerStateSnapshot, query: z.infer<typeof adminListQuery>): (plan: PlanHead) => boolean {
  let projectId: number | null | undefined;
  if (query.project) {
    const project = /^\d+$/.test(query.project) ? snapshot.table('coordProjects').get(Number(query.project)) : snapshot.table('coordProjects').by('slug', query.project.toLowerCase())[0];
    projectId = project ? project.id : null;
  }
  const needle = query.q?.toLowerCase();
  const archived = truthy(query.archived);
  return (plan) =>
    (query.state ? plan.state === query.state : true) &&
    (archived || query.state ? true : !plan.archivedAt) &&
    (projectId === undefined || (projectId !== null && plan.projectId === projectId)) &&
    (!needle || plan.title.toLowerCase().includes(needle) || plan.slug.includes(needle));
}

/** Who reads a plan in the console, for the order rule below. */
export interface ConsoleOrderViewer {
  userId: number;
  /** Holds `plans.manage` (owner and admin). */
  manage: boolean;
}

/**
 * Coordinator decision (2026-12-15) on D18 in the console: the decrypted
 * verbatim order goes to holders of `plans.manage` and to the plan's requester
 * when the requester is a console user. Every other reader gets the structure
 * with `order: null, order_redacted: true`. MCP keeps the participant rule.
 */
export function consoleOrderVisible(plan: Pick<PlanHead, 'requester'>, viewer: ConsoleOrderViewer): boolean {
  if (viewer.manage) return true;
  const requester = plan.requester as { kind?: string; id?: string } | null;
  return requester?.kind === 'admin' && requester.id === String(viewer.userId);
}

/** The full detail, without tokens; `order` is the decrypted verbatim order, or null when redacted. */
export function detail(snapshot: OwnerStateSnapshot, view: PlanView, order: string | null, now = Date.now()) {
  const plan = view.plan;
  const blockers = plan.state === 'completed' ? null : planBlockers(view);
  return {
    plan: planSummary(plan),
    list: listRow(snapshot, view, now),
    brief: plan.state === 'completed' ? null : renderPlanBrief(view, { role: 'none' }),
    base: {
      title: plan.title,
      slug: plan.slug,
      project: projectOf(snapshot, plan.projectId),
      card_ref: plan.cardRef,
      requester: plan.requester,
      order,
      order_redacted: order === null,
      order_sha256: plan.orderSha256,
      order_source: plan.orderSource,
      repo: plan.repo,
      host_ids: plan.hostIds,
      rules: plan.rules,
      created_by: plan.createdBy,
      created_at: plan.createdAt,
    },
    start: plan.startState,
    target: plan.target,
    coordinator: coordinatorView(snapshot, plan, now),
    steps: view.steps.map((step) => ({ ...stepView(step, view.handoffs), ready: isReady(step, view.steps, view.decisions), waiting_on: waitingOn(step, view.steps, view.decisions) })),
    // The board stores the group under a key of its own; a group answer has to name that one.
    decisions: view.decisions.map((decision) => ({ ...decisionView(decision), board_batch_key: boardBatchKey(plan, decision.batchKey) })),
    complaints: view.complaints.map((complaint) => complaintView(complaint, view.steps)),
    ledger: view.ledger.map((entry) => ledgerView(entry, view.steps)),
    handoffs: view.handoffs.map(handoffView),
    journal_tail: plan.journalTail,
    blockers,
    complete_ready: blockers ? !hasBlockers(blockers) : null,
    force_close: plan.forceClose,
    report: (plan as unknown as { report?: unknown }).report ?? null,
  };
}
