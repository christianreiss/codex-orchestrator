/**
 * The one action a Needs-you row can take in place (Direction A, "triage in
 * place"): Allow or Deny the only access request, or answer the only waiting
 * agent's short question with one of its choices. Anything else (several
 * requests, a long question, a text answer, an agent that cannot take the
 * answer now) keeps the row a plain link to the owning page.
 *
 * The rules are the owning pages' rules: an access request is actionable as
 * InsecureApprovalsDialog counts it, and an agent answer follows AGT-4 (one to
 * three choices, a question of at most 280 characters, the agent ready).
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */
import type { AgentSessionRow } from "../../api/agentSessions";
import type { InsecureApprovalRequest } from "../../api/overview";
import { inlineChoices, needsOperatorListed, type InlineChoice } from "../../agents/inbox";
import { canAnswer } from "../../agents/liveness";
import { actionableRequests } from "../hosts/access-requests";

/** AGT-4: a longer question is answered in the conversation. */
export const QUICK_QUESTION_LIMIT = 280;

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
  const question = (prompt.question ?? "").replace(/\s+/gu, " ").trim();
  if (!question || question.length > QUICK_QUESTION_LIMIT) return null;
  const choices = inlineChoices(agent, needs);
  if (!choices.length) return null;
  return { agent, question, prompt: { id: prompt.id, version: prompt.version }, choices };
}
