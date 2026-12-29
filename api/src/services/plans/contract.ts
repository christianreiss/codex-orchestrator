/**
 * Plans (card #2): the shared vocabulary of the plan service, its MCP tools and
 * its tests. Every tool input is a strict zod object; `mcp-tools/plans.ts`
 * derives the advertised JSON schema from the same object, so the listing and
 * the service can never disagree about a field.
 */
import { z } from 'zod';
import { ApiError } from '../../http/errors.js';
import type { Row } from '../../control-plane/state/catalog.js';

export const PLANS_ENABLED_FLAG = 'plans_enabled';

/** When an approved native plan becomes an orchestrator plan (operator decision 2026-12-16). */
export const LARGE_WORK = 'large (likely to outlast one context window, or shared between several agents)';

export const PLAN_STATES = ['draft', 'active', 'paused', 'closing', 'completed'] as const;
export const PLAN_OUTCOMES = ['succeeded', 'partial', 'failed', 'canceled'] as const;
export const STEP_STATUSES = ['pending', 'in_progress', 'blocked', 'review', 'accepted', 'reopened', 'dropped', 'declined'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];
export const TERMINAL_STEP_STATUSES: ReadonlySet<string> = new Set(['accepted', 'dropped', 'declined']);
export const DECISION_STATES = ['open', 'asked', 'answered', 'decided', 'withdrawn'] as const;
export const LEDGER_KINDS = [
  'worktree', 'branch', 'dir', 'file', 'container', 'image', 'volume', 'db', 'unit', 'process', 'lease',
  'claim', 'merge_request', 'transfer', 'slop_job', 'watchdog', 'schedule', 'other',
] as const;
export const LEDGER_STATES = ['active', 'removed', 'verified', 'kept'] as const;
/** What `plan_get` section ledger filters by; `open` is what still blocks completion (`openLedger`). */
export const LEDGER_FILTERS = ['open', ...LEDGER_STATES] as const;
/** Kinds the server can see; their verification is a server fact once `server_ref` points at the row. */
export const SERVER_LEDGER_KINDS: ReadonlySet<string> = new Set(['claim', 'worktree', 'merge_request', 'transfer', 'slop_job', 'watchdog', 'schedule']);
export const SERVER_REF_TABLES = ['agent_resource_claims', 'git_worktrees', 'git_merge_requests', 'agent_transfers', 'slop_jobs', 'agent_watchdogs', 'agent_schedules'] as const;
export const KEEP_REASONS = ['pending_merge', 'deliverable', 'operator_kept', 'shared_baseline'] as const;
export const CHECK_OUTCOMES = ['pass', 'fail', 'error', 'skipped'] as const;

export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ORDER_MAX_BYTES = 64 * 1024;
export const BRIEF_MAX_CHARS = 1200;
/** Steps one `plan_step` submit or one `plan_review` takes in `steps`; one owner command holds them all. */
export const PLAN_STEPS_PER_CALL = 25;
/** A coordinator whose session ended, or that is detached this long, can be replaced by another address. */
export const COORDINATOR_TAKEOVER_MS = 5 * 60_000;
/** An open plan with no agent on it and no change for this long rests: listed apart, no longer a warning (operator decision 2026-12-29). */
export const PLAN_RESTING_MS = 3 * 24 * 60 * 60_000;

/**
 * Where a plan stands for people, derived and never stored: `working` while an active plan's coordinator is
 * connected, `resting` after `PLAN_RESTING_MS` without an agent, a change or a question to the operator.
 */
export const PLAN_STANDINGS = ['working', 'open', 'resting', 'finished'] as const;
export type PlanStanding = (typeof PLAN_STANDINGS)[number];
/** The console's tabs, each a set of standings. */
export const PLAN_VIEWS = { progress: ['working'], open: ['open', 'resting'], finished: ['finished'] } as const satisfies Record<string, readonly PlanStanding[]>;
export type PlanListView = keyof typeof PLAN_VIEWS;

export type PlanRow = Row<'plans'>;
export type StepRow = Row<'planSteps'>;
export type HandoffRow = Row<'planHandoffs'>;
export type ComplaintRow = Row<'planComplaints'>;
export type DecisionRow = Row<'planDecisions'>;
export type LedgerRow = Row<'planLedgerEntries'>;
/** Owned rows never carry the encrypted order; it is read through SQL. */
export type PlanHead = Omit<PlanRow, 'orderEnc'>;

export interface PlanRules {
  approvals: string[];
  prohibitions: string[];
  push: 'never' | 'on_instruction' | 'allowed';
  deploy: 'never' | 'on_instruction' | 'allowed';
  questions_policy: 'ask' | 'decide_and_record';
  require_proven_review: string[];
  notes?: string;
}

/** How a write proved itself: which token, so a reviewer can never be the token that submitted. */
export type TokenRef =
  | { kind: 'coordinator'; generation: number }
  | { kind: 'handoff'; id: string; label: string; purpose: 'work' | 'review'; step_id: string }
  | { kind: 'claim'; step_id: string; generation: number };

export interface PlanActor {
  kind: 'agent' | 'admin' | 'system';
  id: string;
  session_id?: string;
  binding_generation?: number;
  host_id?: number;
  engine?: string;
  handoff_label?: string;
  token?: TokenRef;
}

/** Errors are structured: `{code, message, field_errors?, current?}` through the standard envelope. */
export class PlanError extends ApiError {
  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message, { status, code, type: status === 404 ? 'not_found_error' : status === 409 ? 'conflict_error' : status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : 'api_error', extra });
  }
}

export const planErrors = {
  disabled: () => new PlanError(503, 'plans_disabled', 'Plans are disabled for this fleet. Existing plans keep draining; an operator turns the module on to create new ones.'),
  // 409 with the shape of the board's `board_identity_required` (card #3): the
  // credential is valid, the caller lacks the agent identity a write needs.
  identity: () =>
    new PlanError(409, 'plan_identity_required', 'Plan writes need an agent identity.', {
      next_step: 'Start the session through cxx (cdx, clx, cgx or ckx) with Agent Messaging on, then call agent_self.',
      retryable: false,
      field_errors: [
        {
          field: 'principal',
          reason: 'required',
          message: 'Plan writes need an agent identity.',
          next_step: 'Start the session through cxx (cdx, clx, cgx or ckx) with Agent Messaging on, then call agent_self.',
        },
      ],
    }),
  notFound: (what = 'Plan') => new PlanError(404, what === 'Plan' ? 'plan_not_found' : `plan_${what.toLowerCase()}_not_found`, `${what} not found`),
  revision: (object: string, expected: number, current: unknown) =>
    new PlanError(409, 'plan_revision_conflict', `${object} changed since revision ${expected}; read it again and re-evaluate.`, { current }),
  tokenRequired: (which: string) =>
    new PlanError(403, 'plan_token_required', `This operation needs ${which}.`, {
      next_step: 'Coordinator token lost (for example after compaction)? Call plan_coordinate with the same agent identity.',
    }),
  tokenInvalid: (message = 'The token is missing its authority: wrong, rotated, revoked or reported.', next_step = 'A subagent stops and reports through its parent. A coordinator calls plan_coordinate.') =>
    new PlanError(403, 'plan_token_invalid', message, { next_step }),
  stepInReview: (current: { step_key: string; status: string; revision: number }, next_step: string) =>
    new PlanError(409, 'plan_step_in_review', `Step ${current.step_key} is in review: its result is submitted, and the token that worked on it ended with that.`, { current, next_step }),
  transition: (from: string, to: string, allowed: readonly string[], next_step?: string) =>
    new PlanError(409, 'plan_transition_invalid', `Cannot move from ${from} to ${to}.`, { from, to, allowed: [...allowed], ...(next_step ? { next_step } : {}) }),
  notReady: (waiting_on: { steps: string[]; decisions: string[] }) =>
    new PlanError(409, 'plan_step_not_ready', 'The step waits on other steps or decisions. Claim with force: true to override (journaled).', { waiting_on }),
  independence: (kind: string) =>
    new PlanError(409, 'plan_review_independence', `Steps of kind ${kind} need a proven review: a different agent address or the operator.`),
  noDelete: () => new PlanError(400, 'plan_ledger_no_delete', 'Ledger entries are never deleted. Use mark_removed, then verify, or keep with a reason.'),
  incomplete: (blockers: unknown, next_step?: string) =>
    new PlanError(409, 'plan_incomplete', 'The plan cannot complete yet.', { blockers, ...(next_step ? { next_step } : {}) }),
  questionUnavailable: () =>
    new PlanError(503, 'plan_question_unavailable', 'Asking the operator needs the project board, which is off for this fleet. Decide and record instead, or keep the decision open.'),
  projectRequired: () => new PlanError(409, 'plan_project_required', 'Asking the operator needs a plan with a project (questions are project-scoped).'),
  decisionAsked: (question_ref: unknown) =>
    new PlanError(409, 'plan_decision_asked', 'The decision is asked; settle it through its question.', {
      question_ref,
      next_step: 'question_close {question_id, decision: {choice_id?, text, rationale}} settles the decision.',
    }),
  /** The refusal of one entry of `steps`, unchanged but for the entry it names. */
  inEntry: (error: PlanError, index: number, step: string) => {
    const fields = error.extra?.field_errors as Array<{ field: string }> | undefined;
    return new PlanError(error.status, error.code, `steps.${index} (${step}): ${error.message}`, {
      ...error.extra,
      ...(fields ? { field_errors: fields.map((entry) => ({ ...entry, field: `steps.${index}.${entry.field}` })) } : {}),
      entry: { index, step_key: step },
    });
  },
  validation: (message: string, field?: string) =>
    new PlanError(422, 'validation_failed', message, field ? { field_errors: [{ field, reason: 'format', message }] } : undefined),
  state: (state: string, wanted: string) => new PlanError(409, 'plan_state_invalid', `The plan is ${state}; ${wanted}.`),
};

// ── inputs ─────────────────────────────────────────────────────────────────

const text = (max: number) => z.string().trim().min(1).max(max);
const key = z.string().regex(KEY_RE, 'letters, digits, dot, underscore or hyphen; at most 32');
const requestId = z.string().regex(REQUEST_ID_RE, 'request_id must match ^[A-Za-z0-9._:-]{8,64}$');
const planRef = z.string().trim().min(1).max(64);
const token = z.string().min(16).max(128);
const tokens = {
  coordinator_token: token.optional(),
  handoff_token: token.optional(),
  claim_token: token.optional(),
};
const write = { request_id: requestId, dry_run: z.boolean().optional() };
const revision = z.number().int().min(1);

/**
 * A call names one `step` with its fields, or `steps`: several, each entry with all the fields it needs
 * (feedback f8a34d49). A per-step field beside `steps` is refused, never applied to all or ignored.
 */
const oneOrSeveral = (needs: readonly string[], shared: readonly string[]) => (value: Record<string, unknown>, ctx: z.RefinementCtx) => {
  const refuse = (path: Array<string | number>, message: string) => ctx.addIssue({ code: 'custom', path, message });
  const steps = value.steps as ReadonlyArray<{ step: string }> | undefined;
  if (!steps) {
    for (const name of needs) if (value[name] === undefined) refuse([name], 'required, unless steps names several steps');
    return;
  }
  for (const name of Object.keys(value)) if (value[name] !== undefined && name !== 'steps' && !shared.includes(name)) refuse([name], 'not taken beside steps: each entry carries its own fields');
  steps.forEach((entry, index) => {
    if (steps.findIndex((other) => other.step === entry.step) < index) refuse(['steps', index, 'step'], `${entry.step} is listed twice`);
  });
};
const SHARED_FIELDS = ['request_id', 'dry_run', 'coordinator_token', 'handoff_token', 'claim_token', 'plan'] as const;

export const rulesInput = z.object({
  approvals: z.array(text(500)).max(50).optional(),
  prohibitions: z.array(text(500)).max(50).optional(),
  push: z.enum(['never', 'on_instruction', 'allowed']).optional(),
  deploy: z.enum(['never', 'on_instruction', 'allowed']).optional(),
  questions_policy: z.enum(['ask', 'decide_and_record']).optional(),
  require_proven_review: z.array(key).max(20).optional(),
  notes: z.string().max(8192).optional(),
}).strict();

export const targetInput = z.object({
  statement: text(2000),
  criteria: z.array(z.object({ id: key, text: text(1000), verify: z.string().max(1000).optional() }).strict()).max(50).optional(),
}).strict();

export const startStateInput = z.object({
  sha: z.string().max(64).optional(),
  version: z.string().max(64).optional(),
  known_problems: z.array(text(500)).max(50).optional(),
  observed_at: z.string().max(100).optional(),
}).strict();

export const stepInput = z.object({
  key,
  title: text(255),
  goal: text(8000),
  kind: key.optional(),
  depends_on: z.array(key).max(50).optional(),
  position: z.number().int().min(0).max(100_000).optional(),
}).strict();
export type StepInput = z.infer<typeof stepInput>;

const optionInput = z.object({ id: z.string().trim().min(1).max(64), label: text(255), consequence: z.string().max(1000).optional() }).strict();
const recommendationInput = z.object({ choice_id: z.string().trim().min(1).max(64), reason: text(2000) }).strict();

export const decisionInput = z.object({
  key: key.optional(),
  title: text(255),
  question: text(8000),
  options: z.array(optionInput).max(26).optional(),
  recommendation: recommendationInput.optional(),
  blocks: z.array(key).max(50).optional(),
  batch_key: z.string().trim().min(1).max(64).optional(),
  batch_group: z.string().trim().min(1).max(120).optional(),
}).strict();
export type DecisionInput = z.infer<typeof decisionInput>;

const repoInput = z.object({ origin: text(1024), target_branch: text(255), clone_id: z.string().max(64).optional() }).strict();
const cardRefInput = z.object({ board_id: z.string().max(64).optional(), card_id: text(64), card_number: z.number().int().min(0).optional() }).strict();

export const planListInput = z.object({
  project_slug: z.string().trim().min(1).max(191).optional(),
  state: z.enum(PLAN_STATES).optional(),
  mine: z.boolean().optional(),
  cursor: z.string().regex(/^\d{1,6}$/).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict();

export const planNextInput = z.object({ plan: planRef.optional() }).strict();

export const PLAN_SECTIONS = ['brief', 'base', 'start', 'target', 'steps', 'step', 'decisions', 'complaints', 'ledger', 'handoffs', 'journal', 'checks', 'full'] as const;
export const planGetInput = z.object({
  plan: planRef,
  section: z.enum(PLAN_SECTIONS).optional(),
  step: key.optional(),
  revision: z.number().int().min(1).optional(),
  cursor: z.string().regex(/^\d{1,9}$/).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  state: z.enum(LEDGER_FILTERS).optional(),
  compact: z.boolean().optional(),
  token: token.optional(),
}).strict();

export const planCreateInput = z.object({
  ...write,
  title: text(255),
  slug: z.string().regex(SLUG_RE).optional(),
  project_slug: z.string().trim().min(1).max(191).optional(),
  card_ref: cardRefInput.optional(),
  requester: z.object({ kind: z.enum(['admin', 'agent', 'external']), id: text(128), display: text(255) }).strict(),
  order: z.string().min(1),
  order_source: z.object({ kind: z.enum(['portal_event', 'bus_message', 'room_event', 'card']), id: text(128) }).strict().optional(),
  repo: repoInput.optional(),
  host_ids: z.array(z.number().int().min(1)).max(50).optional(),
  rules: rulesInput,
  start_state: startStateInput,
  target: targetInput,
  steps: z.array(stepInput).max(200).optional(),
  decisions: z.array(decisionInput).max(200).optional(),
  activate: z.boolean().optional(),
}).strict();

export const planUpdateInput = z.object({
  ...write,
  plan: planRef,
  expected_revision: revision,
  coordinator_token: token,
  patch: z.object({
    title: text(255).optional(),
    rules: rulesInput.optional(),
    start_state: startStateInput.optional(),
    target: targetInput.optional(),
    repo: repoInput.nullable().optional(),
    host_ids: z.array(z.number().int().min(1)).max(50).optional(),
    card_ref: cardRefInput.nullable().optional(),
  }).strict().optional(),
  steps_add: z.array(stepInput).max(100).optional(),
  steps_patch: z.array(z.object({
    step_key: key,
    expected_revision: revision,
    title: text(255).optional(),
    goal: text(8000).optional(),
    kind: key.nullable().optional(),
    depends_on: z.array(key).max(50).optional(),
    position: z.number().int().min(0).max(100_000).optional(),
  }).strict()).max(100).optional(),
  criteria_assess: z.array(z.object({ id: key, met: z.boolean(), evidence: text(2000) }).strict()).max(50).optional(),
  state: z.enum(['paused', 'active']).optional(),
}).strict();

export const planCoordinateInput = z.object({ ...write, plan: planRef, reason: text(1000) }).strict();

const resultInput = z.object({
  summary: text(4000),
  shas: z.array(z.string().regex(/^[0-9a-f]{7,64}$/i)).max(50),
  merged_into: z.object({ branch: text(255), sha: z.string().regex(/^[0-9a-f]{7,64}$/i) }).strict().optional(),
}).strict();

export const planStepInput = z.object({
  ...write,
  ...tokens,
  plan: planRef,
  step: key.optional(),
  action: z.enum(['claim', 'handoff', 'update', 'release']),
  expected_revision: revision.optional(),
  force: z.boolean().optional(),
  label: z.string().trim().min(1).max(64).optional(),
  purpose: z.enum(['work', 'review']).optional(),
  status: z.enum(['in_progress', 'blocked', 'review', 'pending', 'reopened', 'dropped']).optional(),
  blocked_reason: z.object({ kind: z.enum(['decision', 'dependency', 'external']), ref: z.string().max(64).optional(), text: text(1000) }).strict().optional(),
  branch: z.string().trim().min(1).max(255).optional(),
  worktree: z.object({ host_id: z.number().int().min(1).optional(), path: text(1024) }).strict().optional(),
  links: z.object({ workflow_run_id: z.string().max(64).optional(), card_id: z.string().max(64).optional(), merge_request_id: z.string().max(64).optional() }).strict().optional(),
  result: resultInput.optional(),
  drop_reason: text(2000).optional(),
  steps: z.array(z.object({ step: key, result: resultInput, force: z.boolean().optional() }).strict()).min(1).max(PLAN_STEPS_PER_CALL).optional(),
}).strict().superRefine(oneOrSeveral(['step'], [...SHARED_FIELDS, 'action', 'status']));

export const planCheckInput = z.object({
  ...write,
  ...tokens,
  plan: planRef,
  step: key,
  name: text(120),
  command: z.string().max(4000).optional(),
  outcome: z.enum(CHECK_OUTCOMES),
  counts: z.object({
    passed: z.number().int().min(0).optional(),
    failed: z.number().int().min(0).optional(),
    skipped: z.number().int().min(0).optional(),
    total: z.number().int().min(0).optional(),
    duration_s: z.number().min(0).optional(),
  }).strict().optional(),
  commit_sha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
  log_ref: z.object({
    kind: z.enum(['project_file', 'transfer', 'host_path', 'url', 'workflow_run']),
    ref: text(1024),
    host_id: z.number().int().min(1).optional(),
    expires_at: z.string().max(100).optional(),
  }).strict().optional(),
  ran_at: z.string().max(100),
}).strict();

const complaintInput = z.object({ text: text(4000), complaint_key: key.optional() }).strict();

const reviewEntryInput = z.object({
  step: key,
  expected_revision: revision,
  verdict: z.enum(['accept', 'reject']),
  evidence: text(4000),
  complaints: z.array(complaintInput).max(20).optional(),
}).strict();
export type ReviewEntry = z.infer<typeof reviewEntryInput>;

export const planReviewInput = z.object({
  ...write,
  ...tokens,
  plan: planRef,
  ...reviewEntryInput.partial().shape,
  steps: z.array(reviewEntryInput).min(1).max(PLAN_STEPS_PER_CALL).optional(),
}).strict().superRefine(oneOrSeveral(['step', 'expected_revision', 'verdict', 'evidence'], SHARED_FIELDS));

export const planComplaintInput = z.object({
  ...write,
  ...tokens,
  plan: planRef,
  action: z.enum(['open', 'resolve', 'reject']),
  step: key.optional(),
  text: text(4000).optional(),
  complaint_key: key.optional(),
  mode: z.enum(['reopen', 'follow_up']).optional(),
  follow_up: stepInput.optional(),
  complaint: key.optional(),
  expected_revision: revision.optional(),
  resolution: text(4000).optional(),
}).strict();

export const planDecisionInput = z.object({
  ...write,
  plan: planRef,
  action: z.enum(['open', 'ask', 'decide', 'withdraw', 'record_answer']),
  decision: key.optional(),
  decisions: z.array(key).min(1).max(25).optional(),
  expected_revision: revision.optional(),
  coordinator_token: token,
  title: text(255).optional(),
  question: text(8000).optional(),
  options: z.array(optionInput).max(26).optional(),
  recommendation: recommendationInput.optional(),
  blocks: z.array(key).max(50).optional(),
  batch_key: z.string().trim().min(1).max(64).optional(),
  batch_group: z.string().trim().min(1).max(120).optional(),
  reason: text(2000).optional(),
  choice_id: z.string().trim().min(1).max(64).optional(),
  text: text(4000).optional(),
  quote: text(4000).optional(),
}).strict();

export const planLedgerInput = z.object({
  ...write,
  ...tokens,
  plan: planRef,
  action: z.enum(['add', 'mark_removed', 'verify', 'keep']),
  kind: z.enum(LEDGER_KINDS).optional(),
  locator: text(1024).optional(),
  host_id: z.number().int().min(1).optional(),
  purpose: text(500).optional(),
  step: key.optional(),
  server_ref: z.object({ table: z.enum(SERVER_REF_TABLES), id: text(64) }).strict().optional(),
  entry: z.string().uuid().optional(),
  expected_revision: revision.optional(),
  evidence: text(2000).optional(),
  reason_class: z.enum(KEEP_REASONS).optional(),
  ref: z.string().trim().min(1).max(255).optional(),
  text: text(2000).optional(),
}).strict();

export const planJournalInput = z.object({ ...write, ...tokens, plan: planRef, text: text(1000), step: key.optional() }).strict();

export const planCompleteInput = z.object({
  ...write,
  plan: planRef,
  expected_revision: revision,
  coordinator_token: token,
  outcome: z.enum(PLAN_OUTCOMES),
  summary: text(8000),
  changelog: z.object({ title: text(300), body: text(16_000) }).strict().optional(),
}).strict();

/** Parse with the strict schema; a refusal names the first offending field. */
export function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const field = issue.path.join('.') || (issue.code === 'unrecognized_keys' ? (issue as { keys?: string[] }).keys?.join(',') ?? '' : '');
  throw new PlanError(422, 'validation_failed', `${field ? field + ': ' : ''}${issue.message}`, {
    field_errors: parsed.error.issues.slice(0, 10).map((entry) => ({ field: entry.path.join('.') || field, reason: entry.code, message: entry.message })),
  });
}
