/**
 * The plan pages' words and rules, kept pure and import-light so `node --test`
 * loads them. The components render what these return; the server decides what
 * needs the operator (`needs_operator`, `operator_decisions`, `coordinator_lost`
 * on every row), the browser never re-derives it.
 *
 * Operator rule C1 (DESIGN.md): only two things on a plan carry a warning or a
 * count: asked decisions waiting for the operator, and a coordinator that is not
 * connected with nobody assigned. Open complaints, an uncleared ledger, failed
 * checks, stalled steps, agent-decided decisions and expired log references are
 * plain words, never counted and never tinted.
 */
import type { ChecksSummary, DecisionState, LedgerState, PlanAcceptance, PlanCheck, PlanDecision, PlanLedgerEntry, PlanOutcome, PlanRow, PlanState, PlanStep, StepStatus } from "../../api/plans";
import type { LiveStep } from "../page/live-steps";

/** Coordinator takeover opens five minutes after detach (`COORDINATOR_TAKEOVER_MS`). */
export const TAKEOVER_MS = 5 * 60_000;

const STATE_WORDS: Record<PlanState, string> = { draft: "Draft", active: "Active", paused: "Paused", closing: "Closing", completed: "Completed" };
const OUTCOME_WORDS: Record<PlanOutcome, string> = { succeeded: "succeeded", partial: "partly done", failed: "failed", canceled: "canceled" };

/** "Active", "Completed · succeeded". One state word per plan. */
export function stateWord(plan: { state: PlanState; outcome: PlanOutcome | null }): string {
  const word = STATE_WORDS[plan.state] ?? plan.state;
  return (plan.state === "completed" || plan.state === "closing") && plan.outcome ? `${word} · ${OUTCOME_WORDS[plan.outcome]}` : word;
}

export const STEP_STATUS_WORDS: Record<StepStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  blocked: "Blocked",
  review: "In review",
  accepted: "Accepted",
  reopened: "Reopened",
  dropped: "Dropped",
  declined: "Declined",
};

/** The step word; a pending step that can start says "Ready". */
export function stepWord(step: Pick<PlanStep, "status" | "ready">): string {
  return step.status === "pending" && step.ready ? "Ready" : (STEP_STATUS_WORDS[step.status] ?? step.status);
}

export const TERMINAL_STEPS: ReadonlySet<StepStatus> = new Set(["accepted", "dropped", "declined"]);

/**
 * A step as a `LiveSteps` entry. Never `failed`: a reopened step, a failed check
 * or a blocked step is agent work in progress (C1), so it keeps a neutral state
 * and says what it is in words.
 */
export function liveStep(step: PlanStep): LiveStep {
  const base = { id: step.step_key, label: step.step_key };
  switch (step.status) {
    case "accepted":
      return { ...base, state: "done", at: step.acceptance?.at ?? step.updated_at, detail: null };
    case "in_progress":
      return { ...base, state: "active", at: null, detail: "In progress" };
    case "reopened":
      return { ...base, state: "active", at: null, detail: "Reopened" };
    case "review":
      return { ...base, state: "active", at: null, detail: "In review" };
    case "blocked":
      return { ...base, state: "pending", at: null, detail: "Blocked" };
    case "dropped":
    case "declined":
      return { ...base, state: "skipped", at: null, detail: STEP_STATUS_WORDS[step.status] };
    default:
      return { ...base, state: "pending", at: null, detail: step.ready ? "Ready" : null };
  }
}

/** Steps in plan order. */
export const orderedSteps = (steps: readonly PlanStep[]): PlanStep[] => [...steps].sort((a, b) => a.position - b.position || a.step_key.localeCompare(b.step_key));

/** "4 checks · 1 fail" (a plain count, agent work), or "No checks". */
export function checksWords(summary: ChecksSummary | null | undefined): string {
  const total = summary?.total ?? 0;
  if (!total) return "No checks";
  const failed = (summary?.fail ?? 0) + (summary?.error ?? 0);
  return `${total} ${total === 1 ? "check" : "checks"}${failed ? ` · ${failed} ${failed === 1 ? "fail" : "fails"}` : ""}`;
}

/** "Accepted · human", "Accepted · declared", "Rejected · human". */
export function reviewWords(acceptance: PlanAcceptance | null | undefined): string | null {
  if (!acceptance) return null;
  return `${acceptance.verdict === "accepted" ? "Accepted" : "Rejected"} · ${acceptance.independence}`;
}

export const shortSha = (sha: string): string => sha.slice(0, 8);

const CHECK_WORDS: Record<PlanCheck["outcome"], string> = { pass: "Passed", fail: "Failed", error: "Error", skipped: "Skipped" };
export const checkOutcomeWord = (outcome: string): string => CHECK_WORDS[outcome as PlanCheck["outcome"]] ?? outcome;

/** "12 of 14 passed · 0.8 s" from a check's counts. */
export function checkCounts(counts: PlanCheck["counts"]): string | null {
  if (!counts) return null;
  const parts: string[] = [];
  if (counts.total !== undefined) parts.push(`${counts.passed ?? 0} of ${counts.total} passed`);
  else if (counts.passed !== undefined) parts.push(`${counts.passed} passed`);
  if (counts.failed) parts.push(`${counts.failed} failed`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  if (counts.duration_s !== undefined) parts.push(`${counts.duration_s} s`);
  return parts.length ? parts.join(" · ") : null;
}

/** A log reference's words: a transfer past its expiry reads "Log expired" in plain text (C1). */
export function logWords(ref: PlanCheck["log_ref"], now = Date.now()): { text: string; expired: boolean } | null {
  if (!ref) return null;
  const expired = ref.kind === "transfer" && ref.expires_at ? Date.parse(ref.expires_at) <= now : false;
  return { text: expired ? "Log expired" : ref.kind === "url" ? "Open log" : `Log · ${ref.kind.replace(/_/g, " ")}`, expired };
}

// ─────────────────────────── attention ─────────────────────────────

type CoordinatorLike = Pick<NonNullable<PlanRow["coordinator"]>, "connected" | "detached_at" | "takeover_open" | "session_ended">;

/** When the coordinator's takeover window opens, if it has not yet and no event will say so (null otherwise). */
export function takeoverDueAt(plan: { state: PlanState; coordinator: CoordinatorLike | null }): string | null {
  const coordinator = plan.coordinator;
  if (plan.state === "completed" || !coordinator || coordinator.connected || coordinator.takeover_open || coordinator.session_ended || !coordinator.detached_at) return null;
  const at = Date.parse(coordinator.detached_at);
  return Number.isFinite(at) ? new Date(at + TAKEOVER_MS).toISOString() : null;
}

/** What a row says when the coordinator is lost (the server's rule), else nothing. */
export function coordinatorWords(row: Pick<PlanRow, "coordinator_lost" | "state">): string | null {
  return row.state !== "completed" && row.coordinator_lost ? "Coordinator not connected" : null;
}

// ─────────────────────────── decisions ─────────────────────────────

export interface DecisionSections {
  /** Asked and waiting for the operator: the Needs-you section. */
  asked: PlanDecision[];
  /** Not asked yet. */
  open: PlanDecision[];
  /** Decided by an agent for the operator: plain, with Change decision. */
  decided: PlanDecision[];
  answered: PlanDecision[];
  withdrawn: PlanDecision[];
}

export function decisionSections(decisions: readonly PlanDecision[]): DecisionSections {
  const by = (state: DecisionState) => decisions.filter((decision) => decision.state === state);
  return { asked: by("asked"), open: by("open"), decided: by("decided"), answered: by("answered"), withdrawn: by("withdrawn") };
}

export interface DecisionBatch {
  key: string;
  label: string;
  decisions: PlanDecision[];
}

/** Decisions grouped by batch in first-seen order; decisions without a batch share one unnamed group last. */
export function decisionBatches(decisions: readonly PlanDecision[]): DecisionBatch[] {
  const batches = new Map<string, DecisionBatch>();
  for (const decision of decisions) {
    const key = decision.batch_key ?? "";
    const batch = batches.get(key) ?? { key, label: decision.batch_group ?? decision.batch_key ?? "", decisions: [] };
    if (!batch.label && decision.batch_group) batch.label = decision.batch_group;
    batch.decisions.push(decision);
    batches.set(key, batch);
  }
  return [...batches.values()].sort((a, b) => Number(a.key === "") - Number(b.key === ""));
}

/** The label of a decision's option, or its id. */
export const optionLabel = (decision: Pick<PlanDecision, "options">, id: string | undefined): string | null => (id ? (decision.options.find((option) => option.id === id)?.label ?? id) : null);

/** The outcome line of a decided or answered decision: the choice, the text, and where it came from. */
export function outcomeWords(decision: PlanDecision): string {
  const outcome = decision.outcome;
  if (!outcome) return "No outcome recorded";
  const choice = optionLabel(decision, outcome.choice_id);
  const sources: Record<string, string> = { question: "answered on the board", console: "set in the console", conversation: "recorded by agent from a conversation", agent: "decided by agent" };
  const paths: Record<string, string> = { console: "in the console", portal: "in the portal", mcp: "by an agent", agent: "by an agent" };
  const how = outcome.path ? `answered ${paths[outcome.path] ?? outcome.path}${outcome.accepted_recommendation ? ", recommendation accepted" : ""}` : outcome.source ? (sources[outcome.source] ?? outcome.source) : "";
  return `${choice ? `${choice}: ` : ""}${outcome.text}${how ? ` (${how})` : ""}`;
}

// ─────────────────────────── ledger ─────────────────────────────

export const LEDGER_FILTERS: { value: "" | LedgerState; label: string }[] = [
  { value: "", label: "All entries" },
  { value: "active", label: "Active" },
  { value: "removed", label: "Removed" },
  { value: "verified", label: "Verified" },
  { value: "kept", label: "Kept" },
];

export const filterLedger = (ledger: readonly PlanLedgerEntry[], filter: string): PlanLedgerEntry[] => (filter ? ledger.filter((entry) => entry.state === filter) : [...ledger]);

export function ledgerStateWord(entry: Pick<PlanLedgerEntry, "state" | "keep">): string {
  if (entry.state === "kept") return entry.keep ? `Kept · ${entry.keep.reason_class.replace(/_/g, " ")}` : "Kept";
  return entry.state[0]!.toUpperCase() + entry.state.slice(1);
}

export const PLAN_STATE_FILTERS: { value: "" | PlanState; label: string }[] = [
  { value: "", label: "All states" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "closing", label: "Closing" },
  { value: "completed", label: "Completed" },
  { value: "draft", label: "Draft" },
];
