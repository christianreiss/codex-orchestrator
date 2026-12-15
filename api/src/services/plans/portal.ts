/**
 * The agent portal as a full answer path for plan decision batches (coordinator
 * decision, 2026-12-15).
 *
 * **Shape.** The portal keeps one open prompt per session, so a batch goes out
 * as ONE prompt that carries every group: its text lists the open decisions
 * grouped by `batch_key` with their recommendations, and its buttons are one
 * "recommendation fits" button per group, one for all groups, and one that
 * leaves the decisions to the console inbox. A single decision is answered on
 * its own by typing one line per decision (`A1: keep`, `A1: ok` for the
 * recommendation, or free text).
 *
 * **One object.** The answer is applied inside the portal's own owner command
 * through card #3's `answerQuestionGroup` / `answerQuestion` with a portal actor
 * (`boardActorFromAdmin(user, 'portal')`). Those are the functions the console
 * inbox runs, so the portal writes the same question, recipient and message rows
 * (path `portal`), the resolution hook settles the plan decisions and unblocks
 * their steps in the same command, and nothing exists twice: a decision answered
 * in the console is no longer open in the portal, and the other way round.
 */
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { boardWriteCommitted } from '../board/contract.js';
import { stagedBoardEvents } from '../board/feed.js';
import { fieldError, validation } from '../board/errors.js';
import { boardActorFromAdmin } from '../board/principal.js';
import { answerQuestion, answerQuestionGroup, questionCommand } from '../board/questions/ask.js';
import { registerPortalAnswerHook, type PortalAnswerInput } from '../agent-portal/answer-hooks.js';
import type { DecisionRow, PlanHead } from './contract.js';
import { boardBatchKey, type QuestionRef } from './questions.js';

const UNGROUPED = '-';
const MAX_GROUP_BUTTONS = 17;

export interface BatchPrompt {
  question: string;
  choices: Array<{ label: string; value: string }>;
}

const groupOf = (decision: Pick<DecisionRow, 'batchKey'>) => decision.batchKey ?? UNGROUPED;
const hasRecommendation = (decision: DecisionRow) => Boolean(decision.recommendation);

/** The prompt text and buttons for the decisions a batch asked. */
export function buildBatchPrompt(plan: Pick<PlanHead, 'slug' | 'title'>, decisions: readonly DecisionRow[]): BatchPrompt {
  const groups = new Map<string, DecisionRow[]>();
  for (const decision of decisions) (groups.get(groupOf(decision)) ?? groups.set(groupOf(decision), []).get(groupOf(decision))!).push(decision);
  const label = (rows: DecisionRow[]) => rows[0]!.batchGroup ?? rows[0]!.batchKey ?? 'Ohne Gruppe';
  const lines: string[] = [`Plan ${plan.slug}: ${decisions.length} ${decisions.length === 1 ? 'Entscheidung wartet' : 'Entscheidungen warten'} auf dich.`, ''];
  for (const [, rows] of groups) {
    lines.push(`${label(rows)}${rows[0]!.batchKey ? ` [${rows[0]!.batchKey}]` : ''}`);
    for (const decision of rows) {
      const options = decision.options as unknown as Array<{ id: string; label: string }>;
      const recommended = decision.recommendation as { choice_id: string; reason: string } | null;
      lines.push(`  ${decision.decisionKey}  ${decision.title}`);
      if (options.length) lines.push(`      Optionen: ${options.map((option) => `${option.id} = ${option.label}`).join(' | ')}`);
      lines.push(recommended ? `      Empfehlung: ${options.find((option) => option.id === recommended.choice_id)?.label ?? recommended.choice_id}. ${recommended.reason}` : '      Keine Empfehlung.');
    }
    lines.push('');
  }
  lines.push('Eine Gruppe mit der Empfehlung beantworten: Button. Einzeln: eine Zeile je Entscheidung, zum Beispiel "A1: keep" (Option-ID), "A1: ok" (Empfehlung) oder "A1: <eigener Text>". Die Antwort steht sofort im Plan und in der Konsole.');
  const choices: BatchPrompt['choices'] = [];
  if (groups.size <= MAX_GROUP_BUTTONS)
    for (const [key, rows] of groups) {
      const fits = rows.filter(hasRecommendation).length;
      if (fits) choices.push({ value: `group:${key}`, label: `Empfehlung passt: ${label(rows)} (${fits} von ${rows.length})`.slice(0, 500) });
    }
  if (groups.size > 1 && decisions.some(hasRecommendation)) choices.push({ value: 'all', label: 'Alle Empfehlungen passen' });
  choices.push({ value: 'console', label: 'Einzeln in der Konsole entscheiden' });
  return { question: lines.join('\n').trim().slice(0, 16_000), choices };
}

/** A post by someone the question was not addressed to settles nothing; the portal answers only for its recipient. */
function notAnswer(outcome: { kind: string }, decision: DecisionRow): void {
  if (outcome.kind !== 'answer') throw validation([fieldError('answer', 'format', `${decision.decisionKey} ist an eine andere Person gerichtet.`)]);
}

const LINE = /^\s*([A-Za-z0-9._-]{1,32})\s*[:=]\s*(.+?)\s*$/;

/** One line per decision: `KEY: answer`. */
export function parseAnswerLines(text: string): Array<{ key: string; answer: string }> {
  const out: Array<{ key: string; answer: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = LINE.exec(line);
    if (match) out.push({ key: match[1]!, answer: match[2]! });
  }
  return out;
}

function portalAnswer(input: PortalAnswerInput): (() => void) | void {
  const { ctx, prompt } = input;
  const decisions = ctx.draft
    .table('planDecisions')
    .all()
    .filter((row) => (row.questionRef as QuestionRef | null)?.portal_prompt_id === prompt.id);
  if (!decisions.length) return;
  if (input.choiceValue === 'console') return;
  const open = decisions.filter((row) => row.state === 'asked' && (row.questionRef as QuestionRef | null)?.question_id);
  if (!open.length) return;
  const plan = ctx.draft.table('plans').get(open[0]!.planId) as PlanHead | undefined;
  const project = plan?.projectId != null ? ctx.draft.table('coordProjects').get(plan.projectId) : undefined;
  if (!plan || !project) return;
  const actor = boardActorFromAdmin({ id: input.user.id, name: input.user.name, accessLevel: input.user.accessLevel }, 'portal');
  const command = questionCommand(ctx, actor);
  const questionOf = (decision: DecisionRow) => ctx.draft.table('boardQuestions').get((decision.questionRef as unknown as QuestionRef).question_id)!;
  let answered = 0;

  const answerGroup = (key: string, tolerant: boolean) => {
    const rows = open.filter((decision) => groupOf(decision) === key);
    if (!rows.length) throw validation([fieldError('answer', 'format', `Keine offene Entscheidung in der Gruppe ${key}.`)]);
    try {
      const batchKey = boardBatchKey(plan, key === UNGROUPED ? null : key);
      if (batchKey) {
        answered += answerQuestionGroup(command, project, { batchKey, questionIds: rows.map((row) => questionOf(row).id) }).answered.length;
      } else {
        for (const decision of rows) {
          const question = questionOf(decision);
          if (!question.recommendedChoiceId || question.state !== 'open') continue;
          answerQuestion(command, question, { choiceId: question.recommendedChoiceId, acceptRecommendation: true });
          answered++;
        }
        if (!answered && !tolerant) throw validation([fieldError('answer', 'required', 'Keine dieser Entscheidungen hat eine Empfehlung.')]);
      }
    } catch (error) {
      if (!tolerant || (error as { boardCode?: string }).boardCode !== 'precondition_failed') throw error;
    }
  };

  const value = input.choiceValue;
  if (value === 'all') {
    for (const key of new Set(open.map(groupOf))) answerGroup(key, true);
    if (!answered) throw validation([fieldError('answer', 'required', 'Keine der offenen Entscheidungen hat eine Empfehlung oder wartet auf dich.')]);
  } else if (value?.startsWith('group:')) {
    answerGroup(value.slice('group:'.length), false);
  } else {
    let lines = parseAnswerLines(input.text);
    if (!lines.length && open.length === 1) lines = [{ key: open[0]!.decisionKey, answer: input.text.trim() }];
    if (!lines.length) throw validation([fieldError('answer', 'format', 'Antworte mit einem Button oder einer Zeile je Entscheidung, zum Beispiel "A1: keep".')]);
    const seen = new Set<string>();
    for (const { key, answer } of lines) {
      const decision = open.find((row) => row.decisionKey.toLowerCase() === key.toLowerCase());
      if (!decision || seen.has(decision.id)) throw validation([fieldError('answer', 'format', `${key} ist keine offene Entscheidung dieser Nachricht.`)]);
      seen.add(decision.id);
      const question = questionOf(decision);
      const options = decision.options as unknown as Array<{ id: string; label: string }>;
      const wanted = answer.toLowerCase();
      if (['ok', 'empfehlung', 'recommendation'].includes(wanted)) {
        if (!question.recommendedChoiceId) throw validation([fieldError('answer', 'required', `${decision.decisionKey} hat keine Empfehlung.`)]);
        notAnswer(answerQuestion(command, question, { choiceId: question.recommendedChoiceId, acceptRecommendation: true }), decision);
      } else {
        const option = options.find((entry) => entry.id === answer) ?? options.find((entry) => entry.id.toLowerCase() === wanted || entry.label.toLowerCase() === wanted);
        notAnswer(answerQuestion(command, question, option ? { choiceId: option.id } : { body: answer }), decision);
      }
      answered++;
    }
  }
  const events = stagedBoardEvents(ctx);
  return () => boardWriteCommitted({ actor, name: 'plan.portal_answer', events });
}

let registered = false;
export function registerPlanPortal(): void {
  if (registered) return;
  registered = true;
  registerPortalAnswerHook(portalAnswer);
}
registerPlanPortal();

/** Sends one prompt to an agent's session as that agent (the bridge proof of the call that asked). */
export type PlanPortalSender = (
  sessionId: string,
  bridge: { token: string; hostId: number },
  event: { clientEventId: string; payload: Record<string, unknown> },
) => Promise<unknown>;

/**
 * After the batch ask committed: the one portal message. Best effort: a failure
 * leaves the questions in the console inbox and is reported in the ack. A prompt
 * the agent itself is waiting on is never replaced, because the portal keeps one
 * open prompt per session; then the batch stays in the console inbox.
 */
export async function sendBatchPrompt(
  send: PlanPortalSender | undefined,
  snapshot: { table: OwnerStateSnapshot['table'] },
  bridge: { sessionId: string; token: string; hostId: number } | undefined,
  planId: string,
  promptId: string,
): Promise<'sent' | 'unavailable' | 'skipped_open_prompt' | 'failed'> {
  if (!send || !bridge) return 'unavailable';
  const plan = snapshot.table('plans').get(planId) as PlanHead | undefined;
  const decisions = snapshot
    .table('planDecisions')
    .by('planId', planId)
    .filter((row) => (row.questionRef as QuestionRef | null)?.portal_prompt_id === promptId && row.state === 'asked');
  if (!plan || !decisions.length) return 'unavailable';
  const now = new Date().toISOString();
  const waiting = snapshot
    .table('agentPrompts')
    .by('sessionId', bridge.sessionId)
    .some((prompt) => prompt.status === 'open' && (!prompt.expiresAt || prompt.expiresAt > now) && prompt.id !== promptId);
  if (waiting) return 'skipped_open_prompt';
  const prompt = buildBatchPrompt(plan, decisions.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.decisionKey.localeCompare(b.decisionKey)));
  try {
    await send(bridge.sessionId, { token: bridge.token, hostId: bridge.hostId }, {
      clientEventId: `plan-batch:${promptId}`,
      payload: { question: prompt.question, answer_mode: 'both', choices: prompt.choices, prompt_id: promptId, important: true },
    });
    return 'sent';
  } catch {
    return 'failed';
  }
}
