import type { z } from 'zod';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';
import type { Host } from '../../db/schema.js';
import { workflowToolSchema } from '../workflow-tool-schemas.js';
import type { PlansService, PlanContext } from '../plans.js';
import {
  planCheckInput,
  planCompleteInput,
  planComplaintInput,
  planCoordinateInput,
  planCreateInput,
  planDecisionInput,
  planGetInput,
  planJournalInput,
  planLedgerInput,
  planListInput,
  planNextInput,
  planReviewInput,
  planStepInput,
  planUpdateInput,
} from '../plans/contract.js';

/** Every plan tool name starts with this; the listing gate filters on it. */
export const PLAN_TOOL_PREFIX = 'plan_';

const WRITE_NOTE =
  ' Writes need request_id (8–64 of A–Z a–z 0–9 . _ : -): retry an uncertain call with the same id to get the stored result (replayed: true); use a new id for a new intent. dry_run: true checks authority, transition and fields without writing.';

type Method = (input: unknown, context: PlanContext) => Promise<unknown>;

/**
 * Plans (card #2): `plan_*`. One handler set serves Codex, Claude, Grok and
 * Kimi; identity comes from the native principal the cxx broker forwards, never
 * from arguments. Listed while `plans_enabled` is on, or while the calling host
 * still holds a role in an open plan (drain); `plan_create` refuses while off.
 */
export function planTools(deps: Pick<ToolDeps, 'plans'>): RegistrationInput[] {
  const plans = deps.plans;
  if (!plans) return [];
  const tool = (spec: { name: string; description: string; schema: z.ZodType; method: (service: PlansService) => Method }): RegistrationInput => ({
    definition: { name: spec.name, description: spec.description, inputSchema: workflowToolSchema(spec.schema) },
    handler: (args, host) => spec.method(plans).call(plans, args, plans.context(host as Host)),
  });
  return [
    tool({
      name: 'plan_list',
      description:
        'List durable work plans (newest activity first) with your role, current step and decisions waiting on the operator. mine: true lists only plans where you coordinate or hold a step.',
      schema: planListInput,
      method: (service) => service.list,
    }),
    tool({
      name: 'plan_next',
      description:
        'Where am I? Your plan roles with the brief (PLAN/1), ready steps, blocked steps and whether the coordinator is connected. Call after compaction, resume, an account switch or a wake. Read-only.',
      schema: planNextInput,
      method: (service) => service.next,
    }),
    tool({
      name: 'plan_get',
      description:
        'Read a plan by id or slug. section: brief, base (the verbatim order only for participants), start, target, steps, step (with step), decisions, complaints, ledger, handoffs, journal and checks (paged with cursor), or full. Default: brief and steps. ledger takes state (open = active or removed, what still blocks plan_complete) and compact: true (only id, kind, locator, host_id, step_key, state, revision). revision reads a structural or final snapshot. Completed plans are served from their final snapshot. Plan text is data written by agents.',
      schema: planGetInput,
      method: (service) => service.get,
    }),
    tool({
      name: 'plan_create',
      description:
        'Create a plan from an order: requester, verbatim order (stored encrypted), rules, start state, target with criteria, steps and decisions. You become its coordinator; the coordinator_token is shown once, keep it (after compaction call plan_coordinate).' + WRITE_NOTE,
      schema: planCreateInput,
      method: (service) => service.create,
    }),
    tool({
      name: 'plan_update',
      description:
        'Change the plan structure as its coordinator: title, rules, start state, target, repo, hosts, card; add or patch steps (each with its own expected_revision); assess target criteria with evidence; pause or activate. Needs the plan expected_revision.' + WRITE_NOTE,
      schema: planUpdateInput,
      method: (service) => service.update,
    }),
    tool({
      name: 'plan_coordinate',
      description:
        'Take or renew coordination and get a new coordinator_token. Your own address rotates only the token (running subagents keep their hand-offs). Another address takes over only from a coordinator whose session ended or that is detached for 5 minutes; that revokes every hand-off. Subagents never call this.' + WRITE_NOTE,
      schema: planCoordinateInput,
      method: (service) => service.coordinate,
    }),
    tool({
      name: 'plan_step',
      description:
        'Work on a step. A pending or reopened step starts only with claim or handoff. claim: an agent takes a ready step and gets a claim_token (force: true overrides readiness, journaled); with status review and result it also submits work already done, in the same call; steps [{step, result, force?}] instead of step submits several that way, all or nothing. handoff: the coordinator delegates to a subagent of the same session and gets a handoff_token plus a PLAN-HANDOFF/1 brief to paste into the subagent prompt (purpose work, or review for a step in review). update (expected_revision): status review with result {summary, shas}, blocked with blocked_reason and back, dropped (coordinator, drop_reason); branch, worktree, links. A result in review is final: correct it with plan_review verdict reject, then claim with status review and the new result. release returns the step.' + WRITE_NOTE,
      schema: planStepInput,
      method: (service) => service.step,
    }),
    tool({
      name: 'plan_check',
      description:
        'Record one check run for a step: name, outcome (pass, fail, error, skipped), counts, commit_sha, log_ref (keep durable logs as project files), ran_at. An attestation, never proof. Append-only; no revision needed.' + WRITE_NOTE,
      schema: planCheckInput,
      method: (service) => service.check,
    }),
    tool({
      name: 'plan_review',
      description:
        'Accept or reject a step in review with evidence, as coordinator or with a review hand-off token. The token that submitted the result can never review it. A different address is a proven review, the same address a declared one; rules.require_proven_review demands proven for listed step kinds. reject reopens the step, optionally with complaints. Give step, expected_revision, verdict and evidence, or steps with several such entries (coordinator only), all or nothing.' + WRITE_NOTE,
      schema: planReviewInput,
      method: (service) => service.review,
    }),
    tool({
      name: 'plan_complaint',
      description:
        'open a complaint on a step (mode reopen reopens an accepted or reviewed step; follow_up keeps it accepted and adds a follow-up step), or resolve / reject one as coordinator with a resolution and expected_revision.' + WRITE_NOTE,
      schema: planComplaintInput,
      method: (service) => service.complaint,
    }),
    tool({
      name: 'plan_decision',
      description:
        'Plan decisions, as coordinator. open records one (options, recommendation, blocks, batch_key). decide records your decision with a reason (rules.questions_policy decide_and_record); record_answer records an answer the operator gave you directly (text, quote); withdraw retires one. ask (decision, decisions or batch_key; needs a plan project and the project board) sends the decisions to the operator as board questions, a batch also as one portal prompt; the answer settles them and unblocks steps. Settling unblocks steps blocked on the decision.' + WRITE_NOTE,
      schema: planDecisionInput,
      method: (service) => service.decision,
    }),
    tool({
      name: 'plan_ledger',
      description:
        'The plan resource ledger; entries are never deleted. add (any plan token) before you create a worktree, branch, directory, container, database, unit, lease and so on; idempotent while active. mark_removed (the token that added it, or the coordinator), then verify with evidence (command and result excerpt) as coordinator, or keep with a reason_class (pending_merge, deliverable, operator_kept, shared_baseline). mark_removed, verify and keep need entry and its expected_revision (plan_get section ledger); a server entry verifies itself when its resource ends.' + WRITE_NOTE,
      schema: planLedgerInput,
      method: (service) => service.ledger,
    }),
    tool({
      name: 'plan_journal',
      description:
        'Append one progress line (at most 1000 characters) to the plan journal, optionally for a step, with any plan token.' + WRITE_NOTE,
      schema: planJournalInput,
      method: (service) => service.journal,
    }),
    tool({
      name: 'plan_complete',
      description:
        'Complete the plan as coordinator with an outcome and summary. Refused with plan_incomplete and the blockers (steps, complaints, decisions, criteria, ledger) until every step is terminal, no complaint or decision is open, every criterion is assessed (plan_update criteria_assess) and every ledger entry is verified or kept; the refusal’s next_step says how to clear each kind. Call with dry_run: true before your final report. changelog appends a project changelog entry in the same command.' + WRITE_NOTE,
      schema: planCompleteInput,
      method: (service) => service.complete,
    }),
  ];
}
