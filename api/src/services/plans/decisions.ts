/**
 * Plan decisions (D8). A decision is a plan object; asking the operator will
 * reference a card #3 question (package P4). Until that question package is on
 * this server, `ask` answers `plan_question_unavailable` and the decision stays
 * open; `decide`, `withdraw` and `record_answer` settle it here.
 *
 * Settling a decision unblocks the steps that were explicitly blocked on it in
 * the same command; readiness of `pending` steps is derived, so it needs no write.
 */
import type { z } from 'zod';
import { planErrors, type DecisionRow, type PlanActor, type PlanHead, type planDecisionInput } from './contract.js';
import { actorFor, assertRevision, loadOpenPlan, planAck, requireCoordinator, resolveToken, type PlanCaller, type PlanWork } from './owner.js';
import { stageJournal } from './journal.js';
import { flat } from './brief.js';
import { newDecisionRow, nextKey, type PlanDeps } from './structure.js';

const decisionCurrent = (decision: DecisionRow) => ({ decision_key: decision.decisionKey, state: decision.state, revision: decision.revision });

/** Steps blocked with `{kind: 'decision', ref: <key>}` return to the status they were blocked from. */
export function unblockDecisionSteps(work: PlanWork, plan: PlanHead, decisionKey: string, actor: PlanActor): string[] {
  const released: string[] = [];
  for (const step of work.byPlan('planSteps', plan.id)) {
    const reason = step.blockedReason as { kind?: string; ref?: string; previous?: string } | null;
    if (step.status !== 'blocked' || reason?.kind !== 'decision' || reason.ref !== decisionKey) continue;
    work.patch('planSteps', step.id, { status: reason.previous ?? 'pending', blockedReason: null, revision: step.revision + 1 });
    released.push(step.stepKey);
  }
  if (released.length) stageJournal(work, plan.id, actor, { kind: 'status', text: `decision ${decisionKey} settled; unblocked ${released.join(', ')}` });
  return released;
}

export function decisionCommand(work: PlanWork, caller: PlanCaller, args: z.infer<typeof planDecisionInput>, deps: PlanDeps) {
  const plan = loadOpenPlan(work, args.plan);
  const role = resolveToken(work, plan, caller, { coordinator_token: args.coordinator_token });
  requireCoordinator(role);
  const actor = actorFor(caller, role);
  const decisions = work.byPlan('planDecisions', plan.id);
  if (args.action === 'open') {
    if (!args.title || !args.question) throw planErrors.validation('open needs title and question', 'title');
    const key = args.decision ?? nextKey('D-', decisions.map((row) => row.decisionKey));
    if (decisions.some((row) => row.decisionKey === key)) throw planErrors.validation(`Decision ${key} exists`, 'decision');
    const stepKeys = new Set(work.byPlan('planSteps', plan.id).map((step) => step.stepKey));
    work.insert('planDecisions', newDecisionRow(plan.id, {
      key,
      title: args.title,
      question: args.question,
      options: args.options,
      recommendation: args.recommendation,
      blocks: args.blocks,
      batch_key: args.batch_key,
      batch_group: args.batch_group,
    }, key, stepKeys, work.now));
    stageJournal(work, plan.id, actor, { kind: 'decision', text: `decision ${key} opened: ${flat(args.title, 200)}` });
    return planAck(work, plan.id, { kind: 'decision', key, revision: 1, status: 'open' }, deps.baseUrl);
  }
  if (!args.decision) throw planErrors.validation(`${args.action} needs decision`, 'decision');
  const decision = decisions.find((row) => row.decisionKey === args.decision);
  if (!decision) throw planErrors.notFound('Decision');
  if (decision.state === 'asked') throw planErrors.decisionAsked(decision.questionRef);
  if (args.action === 'ask') {
    if (decision.state !== 'open') throw planErrors.transition(decision.state, 'asked', []);
    if (plan.projectId === null) throw planErrors.projectRequired();
    // Card #3's question package (its P4) is not on this server yet; plans P4 wires stageQuestionAsk here.
    throw planErrors.questionUnavailable();
  }
  assertRevision(`Decision ${decision.decisionKey}`, args.expected_revision, decision, decisionCurrent(decision));
  if (decision.state !== 'open') throw planErrors.transition(decision.state, args.action === 'withdraw' ? 'withdrawn' : args.action === 'decide' ? 'decided' : 'answered', []);
  const options = decision.options as unknown as Array<{ id: string; label: string }>;
  const choice = args.choice_id ? options.find((option) => option.id === args.choice_id) : undefined;
  if (args.choice_id && !choice) throw planErrors.validation(`choice_id ${args.choice_id} is not one of the options`, 'choice_id');
  let state: string;
  let outcome: Record<string, unknown>;
  if (args.action === 'decide') {
    if (!args.reason) throw planErrors.validation('decide needs reason', 'reason');
    if (!choice && !args.text) throw planErrors.validation('decide needs choice_id or text', 'text');
    state = 'decided';
    outcome = { ...(choice ? { choice_id: choice.id } : {}), text: args.text ?? choice!.label, by: actor, at: work.now, source: 'agent', reason: args.reason };
  } else if (args.action === 'withdraw') {
    if (!args.reason) throw planErrors.validation('withdraw needs reason', 'reason');
    state = 'withdrawn';
    outcome = { text: 'withdrawn', by: actor, at: work.now, source: 'agent', reason: args.reason };
  } else {
    // "Confirmed by the operator directly in the terminal": recorded by the agent, labelled as such.
    if (!args.text) throw planErrors.validation('record_answer needs text', 'text');
    state = 'answered';
    outcome = { ...(choice ? { choice_id: choice.id } : {}), text: args.text, ...(args.quote ? { quote: args.quote } : {}), by: actor, at: work.now, source: 'conversation' };
  }
  const next = work.patch('planDecisions', decision.id, { state, outcome, revision: decision.revision + 1 });
  stageJournal(work, plan.id, actor, { kind: 'decision', text: `decision ${decision.decisionKey} ${state}: ${flat(outcome.text, 200)}` });
  const unblocked = unblockDecisionSteps(work, plan, decision.decisionKey, actor);
  return planAck(work, plan.id, { kind: 'decision', key: decision.decisionKey, revision: next.revision, status: state }, deps.baseUrl, { unblocked });
}
