/**
 * Plan decisions on card #3's questions (D8, §4.6).
 *
 * - `askDecisions` records the decisions as `asked` and stages one board
 *   question per decision in the same owner command (`stageQuestionAsk`), so
 *   the plan row and its question commit together or not at all.
 * - The subject validators (`plan_decision`, `plan_step`) keep questions about
 *   plans consistent: a decision question is only created by plan_decision ask.
 * - The resolution hook settles the plan decision inside whichever command
 *   answered, decided or closed the question (console inbox, agent portal, the
 *   asking agent) and unblocks the steps waiting on it in that same command.
 *   `answered` can fire again for one question (a later decision point was
 *   decided); a repeat updates the same outcome and journals only a change.
 */
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import { nowIso } from '../../util/timestamp.js';
import { fieldError, validation } from '../board/errors.js';
import { boardModuleEnabled } from '../board/module.js';
import { isQuestionRecipient } from '../board/members.js';
import { agentPrincipal, adminPrincipal, type BoardActor } from '../board/principal.js';
import { stageQuestionAsk } from '../board/questions/ask.js';
import {
  registerQuestionResolutionHook,
  registerQuestionSubject,
  type QuestionChange,
  type QuestionResolution,
  type QuestionRow,
} from '../board/questions/blocking.js';
import { ROLE_OWNER } from '../admin-auth.js';
import { flat } from './brief.js';
import { planErrors, type DecisionRow, type PlanActor, type PlanHead } from './contract.js';
import { stageJournal } from './journal.js';
import { PlanWork, type PlanCaller } from './owner.js';
import { unblockDecisionSteps } from './decisions.js';

/** The part of a decision's `question_ref` plans own. `portal_prompt_id` links the one portal message that carries it. */
export interface QuestionRef {
  question_id: string;
  revision: number;
  portal_prompt_id?: string;
}

/** Contexts inside a plan ask: only `plan_decision ask` may create a question about a decision. */
const planAsks = new WeakSet<OwnerMutationContext>();

/** The board principal of a plan caller (the question's author). */
export function planBoardActor(caller: Pick<PlanCaller, 'addressId' | 'sessionId' | 'bindingGeneration' | 'hostId'>, display: string): BoardActor {
  return Object.freeze({
    principalId: agentPrincipal(caller.addressId),
    kind: 'agent',
    role: 'agent',
    channel: 'mcp',
    display,
    binding: Object.freeze({ hostId: caller.hostId, sessionId: caller.sessionId, bindingGeneration: caller.bindingGeneration, nativeInstanceId: null, worktreePath: null }),
  });
}

/** The plan actor a question principal (`admin:<id>`, `agent:<address>`) stands for. */
export function planActorOf(principalId: string | null | undefined): PlanActor {
  if (principalId?.startsWith('admin:')) return { kind: 'admin', id: principalId.slice('admin:'.length) };
  if (principalId?.startsWith('agent:')) return { kind: 'agent', id: principalId.slice('agent:'.length) };
  return { kind: 'system', id: principalId ?? 'question' };
}

/** The board batch key of a plan batch: unique per project even when two plans name their batches alike. */
export function boardBatchKey(plan: Pick<PlanHead, 'id'>, batchKey: string | null): string | null {
  return batchKey ? `p${plan.id.slice(0, 8)}:${batchKey}`.slice(0, 64) : null;
}

/**
 * Who a plan's questions go to: the requester when that is a console user who
 * may participate, otherwise the owner (the lowest-id active `owner` who may).
 */
export function planRecipient(snapshot: Parameters<typeof isQuestionRecipient>[0], plan: Pick<PlanHead, 'requester'>): string | null {
  const requester = plan.requester as { kind?: string; id?: string } | null;
  if (requester?.kind === 'admin' && requester.id && /^\d+$/.test(requester.id)) {
    const principal = adminPrincipal(Number(requester.id));
    if (isQuestionRecipient(snapshot, principal)) return principal;
  }
  const owners = snapshot
    .table('adminUsers')
    .all()
    .filter((user) => user.active === 1 && user.accessLevel === ROLE_OWNER && isQuestionRecipient(snapshot, adminPrincipal(user.id)))
    .sort((a, b) => a.id - b.id);
  return owners[0] ? adminPrincipal(owners[0].id) : null;
}

/** The question body the operator reads: title, the question, the options with their consequences. */
function questionBody(decision: DecisionRow): string {
  const options = decision.options as unknown as Array<{ id: string; label: string; consequence?: string }>;
  const lines = options.filter((option) => option.consequence).map((option) => `- ${option.label}: ${option.consequence}`);
  return [`${decision.decisionKey} ${decision.title}`, decision.question, ...(lines.length ? ['Optionen:', ...lines] : [])].join('\n\n').slice(0, 49_000);
}

export interface AskedDecision {
  decision: DecisionRow;
  question_id: string;
}

/**
 * Asks each decision: stages its board question and moves the decision to
 * `asked` with its `question_ref`, all in the running command. `portalPromptId`
 * (a batch) is recorded on every decision so a portal answer finds them.
 */
export function askDecisions(
  work: PlanWork,
  plan: PlanHead,
  decisions: DecisionRow[],
  actor: BoardActor,
  planActor: PlanActor,
  options: { portalPromptId?: string } = {},
): AskedDecision[] {
  if (plan.projectId === null) throw planErrors.projectRequired();
  if (!boardModuleEnabled(work.ctx.snapshot)) throw planErrors.questionUnavailable();
  const recipient = planRecipient(work.ctx.snapshot, plan);
  if (!recipient) throw planErrors.validation('No console user can be asked: the requester is not a console user who may participate, and no owner can either.', 'requester');
  const nowMs = Date.parse(work.now);
  const asked: AskedDecision[] = [];
  planAsks.add(work.ctx);
  try {
    for (const decision of decisions) {
      const choices = (decision.options as unknown as Array<{ id: string; label: string }>).map((option) => ({ id: option.id, label: option.label }));
      const recommendation = decision.recommendation as { choice_id: string; reason: string } | null;
      const placed = stageQuestionAsk(work.ctx, {
        actor,
        projectId: plan.projectId,
        subjectKind: 'plan_decision',
        subjectId: decision.id,
        body: questionBody(decision),
        recipientIds: [recipient],
        kind: 'decision',
        answerMode: choices.length ? 'choice_or_text' : 'text',
        choices,
        recommendedChoiceId: recommendation?.choice_id ?? null,
        recommendedReason: recommendation?.reason ?? null,
        batchKey: boardBatchKey(plan, decision.batchKey),
        batchTitle: decision.batchKey ? (decision.batchGroup ?? decision.batchKey).slice(0, 255) : null,
        nowMs,
      });
      const questionRef: QuestionRef = { question_id: placed.question_id, revision: placed.revision, ...(options.portalPromptId ? { portal_prompt_id: options.portalPromptId } : {}) };
      work.patch('planDecisions', decision.id, { state: 'asked', questionRef: questionRef as unknown as Record<string, unknown>, revision: decision.revision + 1 });
      asked.push({ decision: work.get('planDecisions', decision.id)!, question_id: placed.question_id });
    }
  } finally {
    planAsks.delete(work.ctx);
  }
  stageJournal(work, plan.id, planActor, { kind: 'decision', text: `asked ${asked.map((entry) => entry.decision.decisionKey).join(', ')}` });
  return asked;
}

// ── subjects ───────────────────────────────────────────────────────────────

const refuse = (field: string, message: string, next?: string) => validation([fieldError(field, 'not_member', message, next)]);

function planOf(ctx: OwnerMutationContext, planId: string, projectId: number): PlanHead {
  const plan = ctx.draft.table('plans').get(planId) as PlanHead | undefined;
  if (!plan || plan.projectId !== projectId || plan.state === 'completed') throw refuse('subject_id', 'This plan object is not in this project, or its plan is completed.');
  return plan;
}

function registerSubjects(): void {
  registerQuestionSubject('plan_decision', (ctx, subject) => {
    const decision = ctx.draft.table('planDecisions').get(subject.subjectId);
    if (!decision) throw refuse('subject_id', 'No plan decision with this id.', 'Ask plan decisions with plan_decision ask.');
    planOf(ctx, decision.planId, subject.projectId);
    if (!planAsks.has(ctx)) throw refuse('subject_kind', 'A plan decision is asked through plan_decision ask, which keeps the plan and its question together.', 'Call plan_decision with action ask.');
  });
  registerQuestionSubject('plan_step', (ctx, subject) => {
    const step = ctx.draft.table('planSteps').get(subject.subjectId);
    if (!step) throw refuse('subject_id', 'No plan step with this id.');
    planOf(ctx, step.planId, subject.projectId);
  });
}

// ── resolution ─────────────────────────────────────────────────────────────

const sameOutcome = (a: Record<string, unknown> | null, b: Record<string, unknown>): boolean =>
  Boolean(a) && ['choice_id', 'text', 'path', 'reason', 'source'].every((field) => a![field] === b[field]) && JSON.stringify(a!.by) === JSON.stringify(b.by);

/**
 * Settles the plan decision of a resolved question inside the resolving command
 * and unblocks the steps blocked on it. Throws nothing the board does not
 * expect: a failure here rolls the answer back.
 */
export function settleDecision(ctx: OwnerMutationContext, question: Readonly<QuestionRow>, change: QuestionChange, resolution?: QuestionResolution): void {
  const work = new PlanWork(ctx, nowIso(), false);
  const decision = work.get('planDecisions', question.subjectId);
  const ref = decision?.questionRef as QuestionRef | null | undefined;
  if (!decision || ref?.question_id !== question.id) return;
  const plan = work.get('plans', decision.planId);
  if (!plan) return;
  const options = decision.options as unknown as Array<{ id: string; label: string }>;
  const byId = resolution?.byId ?? question.outcomeById;
  const actor = planActorOf(byId);
  const path = resolution?.path ?? question.channel;
  const questionRef = { ...ref, revision: question.revision } as unknown as Record<string, unknown>;

  if (change === 'closed') {
    // Closed after an answer settled it: the decision keeps that answer. Closed unanswered: back to the coordinator.
    if (question.outcome === 'answered' || decision.state !== 'asked') return;
    work.patch('planDecisions', decision.id, { state: 'open', questionRef: null, outcome: null, revision: decision.revision + 1 });
    stageJournal(work, plan.id, actor, { kind: 'decision', text: `decision ${decision.decisionKey} question closed without a decision; open again${resolution?.text ? `: ${flat(resolution.text, 200)}` : ''}` });
    return;
  }

  const choiceId = resolution?.choiceId ?? question.outcomeChoiceId;
  const choice = choiceId ? options.find((option) => option.id === choiceId) : undefined;
  const textOf = resolution?.text || question.outcomeNote || choice?.label || 'answered';
  const state = change === 'decided' ? 'decided' : 'answered';
  const outcome: Record<string, unknown> = {
    ...(choice ? { choice_id: choice.id } : {}),
    text: textOf,
    by: actor,
    at: work.now,
    source: change === 'decided' ? 'agent' : 'question',
    path,
    question_id: question.id,
    ...(resolution?.acceptedRecommendation ? { accepted_recommendation: true } : {}),
    ...(change === 'decided' && resolution?.rationale ? { reason: resolution.rationale } : {}),
  };
  if (decision.state !== 'asked' && decision.state !== 'answered' && decision.state !== 'decided') return;
  const repeat = decision.state === state && sameOutcome(decision.outcome, outcome);
  if (!repeat) {
    work.patch('planDecisions', decision.id, { state, outcome, questionRef, revision: decision.revision + 1 });
    stageJournal(work, plan.id, actor, {
      kind: 'decision',
      text: `decision ${decision.decisionKey} ${decision.state === 'asked' ? state : `${state} again`} (${path}): ${flat(textOf, 200)}`,
    });
  }
  unblockDecisionSteps(work, plan, decision.decisionKey, actor);
}

let registered = false;
/** Registers the plan subjects and the resolution hook once per process. */
export function registerPlanQuestions(): void {
  if (registered) return;
  registered = true;
  registerSubjects();
  registerQuestionResolutionHook('plan_decision', settleDecision);
}
registerPlanQuestions();
