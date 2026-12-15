/**
 * Plan event notices (§4.4): one informational bus message to the agent a plan
 * event concerns, carrying one line and that agent's current brief. The
 * receiver treats it like `ACCOUNT/1`: no reply is needed.
 *
 * Sent after the owner command committed and best effort: a failed notice
 * never undoes a plan write. The notice id is derived from the plan, its
 * journal sequence and the address, so a retried write collapses into the
 * message already queued (`noticeAddresses` deduplicates per target).
 *
 * Wired here: a step of a separate assignee was reopened or blocked by
 * somebody else. The coordinator's notices (decision answered or overridden,
 * human review, operator complaint, coordination reassigned) are derived from
 * committed changes in `notice-events.ts`, which calls `noticePlanAddress`.
 */
import { sha256Hex } from '../../security/hash.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { PlanHead, StepRow } from './contract.js';
import { renderPlanBrief, type BriefViewer } from './brief.js';
import { planRolesFor } from './module.js';
import { plansEnabledIn } from './reinject.js';
import { liveView } from './store.js';

/** `noticeAddresses` of the agent messaging service: ids, body, idempotent notice id. */
export type PlanNotifier = (addressIds: string[], content: string, noticeId: string) => Promise<unknown>;

/** A UUID-shaped id (the bus column is char(36)) derived from `plan:<id>:<journal_seq>:<address>`. */
export function planNoticeId(planId: string, journalSeq: number, addressId: string): string {
  const h = sha256Hex(`plan:${planId}:${journalSeq}:${addressId}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The viewer an address is in this plan: coordinator, assignee of its steps, or none. */
function viewerOf(snapshot: OwnerStateSnapshot, plan: PlanHead, addressId: string): BriefViewer {
  const entry = planRolesFor(snapshot, addressId).find((row) => row.plan.id === plan.id);
  return entry ? { role: entry.role, stepKeys: entry.stepKeys } : { role: 'none' };
}

/** The notice body: `PLAN/1 notice: <line>`, then the brief as this address sees it. */
export function planNoticeContent(snapshot: OwnerStateSnapshot, plan: PlanHead, addressId: string, line: string): string {
  const brief = renderPlanBrief(liveView(snapshot, plan), viewerOf(snapshot, plan, addressId));
  return `PLAN/1 notice: ${line} Informational; no reply needed.\n${brief}`;
}

/** Send one plan event notice to one address. Never throws; skipped while the module is off. */
export async function noticePlanAddress(
  notify: PlanNotifier | undefined,
  snapshot: OwnerStateSnapshot,
  plan: PlanHead,
  addressId: string,
  line: string,
): Promise<boolean> {
  if (!notify || !plansEnabledIn(snapshot) || plan.state === 'completed') return false;
  try {
    await notify([addressId], planNoticeContent(snapshot, plan, addressId, line), planNoticeId(plan.id, plan.journalSeq, addressId));
    return true;
  } catch {
    return false;
  }
}

/**
 * After a step command: tell the step's assignee when somebody else moved its
 * step into `reopened` or `blocked`. The assignee's own moves need no notice.
 */
export async function noticeStepMoved(
  notify: PlanNotifier | undefined,
  snapshot: OwnerStateSnapshot,
  before: Pick<StepRow, 'id' | 'status'> | undefined,
  callerAddressId: string,
): Promise<boolean> {
  if (!before) return false;
  const step = snapshot.table('planSteps').get(before.id) as StepRow | undefined;
  if (!step || step.status === before.status || (step.status !== 'reopened' && step.status !== 'blocked')) return false;
  const assignee = step.assigneeAddressId;
  if (!assignee || assignee === callerAddressId) return false;
  const plan = snapshot.table('plans').get(step.planId) as PlanHead | undefined;
  if (!plan) return false;
  const line = step.status === 'reopened' ? `your step ${step.stepKey} was reopened.` : `your step ${step.stepKey} was blocked.`;
  return noticePlanAddress(notify, snapshot, plan, assignee, line);
}
