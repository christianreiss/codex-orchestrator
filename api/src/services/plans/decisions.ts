/**
 * Plan decisions (D8). A decision is a plan object; asking the operator stages
 * a card #3 question in the same command (`questions.ts`) and moves the
 * decision to `asked`. While it is asked the question settles it: the plan side
 * only `decide`s, `withdraw`s or `record_answer`s a decision that is not asked.
 * Asking needs a plan with a project and the project board on
 * (`plan_question_unavailable` otherwise).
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
import { askDecisions, planBoardActor } from './questions.js';
import { randomUUID } from 'node:crypto';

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
  if (args.action === 'ask') return askCommand(work, caller, plan, decisions, actor, args, deps);
  if (!args.decision) throw planErrors.validation(`${args.action} needs decision`, 'decision');
  const decision = decisions.find((row) => row.decisionKey === args.decision);
  if (!decision) throw planErrors.notFound('Decision');
  if (decision.state === 'asked') throw planErrors.decisionAsked(decision.questionRef);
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

/**
 * `ask`: one decision (`decision`), a list (`decisions`) or every open decision
 * of a batch (`batch_key`). The first form asks quietly (the console inbox and
 * the question notice); a list or a batch is a batch and also goes to the portal
 * as one message (`portal`, sent after the command committed).
 */
function askCommand(work: PlanWork, caller: PlanCaller, plan: PlanHead, decisions: DecisionRow[], actor: PlanActor, args: z.infer<typeof planDecisionInput>, deps: PlanDeps) {
  const selectors = [args.decision, args.decisions, args.decision ? undefined : args.batch_key].filter((value) => value !== undefined);
  if (selectors.length !== 1) throw planErrors.validation('ask needs exactly one of decision, decisions or batch_key', 'decision');
  let chosen: DecisionRow[];
  if (args.decision) {
    const one = decisions.find((row) => row.decisionKey === args.decision);
    if (!one) throw planErrors.notFound('Decision');
    chosen = [one];
  } else if (args.decisions) {
    chosen = args.decisions.map((key) => {
      const one = decisions.find((row) => row.decisionKey === key);
      if (!one) throw planErrors.notFound('Decision');
      return one;
    });
    if (new Set(chosen.map((row) => row.id)).size !== chosen.length) throw planErrors.validation('decisions lists a decision twice', 'decisions');
  } else {
    chosen = decisions.filter((row) => row.batchKey === args.batch_key && row.state === 'open');
    if (!chosen.length) throw planErrors.validation(`No open decision in batch ${args.batch_key}`, 'batch_key');
  }
  for (const one of chosen) {
    if (one.state === 'asked') throw planErrors.decisionAsked(one.questionRef);
    if (one.state !== 'open') throw planErrors.transition(one.state, 'asked', []);
  }
  if (args.expected_revision !== undefined && args.decision)
    assertRevision(`Decision ${chosen[0]!.decisionKey}`, args.expected_revision, chosen[0]!, decisionCurrent(chosen[0]!));
  if (plan.projectId === null) throw planErrors.projectRequired();
  const batch = !args.decision;
  const promptId = batch ? randomUUID() : undefined;
  const display = work.ctx.snapshot.addresses.get(caller.addressId);
  const asked = askDecisions(work, plan, chosen, planBoardActor(caller, display?.displayAlias || display?.launchName || caller.addressId), actor, { portalPromptId: promptId });
  const last = asked[asked.length - 1]!.decision;
  return planAck(work, plan.id, { kind: 'decision', key: last.decisionKey, revision: last.revision, status: 'asked' }, deps.baseUrl, {
    asked: asked.map((entry) => ({ decision_key: entry.decision.decisionKey, question_id: entry.question_id, revision: entry.decision.revision })),
    ...(promptId ? { portal: { prompt_id: promptId, decision_keys: asked.map((entry) => entry.decision.decisionKey), state: 'pending' } } : {}),
  });
}
