/**
 * Plans (card #2): the console's reads and writes, typed from the server's wire
 * views (`api/src/services/plans/{console,store}.ts`). Reads are plain GETs; every
 * write is one POST with a `request_id` the caller keeps while the same intent
 * is retried, so a lost answer cannot act twice.
 *
 * Query keys start with `plans` or `plan`: the live-update map
 * (`ws/events.ts`) invalidates exactly those two roots on `plan.changed` and
 * `plans.changed`, so a key outside them would never refresh by itself.
 */
import { api } from "./client";

export type PlanState = "draft" | "active" | "paused" | "closing" | "completed";
export type PlanOutcome = "succeeded" | "partial" | "failed" | "canceled";
/** Where a plan stands, by the server: an agent is on it, open, untouched for three days, over. */
export type PlanStanding = "working" | "open" | "resting" | "finished";
/** The tabs of the list; `open` holds the resting plans too. */
export type PlanView = "progress" | "open" | "finished";
export type StepStatus = "pending" | "in_progress" | "blocked" | "review" | "accepted" | "reopened" | "dropped" | "declined";
export type DecisionState = "open" | "asked" | "answered" | "decided" | "withdrawn";
export type LedgerState = "active" | "removed" | "verified" | "kept";

/** The coordinator as the server reports it (`coordinatorView`). */
export interface PlanCoordinator {
  address_id: string;
  name: string | null;
  host_id: number | null;
  engine: string | null;
  session_id: string | null;
  generation: number;
  connected: boolean;
  detached_at: string | null;
  session_ended: boolean;
  /** Detached five minutes or ended: another address may take over now. */
  takeover_open: boolean;
  token_issued: boolean;
  assignment: { address_id: string | null; at: string | null; by: unknown; reason: string | null } | null;
}

/** One list row (`listRow`). `needs_operator` is the server's answer; the console never re-derives it. */
export interface PlanRow {
  id: string;
  slug: string;
  title: string;
  state: PlanState;
  outcome: PlanOutcome | null;
  standing: PlanStanding;
  revision: number;
  project: { id: number; slug: string | null } | null;
  current_step: string | null;
  steps: { accepted: number; terminal: number; total: number };
  /** Asked decisions waiting for the operator (C1 a). */
  operator_decisions: number;
  coordinator: PlanCoordinator | null;
  coordinator_connected: boolean;
  needs_operator: boolean;
  /** Coordinator detached five minutes or ended, with nobody assigned (C1 b); never for a resting plan. */
  coordinator_lost: boolean;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  archived_at: string | null;
}

export interface PlanListPage {
  enabled: boolean;
  needs_operator: number;
  active: number;
  /** Per tab, over everything the search and the filters leave. */
  views: Record<PlanView, { total: number; needs_operator: number }>;
  items: PlanRow[];
  next_cursor: string | null;
}

export interface PlanModuleState {
  enabled: boolean;
  protocol_hosts: { ready: number; outdated: number };
  open_plans: number;
  /** Plans whose coordinator is connected right now. */
  working_plans: number;
}

export interface ChecksSummary {
  total: number;
  pass?: number;
  fail?: number;
  error?: number;
  skipped?: number;
  last?: { id: string; name: string; outcome: string; ran_at: string }[];
}

export interface PlanStepResult {
  summary?: string;
  shas?: string[];
  merged_into?: { branch: string; sha: string };
  at?: string;
  by?: unknown;
}

export interface PlanAcceptance {
  verdict: "accepted" | "rejected";
  independence: "proven" | "declared" | "human";
  reviewer: { kind: string; id: string; handoff_label?: string };
  evidence: string;
  at: string;
}

export interface PlanStep {
  id: string;
  step_key: string;
  position: number;
  kind: string | null;
  title: string;
  goal: string;
  depends_on: string[];
  status: StepStatus;
  blocked_reason: { kind: string; ref?: string; text: string } | null;
  revision: number;
  assignee: { address_id: string; session_id: string | null; binding_generation: number | null; claim_generation: number } | null;
  branch: string | null;
  worktree: { host_id?: number; path?: string } | null;
  links: Record<string, unknown>;
  result: PlanStepResult | null;
  acceptance: PlanAcceptance | null;
  drop_reason: string | null;
  checks_summary: ChecksSummary | null;
  handoffs: { id: string; label: string; purpose: "work" | "review"; state: string }[];
  updated_at: string;
  ready: boolean;
  waiting_on: { steps: string[]; decisions: string[] };
}

export interface PlanChoice {
  id: string;
  label: string;
  consequence?: string;
}

export interface PlanOutcomeRecord {
  choice_id?: string;
  text: string;
  by: { kind?: string; id?: string; display?: string } | null;
  at: string;
  source: "question" | "console" | "conversation" | "agent";
  /** How an answer arrived (P4): the console, the portal or an agent. */
  path?: "console" | "portal" | "mcp" | "agent";
  accepted_recommendation?: boolean;
  question_id?: string;
  reason?: string;
}

export interface PlanDecision {
  id: string;
  decision_key: string;
  batch_key: string | null;
  /** The key the board stores this group under; answering the group takes this one. */
  board_batch_key: string | null;
  batch_group: string | null;
  title: string;
  question: string;
  options: PlanChoice[];
  recommendation: { choice_id: string; reason: string } | null;
  /** Step keys this decision blocks. */
  blocks: string[];
  state: DecisionState;
  /** The card #3 question that carries an asked decision. */
  question_ref: { question_id: string; revision: number; portal_prompt_id?: string } | null;
  outcome: PlanOutcomeRecord | null;
  supersedes: (Partial<PlanOutcomeRecord> & { state?: string }) | null;
  revision: number;
  updated_at: string;
}

export interface PlanComplaint {
  id: string;
  complaint_key: string;
  step_key: string | null;
  text: string;
  raised_by: { kind?: string; id?: string; display?: string } | null;
  state: "open" | "resolved" | "rejected";
  resolution: string | null;
  follow_up_step_key: string | null;
  revision: number;
  updated_at: string;
}

export interface PlanLedgerEntry {
  id: string;
  kind: string;
  locator: string;
  host_id: number | null;
  purpose: string;
  step_key: string | null;
  server_ref: { table: string; id: string } | null;
  origin: "explicit" | "auto";
  state: LedgerState;
  keep: { reason_class: string; ref?: string; text: string } | null;
  verification: { method: "server" | "agent"; evidence: string; by: unknown; at: string } | null;
  created_by: Record<string, unknown>;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface PlanCriterion {
  id: string;
  text: string;
  verify?: string;
  assessment?: { met: boolean; evidence: string; by?: unknown; at?: string };
}

export interface PlanRules {
  approvals?: string[];
  prohibitions?: string[];
  push?: string;
  deploy?: string;
  questions_policy?: string;
  require_proven_review?: string[];
  notes?: string;
}

export interface PlanBlockers {
  steps: { step_key: string; status: string }[];
  complaints: { complaint_key: string; step_key: string }[];
  decisions: { decision_key: string; state: string }[];
  criteria: { id: string }[];
  ledger: { id: string; kind: string; locator: string; state: string }[];
}

/** `GET /admin/plans/:id` (`detail` plus the module flag). */
export interface PlanDetail {
  enabled: boolean;
  plan: { id: string; slug: string; title: string; state: PlanState; outcome: PlanOutcome | null; revision: number; project_id: number | null; journal_seq: number; created_at: string; updated_at: string; completed_at: string | null; archived_at: string | null };
  list: PlanRow;
  brief: string | null;
  base: {
    title: string;
    slug: string;
    project: { id: number; slug: string | null } | null;
    card_ref: unknown;
    requester: { kind?: string; id?: string; display?: string } | null;
    /** The verbatim order, or null for a reader the server redacts it from. */
    order: string | null;
    order_redacted: boolean;
    order_sha256: string;
    order_source: { kind?: string; id?: string } | null;
    repo: { origin?: string; target_branch?: string; clone_id?: string } | null;
    host_ids: number[];
    rules: PlanRules;
    created_by: unknown;
    created_at: string;
  };
  start: { sha?: string; version?: string; known_problems?: string[]; observed_at?: string } | null;
  target: { statement: string; criteria: PlanCriterion[] } | null;
  coordinator: PlanCoordinator | null;
  steps: PlanStep[];
  decisions: PlanDecision[];
  complaints: PlanComplaint[];
  ledger: PlanLedgerEntry[];
  handoffs: { id: string; label: string; purpose: string; state: string }[];
  journal_tail: { seq: number; at: string; text: string }[];
  blockers: PlanBlockers | null;
  complete_ready: boolean | null;
  force_close: { by?: unknown; reason: string; leftovers: string[] } | null;
  report: { outcome: string; summary: string; at: string; checks?: { total: number; failed: number } } | null;
}

export interface PlanJournalItem {
  seq: number;
  at: string;
  kind: string;
  step_key: string | null;
  text: string;
  actor: { kind?: string; id?: string; display?: string } | null;
}

export interface PlanCheck {
  id: string;
  step_key: string | null;
  name: string;
  command: string | null;
  outcome: "pass" | "fail" | "error" | "skipped";
  counts: { passed?: number; failed?: number; skipped?: number; total?: number; duration_s?: number } | null;
  commit_sha: string | null;
  log_ref: { kind: string; ref: string; host_id?: number; expires_at?: string } | null;
  ran_by: { kind?: string; id?: string; handoff_label?: string } | null;
  ran_at: string;
}

export interface PlanPage<T> {
  items: T[];
  next_cursor: string | null;
}

/** The ack of a write: compact, with the revision the object now has. */
export interface PlanAck {
  plan_id: string;
  revision: number;
  status?: string;
  object_key?: string | null;
  replayed?: boolean;
  [key: string]: unknown;
}

export const planKeys = {
  all: ["plans"] as const,
  state: ["plans", "state"] as const,
  list: (filter: Record<string, unknown>) => ["plans", "list", filter] as const,
  /** Unfiltered, one row: the page verdict counts what needs the operator over every plan, not the filtered page. */
  summary: ["plans", "summary"] as const,
  detail: (id: string) => ["plan", id] as const,
  journal: (id: string, step?: string) => ["plan", id, "journal", step ?? ""] as const,
  checks: (id: string, step: string) => ["plan", id, "checks", step] as const,
};

/** A query string without empty values: the server's list and journal queries are strict. */
export function planQuery(filters: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  return params.size ? `?${params}` : "";
}

export const plansApi = {
  state: () => api.get<PlanModuleState>(`/admin/plans/state`),
  setEnabled: (enabled: boolean) => api.put<PlanModuleState>(`/admin/plans/state`, { enabled }),
  list: (filter: Record<string, unknown>, signal?: AbortSignal) => api.get<PlanListPage>(`/admin/plans${planQuery(filter)}`, { signal }),
  get: (id: string, signal?: AbortSignal) => api.get<PlanDetail>(`/admin/plans/${encodeURIComponent(id)}`, { signal }),
  journal: (id: string, cursor?: string, step?: string) => api.get<PlanPage<PlanJournalItem>>(`/admin/plans/${encodeURIComponent(id)}/journal${planQuery({ cursor, step })}`),
  checks: (id: string, step: string, cursor?: string) => api.get<PlanPage<PlanCheck>>(`/admin/plans/${encodeURIComponent(id)}/checks${planQuery({ step, cursor })}`),
  review: (id: string, step: string, body: { request_id: string; expected_revision: number; verdict: "accept" | "reject"; evidence: string }) =>
    api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/steps/${encodeURIComponent(step)}/review`, body),
  decline: (id: string, step: string, body: { request_id: string; expected_revision: number; reason: string }) =>
    api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/steps/${encodeURIComponent(step)}/decline`, body),
  override: (id: string, key: string, body: { request_id: string; expected_revision: number; choice_id?: string; text: string }) =>
    api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/decisions/${encodeURIComponent(key)}/override`, body),
  assign: (id: string, body: { request_id: string; address_id: string; reason?: string }) => api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/coordinator`, body),
  cancel: (id: string, body: { request_id: string; reason: string }) => api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/cancel`, body),
  forceClose: (id: string, body: { request_id: string; reason: string; confirm_slug: string }) => api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/force-close`, body),
  archive: (id: string, body: { request_id: string }) => api.post<PlanAck>(`/admin/plans/${encodeURIComponent(id)}/archive`, body),
};
