/**
 * The plan pages' words and rules, pure and import-light so `node --test` loads them. The server decides
 * what needs the operator (`operator_decisions`, `coordinator_lost` on every row); this only words it.
 *
 * Operator rule C1 (DESIGN.md): two things on a plan carry a warning or a count, asked decisions waiting
 * for the operator and a coordinator that is not connected with nobody assigned, until the plan has rested
 * for three days (operator decision 2026-12-29). Open complaints, uncleared
 * resources, failed checks, stalled steps, agent-decided decisions and expired logs are plain words.
 */
import type { ChecksSummary, DecisionState, LedgerState, PlanAcceptance, PlanCheck, PlanDecision, PlanLedgerEntry, PlanListPage, PlanOutcome, PlanRow, PlanState, PlanStep, PlanView, StepStatus } from "../../api/plans";
import type { LiveStep, StepState } from "../page/live-steps";
import type { RunState } from "../workflows/run-state";

/** Coordinator takeover opens five minutes after detach (`COORDINATOR_TAKEOVER_MS`). */
export const TAKEOVER_MS = 5 * 60_000;

const STATE_WORDS: Record<PlanState, string> = { draft: "Draft", active: "Active", paused: "Paused", closing: "Closing", completed: "Finished" };
const OUTCOME_WORDS: Record<PlanOutcome, string> = { succeeded: "Succeeded", partial: "Partly done", failed: "Failed", canceled: "Canceled" };

export type PlanGroup = "waiting" | "working" | "open" | "resting" | "finished";
export type PlanStateView = Omit<RunState, "dot" | "group"> & { dot: "progress" | "attention" | null; group: PlanGroup };
/** What waits for the operator first, then work under way, then what lies open, what nobody touched, and history. */
export const PLAN_GROUPS: readonly { id: PlanGroup; label: string }[] = [
  { id: "waiting", label: "Needs you" },
  { id: "working", label: "In progress" },
  { id: "open", label: "Open" },
  { id: "resting", label: "Untouched for 3 days" },
  { id: "finished", label: "Finished" },
];

/** One plan in a phrase, the same in the list and on its page: what it waits for from the operator, else where it is. */
export function planState(plan: Pick<PlanRow, "state" | "standing" | "outcome" | "current_step" | "operator_decisions" | "coordinator_lost" | "coordinator_connected">): PlanStateView {
  const waiting = (text: string): PlanStateView => ({ dot: "attention", text, tone: "attention", group: "waiting" });
  const decisions = plan.operator_decisions === 1 ? "1 decision" : `${plan.operator_decisions} decisions`;
  if (plan.state !== "completed" && plan.operator_decisions > 0) return waiting(plan.coordinator_lost ? `${decisions}, coordinator not connected` : decisions);
  if (plan.state !== "completed" && plan.coordinator_lost) return waiting("Coordinator not connected");
  if (plan.state === "completed") return { dot: null, text: plan.outcome ? OUTCOME_WORDS[plan.outcome] : STATE_WORDS.completed, tone: "plain", group: "finished" };
  // An active plan is in progress only while its agent is there; without one it says so.
  const working = plan.standing === "working";
  const word = plan.state !== "active" ? (STATE_WORDS[plan.state] ?? plan.state) : working ? "In progress" : "No agent";
  return { dot: working ? "progress" : null, text: plan.state === "active" && plan.current_step ? `${word}, step ${plan.current_step}` : word, tone: "plain", group: plan.standing };
}

/** The rows by `PLAN_GROUPS`; each group keeps the server's order. */
export function groupPlans(plans: readonly PlanRow[]): { plan: PlanRow; state: PlanStateView }[] {
  const rows = plans.map((plan) => ({ plan, state: planState(plan) }));
  return PLAN_GROUPS.flatMap(({ id }) => rows.filter((row) => row.state.group === id));
}

// ─────────────────────────── tabs ─────────────────────────────

/** From this many plans on the list is cut into tabs (operator decision 2026-12-29: "more than 10"). */
export const TABS_ABOVE = 10;
export const PLAN_VIEWS: readonly { id: PlanView; label: string; empty: string }[] = [
  { id: "progress", label: "In progress", empty: "No agent works on a plan right now" },
  { id: "open", label: "Open", empty: "No open plan" },
  { id: "finished", label: "Finished", empty: "No finished plan yet" },
];
type ViewCounts = PlanListPage["views"];
export const plansTotal = (views: ViewCounts | undefined): number => (views ? PLAN_VIEWS.reduce((sum, { id }) => sum + views[id].total, 0) : 0);
/** Where the page opens: at the work under way, else at what is open, else at the history. */
export const startView = (views: ViewCounts): PlanView => PLAN_VIEWS.find(({ id }) => views[id].total > 0)?.id ?? "open";

/** What the agent gets that "Check unfinished plans" starts; the Skill holds the rules. */
export const TIDY_INSTRUCTION = "Read skill://plan-tidy and follow it: check the open plans that no agent works on, close those that are provably done, and tell me what is left of the others.";

export const TERMINAL_STEPS: ReadonlySet<StepStatus> = new Set(["accepted", "dropped", "declined"]);

/** What a step's mark cannot say: nothing for an accepted one, nor for one that waits for its turn. In a `closed` plan nothing moves any more. */
export function stepWord(step: Pick<PlanStep, "status" | "ready">, closed = false): string | null {
  if (closed && !TERMINAL_STEPS.has(step.status)) return step.status === "pending" ? "Not started" : "Not finished";
  const words: Partial<Record<StepStatus, string>> = { in_progress: "In progress", blocked: "Blocked", review: "In review", reopened: "Reopened", dropped: "Dropped", declined: "Declined" };
  return step.status === "pending" && step.ready ? "Ready" : (words[step.status] ?? null);
}

const MARK: Record<StepStatus, StepState> = { accepted: "done", in_progress: "active", reopened: "active", review: "active", dropped: "skipped", declined: "skipped", blocked: "pending", pending: "pending" };
/** A step as a `LiveSteps` entry. Never `failed`: a reopened or blocked step or a failed check is agent work in progress (C1). */
export const liveStep = (step: Pick<PlanStep, "step_key" | "title" | "status">, closed = false): LiveStep => ({ id: step.step_key, label: step.title, state: closed && !TERMINAL_STEPS.has(step.status) ? "skipped" : (MARK[step.status] ?? "pending") });

/** Steps in plan order. */
export const orderedSteps = (steps: readonly PlanStep[]): PlanStep[] => [...steps].sort((a, b) => a.position - b.position || a.step_key.localeCompare(b.step_key));

/** "4 checks · 1 fail" (a plain count, agent work), or "No checks". */
export function checksWords(summary: ChecksSummary | null | undefined): string {
  const total = summary?.total ?? 0;
  if (!total) return "No checks";
  const failed = (summary?.fail ?? 0) + (summary?.error ?? 0);
  return `${total} ${total === 1 ? "check" : "checks"}${failed ? ` · ${failed} ${failed === 1 ? "fail" : "fails"}` : ""}`;
}

const REVIEWER: Record<PlanAcceptance["independence"], string> = { human: "by a person", proven: "by an independent agent", declared: "by a subagent of the coordinator" };
/** "Accepted by a person": the verdict and how independent the reviewer was. */
export const reviewWords = (acceptance: Pick<PlanAcceptance, "verdict" | "independence">): string => `${acceptance.verdict === "accepted" ? "Accepted" : "Rejected"} ${REVIEWER[acceptance.independence] ?? acceptance.independence}`;

export const shortSha = (sha: string): string => sha.slice(0, 8);

const CHECK_WORDS: Record<PlanCheck["outcome"], string> = { pass: "Passed", fail: "Failed", error: "Error", skipped: "Skipped" };
export const checkOutcomeWord = (outcome: string): string => CHECK_WORDS[outcome as PlanCheck["outcome"]] ?? outcome;

/** "12 of 14 passed, 0.8 s" from a check's counts. */
export function checkCounts(counts: PlanCheck["counts"]): string | null {
  if (!counts) return null;
  const parts: string[] = [];
  if (counts.total !== undefined) parts.push(`${counts.passed ?? 0} of ${counts.total} passed`);
  else if (counts.passed !== undefined) parts.push(`${counts.passed} passed`);
  if (counts.failed && counts.total === undefined) parts.push(`${counts.failed} failed`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  if (counts.duration_s !== undefined) parts.push(`${counts.duration_s} s`);
  return parts.length ? parts.join(", ") : null;
}

const LOG_KIND: Record<string, string> = { project_file: "Log in the project's files", transfer: "Log in shared files", host_path: "Log on the host", workflow_run: "Log in a workflow run" };
/** A log reference's words: a transfer past its expiry reads "Log expired" in plain text (C1). */
export function logWords(ref: PlanCheck["log_ref"], now = Date.now()): { text: string; expired: boolean } | null {
  if (!ref) return null;
  const expired = ref.kind === "transfer" && ref.expires_at ? Date.parse(ref.expires_at) <= now : false;
  return { text: expired ? "Log expired" : ref.kind === "url" ? "Open log" : (LOG_KIND[ref.kind] ?? "Log recorded"), expired };
}

/** An agent as the plan pages name it; `engine` and `host` only where the console knows them. */
export interface PlanAgent {
  name: string;
  engine?: string | null;
  host?: string | null;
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

// ─────────────────────────── decisions ─────────────────────────────

export interface DecisionSections {
  /** Asked and waiting for the operator: the Needs-you section. */
  asked: PlanDecision[];
  /** Not asked yet; once the plan is closed, whatever it left without an answer. */
  open: PlanDecision[];
  /** Decided by an agent for the operator: plain, with Change decision. */
  decided: PlanDecision[];
  answered: PlanDecision[];
  withdrawn: PlanDecision[];
}

/** In a `closed` plan nothing waits for the operator any more. */
export function decisionSections(decisions: readonly PlanDecision[], closed = false): DecisionSections {
  const by = (...states: DecisionState[]) => decisions.filter((decision) => states.includes(decision.state));
  return { asked: closed ? [] : by("asked"), open: closed ? by("asked", "open") : by("open"), decided: by("decided"), answered: by("answered"), withdrawn: by("withdrawn") };
}

export interface DecisionBatch {
  key: string;
  /** The group's key on the board, which answers it as one. */
  boardKey: string | null;
  label: string;
  decisions: PlanDecision[];
}

/** Decisions grouped by batch in first-seen order; decisions without a batch share one unnamed group last. */
export function decisionBatches(decisions: readonly PlanDecision[]): DecisionBatch[] {
  const batches = new Map<string, DecisionBatch>();
  for (const decision of decisions) {
    const key = decision.batch_key ?? "";
    const batch = batches.get(key) ?? { key, boardKey: decision.board_batch_key, label: decision.batch_group ?? decision.batch_key ?? "", decisions: [] };
    if (!batch.label && decision.batch_group) batch.label = decision.batch_group;
    batch.decisions.push(decision);
    batches.set(key, batch);
  }
  return [...batches.values()].sort((a, b) => Number(a.key === "") - Number(b.key === ""));
}

/** The label of a decision's option, or its id. */
export const optionLabel = (decision: Pick<PlanDecision, "options">, id: string | undefined): string | null => (id ? (decision.options.find((option) => option.id === id)?.label ?? id) : null);

const SOURCES: Record<NonNullable<PlanDecision["outcome"]>["source"], string> = { question: "answered on the board", console: "set in the console", conversation: "recorded by an agent from a conversation", agent: "decided by an agent" };
const PATHS: Record<string, string> = { console: "answered in the console", portal: "answered in the portal", mcp: "answered by an agent", agent: "answered by an agent" };
/** Where an outcome came from: "answered in the portal, as recommended". */
export function outcomeSource(outcome: NonNullable<PlanDecision["outcome"]>): string {
  if (outcome.path) return `${PATHS[outcome.path] ?? outcome.path}${outcome.accepted_recommendation ? ", as recommended" : ""}`;
  return SOURCES[outcome.source] ?? outcome.source ?? "";
}
/** What was decided, in one line: the choice and the words that came with it. */
export function outcomeWords(decision: Pick<PlanDecision, "options" | "outcome">): string {
  if (!decision.outcome) return "No outcome recorded";
  const choice = optionLabel(decision, decision.outcome.choice_id);
  const text = decision.outcome.text.trim();
  return [choice, text === choice ? "" : text].filter(Boolean).join(": ");
}

// ─────────────────────────── resources ─────────────────────────────

export const LEDGER_FILTERS: { value: "" | LedgerState; label: string }[] = [
  { value: "", label: "All" },
  { value: "active", label: "In use" },
  { value: "removed", label: "Removed" },
  { value: "verified", label: "Verified" },
  { value: "kept", label: "Kept" },
];

export const filterLedger = (ledger: readonly PlanLedgerEntry[], filter: string): PlanLedgerEntry[] => (filter ? ledger.filter((entry) => entry.state === filter) : [...ledger]);

const KINDS: Record<string, string> = { dir: "Directory", db: "Database", unit: "Service", slop_job: "Slop job" };
/** "Merge request", "Database": what the entry is. */
export const ledgerKind = (kind: string): string => KINDS[kind] ?? kind.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Where the entry stands, and who checked that it is gone: "Verified by the server". */
export function ledgerWords(entry: Pick<PlanLedgerEntry, "state" | "keep" | "verification">): string {
  if (entry.state === "kept") return entry.keep ? `Kept, ${entry.keep.reason_class.replace(/_/g, " ")}` : "Kept";
  if (entry.state === "verified") return `Verified by ${entry.verification?.method === "agent" ? "an agent" : "the server"}`;
  return entry.state === "removed" ? "Removed" : "In use";
}

export const PLAN_STATE_FILTERS: { value: "" | PlanState; label: string }[] = [
  { value: "", label: "Any state" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "closing", label: "Closing" },
  { value: "completed", label: "Finished" },
  { value: "draft", label: "Draft" },
];
