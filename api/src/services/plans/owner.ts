/**
 * The plan write contract (D4) on the control-plane owner:
 *
 * - one owner command per action, principal `agent:<address>` and id = the
 *   caller's `request_id`, so a retry from a resumed session of the same address
 *   replays the stored result (`control_plane_command_receipts`), a reused id
 *   with another payload is `command_id_conflict`, and a 14-day-old one is
 *   `command_result_expired`;
 * - every refusal happens in `prepare` against the draft, so `dry_run` (the same
 *   `prepare` over a discarded draft) refuses exactly like the real call and
 *   consumes no `request_id`;
 * - `replayed` is derived from the owner revision stored in the result.
 *
 */
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { mutateOwnerState, type OwnerMutationContext, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { Json, Revision } from '../../control-plane/commands.js';
import { sha256Hex } from '../../security/hash.js';
import { ownerDryRun } from '../../control-plane/state/dry-run.js';
import { nowIso } from '../../util/timestamp.js';
import { IN_REVIEW_HINT, OTHER_REVIEWER_HINT } from './steps.js';
import { planErrors, type HandoffRow, type PlanActor, type PlanHead, type StepRow, type TokenRef } from './contract.js';

/** The calling agent, resolved from the transport's native principal; never from tool arguments. */
export interface PlanCaller {
  principal: string;
  addressId: string;
  sessionId: string;
  bindingGeneration: number;
  hostId: number;
  engine: string;
  /** Throws when the native session no longer authorizes this caller. */
  revalidate(snapshot: OwnerStateSnapshot): void;
}

export type OwnedPlanTable = 'plans' | 'planSteps' | 'planHandoffs' | 'planComplaints' | 'planDecisions' | 'planLedgerEntries';
export type ColdPlanTable = 'planChecks' | 'planJournal' | 'planRevisions';

/** The draft plus its SQL, staged together: every owned change is one draft upsert and one SQL write. */
export class PlanWork {
  constructor(
    readonly ctx: OwnerMutationContext,
    readonly now: string,
    readonly dryRun: boolean,
  ) {}

  get<K extends OwnedPlanTable>(table: K, id: string): StateRow<K> | undefined {
    return this.ctx.draft.get(table, id) as StateRow<K> | undefined;
  }

  byPlan<K extends Exclude<OwnedPlanTable, 'plans'>>(table: K, planId: string): StateRow<K>[] {
    return [...this.ctx.draft.table(table).by('planId' as never, planId as never)] as StateRow<K>[];
  }

  get snapshot(): OwnerStateSnapshot {
    return this.ctx.draft.view();
  }

  insert<K extends OwnedPlanTable>(table: K, row: (typeof schema)[K]['$inferInsert']): void {
    this.ctx.draft.upsert(table, row as never);
    const values = structuredClone(row);
    this.ctx.write(async (tx) => {
      await tx.insert(schema[table] as typeof schema.plans).values(values as never);
    });
  }

  patch<K extends OwnedPlanTable>(table: K, id: string, patch: Partial<(typeof schema)[K]['$inferSelect']>): StateRow<K> {
    const current = this.get(table, id);
    if (!current) throw new Error(`Missing ${table} row ${id} in plan command`);
    const next = { ...current, ...patch, updatedAt: this.now } as StateRow<K>;
    this.ctx.draft.upsert(table, next as never);
    const values = structuredClone({ ...patch, updatedAt: this.now });
    const target = schema[table] as typeof schema.plans;
    this.ctx.write(async (tx) => {
      await tx.update(target).set(values as never).where(eq(target.id, id));
    });
    return next;
  }

  /** Archive only: completion moves child rows into the cold `final` snapshot (D2). */
  removePlanRows(table: Exclude<OwnedPlanTable, 'plans'>, planId: string): void {
    for (const row of this.byPlan(table, planId)) this.ctx.draft.removeRow(table, row as never);
    const target = schema[table] as typeof schema.planSteps;
    this.ctx.write(async (tx) => {
      await tx.delete(target).where(eq(target.planId, planId));
    });
  }

  cold<K extends ColdPlanTable>(table: K, row: (typeof schema)[K]['$inferInsert']): void {
    const values = structuredClone(row);
    this.ctx.write(async (tx) => {
      await tx.insert(schema[table] as typeof schema.planChecks).values(values as never);
    });
  }
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

const TOKEN_FIELDS = ['coordinator_token', 'handoff_token', 'claim_token'] as const;

/**
 * The receipt payload: the normalized arguments, never `request_id` or `dry_run`,
 * and a digest instead of any token. A replay must present the same credential;
 * another token under the same id is a `command_id_conflict`.
 */
export function commandPayload(args: Record<string, unknown>): Json {
  const payload: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) {
    if (name === 'request_id' || name === 'dry_run' || value === undefined) continue;
    payload[name] = (TOKEN_FIELDS as readonly string[]).includes(name) || name === 'token' ? sha256Hex(String(value)) : value;
  }
  return JSON.parse(JSON.stringify(payload)) as Json;
}

/** A dry run shows no token, not even inside a brief: nothing was stored under it. */
function withoutTokens(result: Record<string, unknown>): Record<string, unknown> {
  let text = JSON.stringify(result);
  for (const field of TOKEN_FIELDS) {
    const value = result[field];
    if (typeof value === 'string' && value) text = text.split(value).join('<dry-run>');
  }
  const out = JSON.parse(text) as Record<string, unknown>;
  for (const field of TOKEN_FIELDS) if (field in out) out[field] = null;
  return out;
}

export async function runPlanCommand<T extends Record<string, unknown>>(options: {
  runtime: OwnerRuntime;
  caller: PlanCaller;
  requestId: string;
  kind: string;
  payload: Json;
  dryRun?: boolean;
  prepare(work: PlanWork): T | Promise<T>;
}): Promise<Record<string, unknown>> {
  const { runtime, caller } = options;
  runtime.assertOwner();
  if (options.dryRun) {
    caller.revalidate(runtime.state.snapshot());
    // The shared dry-run runner (card #3): a draft of the current snapshot, discarded; effects are collected, not enqueued.
    const run = await ownerDryRun(runtime, (context) => options.prepare(new PlanWork(context, nowIso(), true)));
    return { ...withoutTokens(run.result), dry_run: true };
  }
  return executePlanCommand(runtime, {
    principal: caller.principal,
    requestId: options.requestId,
    kind: options.kind,
    payload: options.payload,
    authorize: (snapshot) => caller.revalidate(snapshot),
    prepare: options.prepare,
  });
}

/**
 * One durable plan command under an explicit principal (`agent:<address>` for
 * tools, `admin:<user>` for console routes): the receipt is keyed by
 * `(principal, request_id)`, and `replayed` is derived from the owner revision
 * stored in the result.
 */
export async function executePlanCommand<T extends Record<string, unknown>>(
  runtime: OwnerRuntime,
  options: {
    principal: string;
    requestId: string;
    kind: string;
    payload: Json;
    authorize?(snapshot: OwnerStateSnapshot): void;
    prepare(work: PlanWork): T | Promise<T>;
  },
): Promise<Record<string, unknown>> {
  let seen: Revision | undefined;
  const out = (await mutateOwnerState(runtime, {
    kind: `plan.${options.kind}`,
    principal: options.principal,
    id: options.requestId,
    payload: options.payload,
    ...(options.authorize ? { authorize: options.authorize } : {}),
    async prepare(context) {
      seen = context.revision;
      // The receipt stores canonical JSON; a round trip drops undefined fields instead of refusing them.
      const result = JSON.parse(JSON.stringify(await options.prepare(new PlanWork(context, nowIso(), false)))) as T;
      return { ...result, command_revision: { epoch: context.revision.epoch, sequence: String(context.revision.sequence) } } as unknown as Json;
    },
  })) as Record<string, unknown>;
  const stored = out.command_revision as { epoch?: string; sequence?: string } | undefined;
  const replayed = !seen || !stored || stored.epoch !== seen.epoch || stored.sequence !== String(seen.sequence);
  const { command_revision: _revision, ...rest } = out;
  return { ...rest, replayed };
}

// ── tokens (D5) ────────────────────────────────────────────────────────────

export interface TokenInput {
  coordinator_token?: string;
  handoff_token?: string;
  claim_token?: string;
}

export type TokenRole =
  | { kind: 'coordinator'; ref: TokenRef }
  | { kind: 'handoff'; ref: TokenRef; handoff: HandoffRow; step: StepRow }
  | { kind: 'claim'; ref: TokenRef; step: StepRow };

/** The refusal for a claim or work token whose step went to review: the token ended there, nothing was lost or rotated. */
function endedInReview(step: StepRow, review: boolean | undefined): Error {
  return review
    ? planErrors.tokenInvalid('A token that worked on the step cannot review it.', OTHER_REVIEWER_HINT)
    : planErrors.stepInReview({ step_key: step.stepKey, status: step.status, revision: step.revision }, IN_REVIEW_HINT);
}

/**
 * Resolve whichever single token the caller presented against the plan's
 * current state. A review hand-off token may only review its step (D5), so
 * every other operation refuses it unless `review` is set.
 */
export function resolveToken(work: PlanWork, plan: PlanHead, caller: PlanCaller, input: TokenInput, options: { review?: boolean } = {}): TokenRole {
  const given = TOKEN_FIELDS.filter((field) => input[field]);
  if (given.length === 0) throw planErrors.tokenRequired('a coordinator, hand-off or claim token');
  if (given.length > 1) throw planErrors.validation('Present exactly one token', given.join(','));
  if (input.coordinator_token) {
    if (!plan.coordinatorTokenHash || sha256Hex(input.coordinator_token) !== plan.coordinatorTokenHash || plan.coordinatorAddressId !== caller.addressId)
      throw planErrors.tokenInvalid('The coordinator token is wrong or was rotated.');
    return { kind: 'coordinator', ref: { kind: 'coordinator', generation: plan.coordinatorGeneration } };
  }
  if (input.handoff_token) {
    const hash = sha256Hex(input.handoff_token);
    const handoff = work.byPlan('planHandoffs', plan.id).find((row) => row.tokenHash === hash);
    const worked = handoff?.purpose === 'work' && handoff.state !== 'active' ? work.get('planSteps', handoff.stepId) : undefined;
    if (worked?.status === 'review') throw endedInReview(worked, options.review);
    if (!handoff || handoff.state !== 'active')
      throw planErrors.tokenInvalid(handoff ? `The hand-off token is ${handoff.state}.` : 'The hand-off token is not valid for this plan.');
    if (handoff.purpose === 'review' && !options.review) throw planErrors.tokenInvalid('A review hand-off token may only call plan_review for its step.');
    const step = work.get('planSteps', handoff.stepId)!;
    return { kind: 'handoff', handoff, step, ref: { kind: 'handoff', id: handoff.id, label: handoff.label, purpose: handoff.purpose as 'work' | 'review', step_id: handoff.stepId } };
  }
  const hash = sha256Hex(input.claim_token!);
  const step = work.byPlan('planSteps', plan.id).find((row) => row.claimTokenHash === hash);
  if (step?.status === 'review' && step.assigneeAddressId === caller.addressId) throw endedInReview(step, options.review);
  if (!step || step.assigneeAddressId !== caller.addressId || !['in_progress', 'blocked'].includes(step.status))
    throw planErrors.tokenInvalid('The claim token is not valid for an active claim of this address.');
  return { kind: 'claim', step, ref: { kind: 'claim', step_id: step.id, generation: step.claimGeneration } };
}

export function requireCoordinator(role: TokenRole): void {
  if (role.kind !== 'coordinator') throw planErrors.tokenInvalid('Only the coordinator token may do this.');
}

/** A hand-off or claim token acts only on its own step; the coordinator acts on every step. */
export function requireStepToken(role: TokenRole, step: StepRow, purposes: ReadonlyArray<'work' | 'review'> = ['work']): void {
  if (role.kind === 'coordinator') return;
  if (role.kind === 'claim' && role.step.id === step.id) return;
  if (role.kind === 'handoff' && role.handoff.stepId === step.id && purposes.includes(role.handoff.purpose as 'work' | 'review')) return;
  throw planErrors.tokenInvalid('This token belongs to another step or purpose.');
}

export function actorFor(caller: PlanCaller, role?: TokenRole): PlanActor {
  return {
    kind: 'agent',
    id: caller.addressId,
    session_id: caller.sessionId,
    binding_generation: caller.bindingGeneration,
    host_id: caller.hostId,
    engine: caller.engine,
    ...(role?.kind === 'handoff' ? { handoff_label: role.handoff.label } : {}),
    ...(role ? { token: role.ref } : {}),
  };
}

export function assertRevision(object: string, expected: number | undefined, current: { revision: number }, view: unknown): void {
  if (expected === undefined) throw planErrors.validation(`expected_revision is required to change this ${object.toLowerCase()}`, 'expected_revision');
  if (expected !== current.revision) throw planErrors.revision(object, expected, view);
}

// ── shared command helpers ─────────────────────────────────────────────────

/** The plan a command acts on, read from the draft. Completed plans accept no writes. */
export function loadOpenPlan(work: PlanWork, ref: string): PlanHead {
  const plans = work.ctx.draft.table('plans');
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const plan = (UUID.test(ref) ? plans.get(ref.toLowerCase()) : plans.by('slug', ref.toLowerCase())[0]) as PlanHead | undefined;
  if (!plan) throw planErrors.notFound();
  if (plan.state === 'completed') throw planErrors.state('completed', 'it accepts no more changes');
  return plan;
}

export function loadStep(work: PlanWork, plan: PlanHead, key: string): StepRow {
  const step = work.byPlan('planSteps', plan.id).find((row) => row.stepKey === key);
  if (!step) throw planErrors.notFound('Step');
  return step;
}

/** The compact acknowledgement every write returns (§4.1). */
export function planAck(
  work: PlanWork,
  planId: string,
  object: { kind: string; key?: string; revision?: number; status?: string },
  baseUrl: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const plan = work.get('plans', planId)!;
  return {
    plan_id: plan.id,
    slug: plan.slug,
    revision: plan.revision,
    object: object.kind,
    ...(object.key !== undefined ? { object_key: object.key } : {}),
    object_revision: object.revision ?? null,
    status: object.status ?? plan.state,
    journal_seq: plan.journalSeq,
    report_url: `${(baseUrl ?? '').replace(/\/+$/, '')}/admin/plans/${plan.id}`,
    ...extra,
  };
}
