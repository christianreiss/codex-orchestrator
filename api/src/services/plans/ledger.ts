/**
 * Resource ledger rules (D6). There is no delete: an entry only moves forward.
 *
 *   add ──► active ──mark_removed──► removed ──verify──► verified
 *             └──────────keep(reason)──► kept
 *
 * Completion accepts `verified`, and `kept` with an allowed reason class.
 */
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { planErrors, SERVER_LEDGER_KINDS, type LEDGER_FILTERS, type LedgerRow, type PlanActor, type TokenRef, type planLedgerInput } from './contract.js';
import { actorFor, assertRevision, loadOpenPlan, loadStep, planAck, requireCoordinator, resolveToken, type PlanCaller, type PlanWork, type TokenRole } from './owner.js';
import { stageJournal } from './journal.js';
import { assertServerRef } from './auto-ledger.js';
import { flat } from './brief.js';
import type { PlanDeps } from './structure.js';

export type LedgerAction = 'mark_removed' | 'verify' | 'keep';

const FROM: Record<LedgerAction, readonly string[]> = {
  mark_removed: ['active'],
  verify: ['removed'],
  keep: ['active', 'removed'],
};
const TO: Record<LedgerAction, string> = { mark_removed: 'removed', verify: 'verified', keep: 'kept' };

export function ledgerTarget(entry: Pick<LedgerRow, 'state'>, action: LedgerAction): string {
  if (!FROM[action].includes(entry.state)) throw planErrors.transition(entry.state, TO[action], legalFrom(entry.state));
  return TO[action];
}

function legalFrom(state: string): string[] {
  return (Object.keys(FROM) as LedgerAction[]).filter((action) => FROM[action].includes(state)).map((action) => TO[action]);
}

export function isServerKind(kind: string): boolean {
  return SERVER_LEDGER_KINDS.has(kind);
}

/** Agent kinds are verified by attestation, so the evidence (command and result excerpt) is mandatory. */
export function assertVerifyEvidence(entry: Pick<LedgerRow, 'kind' | 'serverRef'>, evidence: string | undefined): void {
  if (!evidence && !(isServerKind(entry.kind) && entry.serverRef))
    throw planErrors.validation('verify needs evidence: the command and an excerpt of its result', 'evidence');
}

/** Which keep reason classes are acceptable, and what each must name. */
export function assertKeep(reason: string, ref: string | undefined, text: string | undefined, operator: boolean): void {
  if (!text) throw planErrors.validation('keep needs text: why the resource stays', 'text');
  if ((reason === 'pending_merge' || reason === 'shared_baseline') && !ref)
    throw planErrors.validation(`${reason} needs ref: ${reason === 'pending_merge' ? 'the merge request or branch' : 'who inherits it'}`, 'ref');
  if (reason === 'operator_kept' && !operator)
    throw planErrors.validation('operator_kept is set only by the operator or a decision outcome; name the decision in ref', 'reason_class');
}

/** Ledger entries that still block completion. */
export function openLedger(entries: readonly LedgerRow[]): LedgerRow[] {
  return entries.filter((entry) => entry.state === 'active' || entry.state === 'removed');
}

/** The `state` filter of `plan_get` section ledger; without one, every entry. */
export function ledgerInState(entries: readonly LedgerRow[], state?: (typeof LEDGER_FILTERS)[number]): readonly LedgerRow[] {
  if (!state) return entries;
  return state === 'open' ? openLedger(entries) : entries.filter((entry) => entry.state === state);
}

const ledgerCurrent = (entry: LedgerRow) => ({ id: entry.id, kind: entry.kind, locator: entry.locator, state: entry.state, revision: entry.revision });

/** The creator's token, or the coordinator, may mark an entry removed. */
function mayMarkRemoved(role: TokenRole, entry: LedgerRow): boolean {
  if (role.kind === 'coordinator') return true;
  const created = (entry.createdBy as unknown as PlanActor).token as TokenRef | undefined;
  const mine = role.ref;
  if (!created || created.kind !== mine.kind) return false;
  if (created.kind === 'handoff' && mine.kind === 'handoff') return created.id === mine.id;
  if (created.kind === 'claim' && mine.kind === 'claim') return created.step_id === mine.step_id && created.generation === mine.generation;
  return false;
}

export function ledgerCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planLedgerInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const role = resolveToken(work, plan, caller, args);
  const actor = actorFor(caller, role);
  const entries = work.byPlan('planLedgerEntries', plan.id);
  if (args.action === 'add') {
    if (!args.kind || !args.locator || !args.purpose) throw planErrors.validation('add needs kind, locator and purpose', 'kind');
    if (args.server_ref && !isServerKind(args.kind)) throw planErrors.validation(`server_ref belongs to server kinds only, not ${args.kind}`, 'server_ref');
    if (args.server_ref) assertServerRef(work.ctx.draft, args.kind, args.server_ref);
    const hostId = args.host_id ?? null;
    const existing = entries.find((entry) => entry.state === 'active' && entry.kind === args.kind && entry.hostId === hostId && entry.locator === args.locator);
    if (existing) return planAck(work, plan.id, { kind: 'ledger', key: existing.id, revision: existing.revision, status: existing.state }, deps.baseUrl, { entry_id: existing.id, existing: true });
    const step = args.step ? loadStep(work, plan, args.step) : null;
    const id = randomUUID();
    work.insert('planLedgerEntries', {
      id,
      planId: plan.id,
      stepId: step?.id ?? null,
      kind: args.kind,
      locator: args.locator,
      hostId,
      purpose: args.purpose,
      serverRef: args.server_ref ?? null,
      origin: 'explicit',
      state: 'active',
      keep: null,
      verification: null,
      createdBy: actor as unknown as Record<string, unknown>,
      revision: 1,
      createdAt: work.now,
      updatedAt: work.now,
    });
    stageJournal(work, plan.id, actor, { kind: 'ledger', stepKey: step?.stepKey ?? null, text: `ledger add ${args.kind} ${flat(args.locator, 200)}` });
    return planAck(work, plan.id, { kind: 'ledger', key: id, revision: 1, status: 'active' }, deps.baseUrl, { entry_id: id, existing: false });
  }
  if (!args.entry) throw planErrors.validation(`${args.action} needs entry`, 'entry');
  const entry = entries.find((row) => row.id === args.entry);
  if (!entry) throw planErrors.notFound('Ledger_entry');
  assertRevision('Ledger entry', args.expected_revision, entry, ledgerCurrent(entry));
  const state = ledgerTarget(entry, args.action);
  let patch: Partial<LedgerRow>;
  if (args.action === 'mark_removed') {
    if (!mayMarkRemoved(role, entry)) throw planErrors.tokenInvalid('Only the token that added the entry, or the coordinator, may mark it removed.');
    patch = { state };
  } else if (args.action === 'verify') {
    requireCoordinator(role);
    assertVerifyEvidence(entry, args.evidence);
    patch = { state, verification: { method: 'agent', evidence: args.evidence ?? 'server_ref', by: actor, at: work.now } };
  } else {
    requireCoordinator(role);
    if (!args.reason_class) throw planErrors.validation('keep needs reason_class', 'reason_class');
    const decided = args.reason_class === 'operator_kept' && Boolean(args.ref) && work.byPlan('planDecisions', plan.id).some(
      (decision) => decision.decisionKey === args.ref && (decision.state === 'answered' || decision.state === 'decided'),
    );
    assertKeep(args.reason_class, args.ref, args.text, decided);
    patch = { state, keep: { reason_class: args.reason_class, ...(args.ref ? { ref: args.ref } : {}), text: args.text, by: actor, at: work.now } };
  }
  const next = work.patch('planLedgerEntries', entry.id, { ...patch, revision: entry.revision + 1 });
  stageJournal(work, plan.id, actor, {
    kind: 'ledger',
    text: `ledger ${entry.kind} ${flat(entry.locator, 160)} → ${state}${args.evidence ? `: ${flat(args.evidence, 200)}` : ''}`,
  });
  return planAck(work, plan.id, { kind: 'ledger', key: entry.id, revision: next.revision, status: next.state }, deps.baseUrl, { entry_id: entry.id });
}
