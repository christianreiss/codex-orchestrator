/**
 * The one action a Needs-you row can take in place (Direction A, "triage in
 * place"): Allow or Deny the only access request, or answer the only waiting
 * agent's or project's short question with one of its choices. Anything else
 * (several requests, a long question, a text answer, an agent that cannot take
 * the answer now) keeps the row a plain link to the owning page.
 *
 * The rules are the owning pages' rules: an access request is actionable as
 * InsecureApprovalsDialog counts it, and an agent answer follows AGT-4 (one to
 * three choices, a question of at most 280 characters, the agent ready).
 *
 * Pure, with pure imports only, so `node --test` can load it.
 */
import type { AgentSessionRow } from "../../api/agentSessions";
import type { InboxView, QuestionChoice } from "../../api/board";
import type { InsecureApprovalRequest } from "../../api/overview";
import { inlineChoices, needsOperatorListed, type InlineChoice } from "../../agents/inbox";
import { canAnswer } from "../../agents/liveness";
import { questionWords } from "../agents/inbox-text";
import { answerChoices } from "../board/board-model";
import { actionableRequests } from "../hosts/access-requests";

/** AGT-4: a longer question is answered in the conversation. The inbox cuts a question's preview at the same length. */
export const QUICK_QUESTION_LIMIT = 280;
const QUICK_CHOICES = 3;

export interface QuickAccess {
  request: InsecureApprovalRequest & { expires_at?: string | null; live?: boolean };
}

/**
 * The only actionable access request (pending, unexpired, its host still asking), or null. The
 * others are filtered out first, so one waiting request beside one nobody waits on any more is
 * still answered in place, as the row counts it (hosts/access-requests.ts).
 */
export function quickAccess(
  requests: readonly (InsecureApprovalRequest & { expires_at?: string | null; live?: boolean })[],
  now = Date.now(),
): QuickAccess | null {
  const actionable = actionableRequests(requests, now);
  return actionable.length === 1 ? { request: actionable[0]! } : null;
}

export interface QuickAnswer {
  agent: AgentSessionRow;
  question: string;
  prompt: { id: string; version: number };
  choices: InlineChoice[];
}

/**
 * The only listed agent that needs the operator, when its need is a question
 * the Overview may answer in place: the viewer may answer (`allowed`), the
 * agent takes an answer now, the open prompt is the one the need names, it has
 * one to three choices and its text fits.
 */
export function quickAnswer(sessions: readonly AgentSessionRow[], allowed: boolean): QuickAnswer | null {
  if (!allowed) return null;
  const listed = sessions.filter(needsOperatorListed);
  if (listed.length !== 1) return null;
  const agent = listed[0]!;
  const needs = agent.needs_operator;
  const prompt = agent.pending_prompt;
  if (!needs || needs.kind !== "question" || agent.liveness !== "live") return null;
  if (!prompt?.id || prompt.id !== needs.prompt_id || !canAnswer(agent)) return null;
  const question = questionWords(prompt.question ?? "");
  if (!question || question.length > QUICK_QUESTION_LIMIT) return null;
  const choices = inlineChoices(agent, needs);
  if (!choices.length) return null;
  return { agent, question, prompt: { id: prompt.id, version: prompt.version }, choices };
}

export interface QuickQuestion {
  id: string;
  project: string | null;
  authorId: string;
  /** What its author does, in the words of the Questions page: "asks" or "needs a decision". */
  asks: string;
  text: string;
  /** The only one that waits. Of several this is the newest: named under their count, answered on its page. */
  only: boolean;
  /** What answers it in the row, the recommended one first; none where that takes more than one of a few buttons. */
  choices: readonly QuestionChoice[];
  recommended: string | null;
}

/**
 * The project question the row can name (`me`: the signed-in principal). It is answered in place
 * when it is the only one, whole and short, and has one to three choices. Asked again, the inbox
 * carries only its opening: what is asked now stands on its page, so the answer is given there.
 */
export function quickQuestion(inbox: Partial<Pick<InboxView, "open_for_me" | "decisions_for_me">>, me: string | null): QuickQuestion | null {
  const { open_for_me: questions = [], decisions_for_me: decisions = [] } = inbox;
  const only = questions.length + decisions.length === 1;
  // The server lists the longest waiting first.
  const question = questions.at(-1)?.question;
  if (question) {
    const preview = question.body_preview ?? "";
    const cut = preview.length >= QUICK_QUESTION_LIMIT;
    const again = question.recipients.some((recipient) => recipient.id === me && recipient.round > 1);
    const choices = answerChoices(question);
    return {
      id: question.id, project: question.project, authorId: question.author_id, only,
      asks: question.kind === "decision" ? "needs a decision" : again ? "asks again" : "asks",
      text: `${questionWords(preview)}${cut ? "…" : ""}`,
      choices: only && !cut && !again && question.me.can_answer && choices.length <= QUICK_CHOICES ? choices : [],
      recommended: question.recommended?.choice_id ?? null,
    };
  }
  // A point of your own answer that its asker cannot settle: decided in words, on its page.
  const open = decisions.at(-1);
  if (!open) return null;
  return { id: open.question.id, project: open.question.project, authorId: open.question.author_id, only, asks: "needs a decision", text: questionWords(open.point.summary), choices: [], recommended: null };
}
