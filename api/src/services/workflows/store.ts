import {holderGoneAt} from '../../control-plane/state/owner-liveness.js';
import {nativeClaimAttachment} from '../../control-plane/state/resource-claims.js';
import {workflowState,workflowOwnerContext,workflowOwnerRuntime,publishWorkflowRow,patchWorkflowRow} from './owner.js';
import { randomUUID, randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  workflowRuns,
  workflowRunTasks,
  workflowRunMembers,
  workflowRunEvents,
  workflowVersions,
  workflowTaskAttempts,
  workflows,
} from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import {
  canonical,
  documentDiff,
  digest,
  type WorkflowActor,
  type WorkflowDocument,
  type WorkflowEvidence,
  type WorkflowTx,
} from './contract.js';
export type Run = typeof workflowRuns.$inferSelect;
export type Task = typeof workflowRunTasks.$inferSelect;
export type Member = typeof workflowRunMembers.$inferSelect;
export type Definition = typeof workflows.$inferSelect;
export type Session = { tx: WorkflowTx; actor: WorkflowActor; now: string };
export const expired = (until: string | null, now: string) => !until || until <= now;
export const agentRecord = (actor: WorkflowActor) => ({ ...actor });
export const isSameBinding = (member: Member, actor: WorkflowActor) =>
  member.agentAddressId === actor.address_id &&
  member.sessionId === actor.session_id &&
  member.bindingGeneration === actor.binding_generation;
export function requireAgent(actor: WorkflowActor) {
  if (actor.kind !== 'agent' || !actor.address_id || !actor.session_id || !actor.binding_generation)
    throw new ForbiddenError('An authenticated agent binding is required', 'workflow_agent_required');
}
export function expect(actual: number, wanted: number, code: string) {
  if (actual !== wanted)
    throw new ConflictError('State changed; read the current version before retrying', code, {
      current_version: actual,
    });
}
export async function lockRun(id: string) {
  const state=workflowState();
  const run = structuredClone(state.table('workflowRuns').get(id));
  if (!run) throw new NotFoundError('Workflow run not found', 'workflow_run_not_found');
  return run;
}
export async function members(run: Run) {
  const state=workflowState();return structuredClone([...state.table('workflowRunMembers').by('runId',run.id)]);
}
export async function member(ctx: Session, run: Run) {
  requireAgent(ctx.actor);
  const list = await members(run);
  const found = list.find((m) => m.status === 'active' && isSameBinding(m, ctx.actor));
  if (!found)
    throw new ForbiddenError(
      'Active membership with the same session binding is required',
      'workflow_member_required',
    );
  return found;
}
export function assertPreparationReady(run: Run) {
  const p = run.preparation;
  if (p && (p.phase !== 'ready' || !p.summary || p.confirmation?.summary_revision !== p.summary.revision))
    throw new ConflictError('Confirm the current workflow summary before execution', 'workflow_confirmation_required');
}
export function mutable(run: Run) {
  if (run.status === 'completed')
    throw new ConflictError('Completed runs are immutable', 'workflow_run_completed');
}
export async function coordinator(
  ctx: Session,
  run: Run,
  generation: number | undefined,
  adminAllowed = false,
) {
  mutable(run);
  if (adminAllowed && ctx.actor.kind === 'admin') return;
  await member(ctx, run);
  if (
    run.coordinatorAddressId !== ctx.actor.address_id ||
    generation !== run.coordinatorGeneration ||
    !sameCoordinatorConnection(ctx, run)
  )
    throw new ConflictError('Coordination was lost or its generation changed', 'workflow_coordinator_lost');
}
export async function pinned(run: Run) {
  const state=workflowState();const row=state.table('workflowVersions').get(run.workflowVersionId);if(!row)throw new NotFoundError('Pinned workflow version missing');return structuredClone(row.document) as WorkflowDocument;
}
export async function tasks(run: Run) {
  const state=workflowState();return structuredClone([...state.table('workflowRunTasks').by('runId',run.id)].sort((a,b)=>a.position-b.position));
}
export const clearClaim = {
  claimOwnerAddressId: null,
  claimSessionId: null,
  claimBindingGeneration: null,
  claimTokenHash: null,
  claimNativeInstanceId: null,
  claimRecovery: 0,
};
export async function event(ctx: Session, run: Run, type: string, detail: Record<string, unknown>) {
  run.eventSequence++;
  patchWorkflowRow('workflowRuns',run.id,{eventSequence:run.eventSequence,updatedAt:ctx.now});
  await ctx.tx
    .update(workflowRuns)
    .set({ eventSequence: run.eventSequence, updatedAt: ctx.now })
    .where(eq(workflowRuns.id, run.id));
  const row={
    id: randomUUID(),
    runId: run.id,
    sequence: run.eventSequence,
    type,
    detail,
    actor: agentRecord(ctx.actor),
    createdAt: ctx.now,
  };
  await ctx.tx.insert(workflowRunEvents).values(row);
  const active=workflowOwnerContext();
  const source=detail.source as {knowledge_id?:string}|undefined;
  if(type==='note.knowledge'&&source?.knowledge_id){
    for(const old of active.command.draft.table('workflowRunEvents').by('runId',run.id)){const oldSource=old.detail.source as {knowledge_id?:string}|undefined;if(oldSource?.knowledge_id===source.knowledge_id&&(old.detail.task_id??null)===(detail.task_id??null)&&old.actor.address_id===row.actor.address_id&&old.actor.session_id===row.actor.session_id&&old.actor.binding_generation===row.actor.binding_generation)active.command.draft.remove('workflowRunEvents',old.id);}
    publishWorkflowRow('workflowRunEvents',row);
  }
}
export async function patchRun(ctx: Session, run: Run, patch: Partial<Run>) {
  if(patch.status==='completed'){const active=workflowOwnerContext();for(const row of active.command.draft.table('workflowRunEvents').by('runId',run.id)??[])active.command.draft.remove('workflowRunEvents',row.id);}
  Object.assign(run, patch, { version: run.version + 1, updatedAt: ctx.now });
  patchWorkflowRow('workflowRuns',run.id,{...patch,version:run.version,updatedAt:ctx.now});
  await ctx.tx
    .update(workflowRuns)
    .set({ ...patch, version: run.version, updatedAt: ctx.now })
    .where(eq(workflowRuns.id, run.id));
}
export async function patchTask(ctx: Session, t: Task, patch: Partial<Task>) {
  Object.assign(t, patch, { version: t.version + 1, updatedAt: ctx.now });
  patchWorkflowRow('workflowRunTasks',t.id,{...patch,version:t.version,updatedAt:ctx.now});
  await ctx.tx
    .update(workflowRunTasks)
    .set({ ...patch, version: t.version, updatedAt: ctx.now })
    .where(eq(workflowRunTasks.id, t.id));
}
/** Ends a claim without a result. What it started may still run, so its task needs reconciliation. */
export async function abandonClaim(ctx: Session, run: Run, t: Task, reason: string) {
  await patchTask(ctx, t, { ...clearClaim, status: 'uncertain', reason });
  for (const attempt of workflowState().table('workflowTaskAttempts').by('runId', run.id))
    if (attempt.taskId === t.taskId && attempt.attemptNo === t.attemptNo)
      patchWorkflowRow('workflowTaskAttempts', attempt.id, { status: 'uncertain' });
  await ctx.tx
    .update(workflowTaskAttempts)
    .set({ status: 'uncertain' })
    .where(
      and(
        eq(workflowTaskAttempts.runId, run.id),
        eq(workflowTaskAttempts.taskId, t.taskId),
        eq(workflowTaskAttempts.attemptNo, t.attemptNo),
      ),
    );
}
export function checkClaim(
  ctx: Session,
  t: Task,
  token: string | undefined,
  generation: number | undefined,
  recovery = false,
) {
  if (
    !token ||
    t.claimTokenHash !== digest(token) ||
    t.claimOwnerAddressId !== ctx.actor.address_id ||
    t.claimSessionId !== ctx.actor.session_id ||
    t.claimBindingGeneration !== ctx.actor.binding_generation ||
    t.claimGeneration !== generation ||
    !claimConnected(t) ||
    Boolean(t.claimRecovery) !== recovery
  )
    throw new ConflictError('Task claim was lost or belongs to another binding', 'workflow_claim_lost');
}
export function newClaim(ctx: Session, t: Task, recovery = false) {
  const proof=connectionActor(ctx);
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    patch: {
      claimOwnerAddressId: ctx.actor.address_id!,
      claimSessionId: ctx.actor.session_id!,
      claimBindingGeneration: ctx.actor.binding_generation!,
      claimGeneration: t.claimGeneration + 1,
      claimTokenHash: digest(token),
      claimNativeInstanceId: proof.instanceId,
      claimRecovery: recovery ? 1 : 0,
    },
  };
}
export function taskView(t: Task) {
  return {
    task_id: t.taskId,
    title: t.title,
    status: t.status,
    version: t.version,
    attempt_no: t.attemptNo,
    skip_reason: t.skipReason,
    reason: t.reason,
    claim: t.claimOwnerAddressId
      ? {
          owner_address_id: t.claimOwnerAddressId,
          generation: t.claimGeneration,
          recovery: !!t.claimRecovery,
        }
      : null,
  };
}
export function runView(run: Run, baseUrl: string) {
  return {
    run_id: run.id,
    workflow_id: run.workflowId,
    workflow_version: run.workflowVersion,
    workflow_sha256: run.workflowSha256,
    version: run.version,
    status: run.status,
    outcome: run.outcome,
    title: run.title,
    inputs: run.inputs,
    preparation: run.preparation ?? null,
    coordinator: run.coordinatorAddressId
      ? {
          address_id: run.coordinatorAddressId,
          generation: run.coordinatorGeneration,
          native_instance_id: run.coordinatorNativeInstanceId ?? null,
        }
      : null,
    cancel_requested: !!run.cancelRequested,
    report_url: `${baseUrl}/admin/workflows/runs/${run.id}`,
    communication: run.communication,
    summary: run.summary,
    criteria: run.criteria,
    results: run.results,
    open_items: run.openItems,
    created_at: run.createdAt,
    updated_at: run.updatedAt,
    started_at: run.startedAt,
    finished_at: run.finishedAt,
    completed_at: run.completedAt,
    event_sequence: run.eventSequence,
  };
}
/** Execution acknowledgements carry fences and outcomes, not the pinned instructions. */
export function compactRunMutation(result: Record<string, unknown>) {
  const fields = ['run_id', 'workflow_id', 'workflow_version', 'workflow_sha256', 'version', 'status',
    'outcome', 'coordinator', 'cancel_requested', 'report_url', 'event_sequence', 'task',
    'claim_token', 'claim_generation', 'sequence'];
  const preparation = result.preparation as Run['preparation'];
  return {
    ...Object.fromEntries(fields.filter((field) => field in result).map((field) => [field, result[field]])),
    compact: true,
    preparation: preparation ? {
      phase: preparation.phase,
      revision: preparation.revision,
      summary_revision: preparation.summary?.revision ?? null,
      confirmed_summary_revision: preparation.confirmation?.summary_revision ?? null,
    } : null,
  };
}
export async function dbNow() {
  return new Date().toISOString();
}
export async function definition(id: string) {
  const state=workflowState();const row=/^[0-9a-f-]{36}$/i.test(id)?state.table('workflows').get(id):state.table('workflows').all().find(r=>r.slug===id);if(!row)throw new NotFoundError('Workflow not found','workflow_not_found');return structuredClone(row);
}
export async function publish(
  ctx: Session,
  w: Definition,
  document: WorkflowDocument,
  reason: string,
  expected: number,
  sourceRunId: string | null = null,
) {
  expect(w.currentVersion, expected, 'workflow_version_conflict');
  const state=workflowState();
  const old = state.table('workflowVersions').get(w.currentVersionId);
  if (!old) throw new NotFoundError('Workflow head missing');
  const before = old.document as WorkflowDocument;
  if (canonical(before.goal) !== canonical(document.goal))
    throw new ConflictError(
      'The goal and success criteria are immutable; create another workflow',
      'workflow_goal_changed',
    );
  if (old.sha256 === digest(document)) return { version: old, changed: false };
  const row = {
    id: randomUUID(),
    workflowId: w.id,
    version: w.currentVersion + 1,
    previousVersionId: old.id,
    document: { ...document },
    sha256: digest(document),
    reason,
    diff: documentDiff(before, document),
    sourceRunId,
    actor: agentRecord(ctx.actor),
    createdAt: ctx.now,
  };
  publishWorkflowRow('workflowVersions',row);
  await ctx.tx.insert(workflowVersions).values(row);
  patchWorkflowRow('workflows',w.id,{currentVersion:row.version,currentVersionId:row.id,title:document.title,summary:document.summary,controlVersion:w.controlVersion+1,updatedAt:ctx.now});
  await ctx.tx
    .update(workflows)
    .set({
      currentVersion: row.version,
      currentVersionId: row.id,
      title: document.title,
      summary: document.summary,
      controlVersion: w.controlVersion + 1,
      updatedAt: ctx.now,
    })
    .where(eq(workflows.id, w.id));
  return { version: row, changed: true };
}

/** Evidence remains addressable across retries, including failed historical attempts. */
export async function knownEvidence(ctx: Session, run: Run) {
  const rows = await ctx.tx
    .select({ evidence: workflowTaskAttempts.evidence })
    .from(workflowTaskAttempts)
    .where(eq(workflowTaskAttempts.runId, run.id));
  return new Set(rows.flatMap((row) => (row.evidence ?? []).map((e) => (e as { id: string }).id)));
}

/** An evidence ID keeps the same meaning across the entire run. Recovery appends
 * evidence to its open attempt; it never erases the observations that made the
 * external outcome uncertain in the first place. */
export async function mergeAttemptEvidence(ctx: Session, run: Run, task: Task, incoming: WorkflowEvidence[]) {
  if (new Set(incoming.map((e) => e.id)).size !== incoming.length)
    throw new ValidationError('Evidence IDs must be unique', { param: 'evidence' });
  const attempts = await ctx.tx
    .select({
      taskId: workflowTaskAttempts.taskId,
      attemptNo: workflowTaskAttempts.attemptNo,
      evidence: workflowTaskAttempts.evidence,
    })
    .from(workflowTaskAttempts)
    .where(eq(workflowTaskAttempts.runId, run.id));
  const registry = new Map<string, WorkflowEvidence>();
  for (const attempt of attempts)
    for (const entry of (attempt.evidence ?? []) as WorkflowEvidence[]) registry.set(entry.id, entry);
  const current = attempts.find((a) => a.taskId === task.taskId && a.attemptNo === task.attemptNo);
  if (!current) throw new NotFoundError('Task attempt not found', 'workflow_attempt_not_found');
  const merged = [...(current.evidence ?? [])] as WorkflowEvidence[];
  for (const entry of incoming) {
    const existing = registry.get(entry.id);
    if (existing && canonical(existing) !== canonical(entry))
      throw new ValidationError(`Evidence ${entry.id} already names another observation; use a new ID`, {
        param: 'evidence',
      });
    if (!merged.some((e) => e.id === entry.id)) merged.push(entry);
  }
  if (merged.length > 200)
    throw new ValidationError('An attempt may retain at most 200 evidence entries', { param: 'evidence' });
  return merged;
}

interface OwnedConnectionActor{sessionId:string;binding:number;instanceId:string}
export function connectionActor(ctx:Session,actor:WorkflowActor=ctx.actor):OwnedConnectionActor{
 const owner=workflowOwnerRuntime(),state=workflowState();
 const session=state.sessions.get(actor.session_id??'');
 const attachment=session&&session.bindingGeneration===actor.binding_generation&&session.agentBusAddressId===actor.address_id&&!session.endedAt?nativeClaimAttachment(owner,session):undefined;
 if(!session||!attachment?.scope.native_instance_id)throw new ConflictError('A live exact native process attachment is required','workflow_native_attachment_required');
 return{sessionId:session.id,binding:session.bindingGeneration,instanceId:attachment.scope.native_instance_id};
}
export function coordinatorOwnership(ctx: Session, actor: WorkflowActor = ctx.actor) {
  const proof = connectionActor(ctx, actor);
  return {
    coordinatorSessionId: proof.sessionId,
    coordinatorBindingGeneration: proof.binding,
    coordinatorNativeInstanceId: proof.instanceId,
  };
}
/** The exact native process of this binding is attached right now. */
function connected(sessionId: string | null, binding: number | null, instanceId: string | null): boolean {
  const session = workflowState().sessions.get(sessionId ?? '');
  return Boolean(
    session &&
      session.bindingGeneration === binding &&
      instanceId &&
      nativeClaimAttachment(workflowOwnerRuntime(), session, instanceId),
  );
}
/**
 * Whether an open run's coordinator is connected right now (D-20): its exact
 * native process is attached, the same proof every coordinator mutation needs
 * (`coordinator`). Null when the run has no coordinator yet or is completed.
 * Call it inside a workflow read or command.
 */
export function coordinatorConnected(run: Pick<Run, 'status' | 'coordinatorAddressId' | 'coordinatorSessionId' | 'coordinatorBindingGeneration' | 'coordinatorNativeInstanceId'>): boolean | null {
  if (run.status === 'completed' || !run.coordinatorAddressId) return null;
  return connected(run.coordinatorSessionId, run.coordinatorBindingGeneration, run.coordinatorNativeInstanceId);
}
/**
 * Whether an open run's coordinator is gone, not just briefly detached (D-20):
 * its session ended or vanished, or it has been away for the reconnect grace
 * (`holderGoneAt`, which also waits that long after an owner restart). Only then
 * does the operator have to act; a blip reattaches by itself (rule C1).
 */
export function coordinatorGoneAt(run: Parameters<typeof coordinatorConnected>[0]): number | null {
  if (coordinatorConnected(run) !== false) return null;
  return holderGoneAt(workflowOwnerRuntime(), workflowState(), run.coordinatorSessionId ?? '');
}
export const claimConnected = (t: Task) =>
  connected(t.claimSessionId, t.claimBindingGeneration, t.claimNativeInstanceId);
const sameCoordinatorConnection = (ctx: Session, run: Run) =>
  run.coordinatorSessionId === ctx.actor.session_id &&
  run.coordinatorBindingGeneration === ctx.actor.binding_generation &&
  connected(run.coordinatorSessionId, run.coordinatorBindingGeneration, run.coordinatorNativeInstanceId);
