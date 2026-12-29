/**
 * Step status rules. Pure functions over rows, so the owner command, dry-run and
 * tests share one table of legal moves.
 *
 *   pending  → in_progress (claim | handoff) → review (update with result) → accepted (review accept)
 *   pending  → review (claim with status review and result: one call, the result is the claim token's)
 *   review   → reopened (review reject | complaint) → in_progress → review …
 *   any non-terminal → blocked ↔ previous;  pending|reopened → dropped (coordinator, reason)
 *   any non-terminal → declined (operator only)
 */
import { planErrors, TERMINAL_STEP_STATUSES, type DecisionRow, type StepRow, type StepStatus } from './contract.js';

const MOVES: Record<StepStatus, readonly StepStatus[]> = {
  pending: ['in_progress', 'blocked', 'dropped', 'declined'],
  in_progress: ['review', 'blocked', 'pending', 'reopened', 'declined'],
  blocked: ['declined'], // plus the status it was blocked from
  review: ['accepted', 'reopened', 'blocked', 'declined'],
  reopened: ['in_progress', 'blocked', 'dropped', 'declined'],
  accepted: ['reopened'],
  dropped: [],
  declined: [],
};

export function isTerminal(status: string): boolean {
  return TERMINAL_STEP_STATUSES.has(status);
}

/** The moves out of `step`'s status; a blocked step may return to the status it was blocked from. */
export function allowedMoves(step: Pick<StepRow, 'status' | 'blockedReason'>): StepStatus[] {
  const status = step.status as StepStatus;
  const moves = [...(MOVES[status] ?? [])];
  if (status === 'blocked') {
    const previous = (step.blockedReason as { previous?: StepStatus } | null)?.previous;
    if (previous && !moves.includes(previous)) moves.unshift(previous);
  }
  return moves;
}

/**
 * The statuses `plan_step update` itself can set from `step`'s status: review,
 * blocked, dropped and a blocked step's way back. `in_progress` is entered by
 * claim or hand-off, `accepted` and `reopened` by a review, `declined` by the
 * operator, so a refusal never offers them as an update target.
 */
export function updateMoves(step: Pick<StepRow, 'status' | 'blockedReason'>): StepStatus[] {
  if (step.status === 'blocked') return allowedMoves(step).filter((status) => status !== 'declined');
  return allowedMoves(step).filter((status) => status === 'review' || status === 'blocked' || status === 'dropped');
}

/** What a refused update says next: a pending or reopened step starts with claim or hand-off. */
export const START_STEP_HINT =
  'A pending or reopened step starts with plan_step action=claim (returns a claim_token; force: true when it is not ready) or action=handoff (coordinator, for a subagent). claim with status review and result submits the result in the same call; then plan_review with the coordinator token.';

/** A submitted result is what the reviewer judges: it is corrected by a rejection and a new submission, never edited. */
export const IN_REVIEW_HINT =
  'A result in review is final. To correct it, the coordinator calls plan_review verdict=reject with evidence, then plan_step action=claim with status review and the corrected result (or hands the step off again). Without the coordinator token, ask the coordinator; a subagent reports to its parent. Checks, journal lines and ledger entries take the coordinator token meanwhile.';

/** Who may review instead of the token that worked on the step; rotating the coordinator token does not help. */
export const OTHER_REVIEWER_HINT =
  'Another token reviews: the coordinator token, or for a result submitted with the coordinator token a review hand-off (plan_step action=handoff purpose=review).';

/** assertMove for `plan_step update`: the refusal lists only what update can do and how to start the step. */
export function assertUpdateMove(step: Pick<StepRow, 'status' | 'blockedReason'>, to: StepStatus): void {
  const allowed = updateMoves(step);
  if (allowed.includes(to)) return;
  const starts = step.status === 'pending' || step.status === 'reopened';
  throw planErrors.transition(step.status, to, allowed, starts ? START_STEP_HINT : undefined);
}

export function assertMove(step: Pick<StepRow, 'status' | 'blockedReason'>, to: StepStatus): void {
  const allowed = allowedMoves(step);
  if (!allowed.includes(to)) throw planErrors.transition(step.status, to, allowed);
}

/** Dependencies must name steps of the same plan and stay acyclic. Returns the offending cycle, if any. */
export function findCycle(steps: ReadonlyArray<{ stepKey: string; dependsOn: readonly string[] }>): string[] | null {
  const edges = new Map(steps.map((step) => [step.stepKey, step.dependsOn]));
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];
  const visit = (node: string): string[] | null => {
    const seen = state.get(node);
    if (seen === 'done') return null;
    if (seen === 'visiting') return [...path.slice(path.indexOf(node)), node];
    state.set(node, 'visiting');
    path.push(node);
    for (const next of edges.get(node) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(node, 'done');
    return null;
  };
  for (const node of edges.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

export function assertDependencies(steps: ReadonlyArray<{ stepKey: string; dependsOn: readonly string[] }>): void {
  const keys = new Set(steps.map((step) => step.stepKey));
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      if (dependency === step.stepKey) throw planErrors.validation(`Step ${step.stepKey} depends on itself`, 'depends_on');
      if (!keys.has(dependency)) throw planErrors.validation(`Step ${step.stepKey} depends on unknown step ${dependency}`, 'depends_on');
    }
  }
  const cycle = findCycle(steps);
  if (cycle) throw planErrors.validation(`Step dependencies form a cycle: ${cycle.join(' → ')}`, 'depends_on');
}

/** What a step still waits on. `ready` is derived, never stored. */
export function waitingOn(
  step: Pick<StepRow, 'stepKey' | 'dependsOn'>,
  steps: readonly Pick<StepRow, 'stepKey' | 'status'>[],
  decisions: readonly Pick<DecisionRow, 'decisionKey' | 'state' | 'blocksStepKeys'>[],
): { steps: string[]; decisions: string[] } {
  const byKey = new Map(steps.map((row) => [row.stepKey, row.status]));
  return {
    steps: step.dependsOn.filter((key) => !['accepted', 'dropped'].includes(byKey.get(key) ?? '')),
    decisions: decisions
      .filter((decision) => (decision.state === 'open' || decision.state === 'asked') && decision.blocksStepKeys.includes(step.stepKey))
      .map((decision) => decision.decisionKey),
  };
}

export function isReady(
  step: Pick<StepRow, 'stepKey' | 'dependsOn' | 'status'>,
  steps: readonly Pick<StepRow, 'stepKey' | 'status'>[],
  decisions: readonly Pick<DecisionRow, 'decisionKey' | 'state' | 'blocksStepKeys'>[],
): boolean {
  if (step.status !== 'pending' && step.status !== 'reopened') return false;
  const waiting = waitingOn(step, steps, decisions);
  return waiting.steps.length === 0 && waiting.decisions.length === 0;
}

export function emptyChecksSummary() {
  return { total: 0, pass: 0, fail: 0, error: 0, skipped: 0, last: [] as Array<{ id: string; name: string; outcome: string; ran_at: string }> };
}

/** The step row keeps counts and the last three checks, so the brief and the gate never read cold history. */
export function addCheckToSummary(
  summary: Record<string, unknown> | null,
  check: { id: string; name: string; outcome: string; ran_at: string },
): ReturnType<typeof emptyChecksSummary> {
  const current = { ...emptyChecksSummary(), ...(summary as Partial<ReturnType<typeof emptyChecksSummary>> | null) };
  const counts = current as unknown as Record<string, number>;
  counts[check.outcome] = (counts[check.outcome] ?? 0) + 1;
  return { ...current, total: current.total + 1, last: [check, ...(current.last ?? [])].slice(0, 3) };
}
