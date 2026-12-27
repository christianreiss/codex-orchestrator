/**
 * One run in a phrase, the same in the list, on its workflow and on its own page. A run waits for the
 * operator when it cannot go on alone: open questions, a summary to confirm, no agent to do it, a blocker,
 * or a coordinator the server reports as gone. The dot marks what moves, waits for you or failed.
 */
import type { WorkflowRun } from "../../api/workflows";
import { canceledBeforeExecution } from "./helpers.ts";

type RunLike = Pick<WorkflowRun, "status" | "outcome"> & Partial<Pick<WorkflowRun, "attention" | "preparation" | "coordinator" | "cancel_requested" | "evaluation" | "started_at">>;

export type RunGroup = "waiting" | "active" | "finished";
export type RunTone = "plain" | "attention" | "failed";
export interface RunState {
  dot: "working" | "attention" | "failed" | null;
  text: string;
  tone: RunTone;
  group: RunGroup;
}

export const RUN_GROUPS: readonly { id: RunGroup; label: string }[] = [
  { id: "waiting", label: "Needs you" },
  { id: "active", label: "In progress" },
  { id: "finished", label: "Finished" },
];
export const RUN_TONE: Record<RunTone, string> = { plain: "text-muted-foreground", attention: "font-medium text-warning", failed: "font-medium text-destructive" };

const words = (value: string): string => value.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
const OUTCOMES: Record<string, string> = { succeeded: "Succeeded", partial: "Partly succeeded", failed: "Failed", canceled: "Canceled", unknown: "Outcome unknown" };
export const outcomeWord = (outcome: string | null | undefined): string => (outcome ? (OUTCOMES[outcome] ?? words(outcome)) : "No outcome yet");

export function runState(run: RunLike): RunState {
  const waiting = (text: string): RunState => ({ dot: "attention", text, tone: "attention", group: "waiting" });
  const under = (text: string): RunState => ({ dot: null, text, tone: "plain", group: "active" });
  const ended = (text: string, group: RunGroup): RunState => (run.outcome === "failed" ? { dot: "failed", text, tone: "failed", group } : { dot: null, text, tone: "plain", group });
  if (run.attention === "coordinator_not_connected") return waiting("Coordinator not connected");
  switch (run.status) {
    case "pending":
      if (run.preparation?.phase === "clarifying") return waiting("Questions open");
      if (run.preparation?.phase === "awaiting_confirmation") return waiting("Summary to confirm");
      return run.coordinator ? under("Ready to start") : waiting("Needs an agent");
    case "running":
      return { dot: "working", text: run.cancel_requested ? "Stopping" : "Running", tone: "plain", group: "active" };
    case "blocked":
      return waiting("Blocked");
    case "paused":
      return under("Paused");
    case "evaluating":
      // What is still to do comes first: the run stands among those in progress.
      return ended(`${run.evaluation?.status === "draft" ? "Evaluation drafted" : "Awaiting evaluation"}${run.outcome ? ` (${outcomeWord(run.outcome).toLowerCase()})` : ""}`, "active");
    case "completed":
      return ended(canceledBeforeExecution(run) ? "Canceled before it started" : outcomeWord(run.outcome), "finished");
    default:
      return under(words(run.status));
  }
}

/** What waits for the operator first, then work under way, then history; each group keeps the server's order. */
export function groupRuns<T extends RunLike>(runs: readonly T[]): { run: T; state: RunState }[] {
  const rows = runs.map((run) => ({ run, state: runState(run) }));
  return RUN_GROUPS.flatMap((group) => rows.filter((row) => row.state.group === group.id));
}

/** The newest run of each workflow among the loaded runs. */
export function latestRuns<T extends Pick<WorkflowRun, "workflow_id" | "created_at">>(runs: readonly T[]): Map<string, T> {
  const latest = new Map<string, T>();
  for (const run of runs) {
    const known = latest.get(run.workflow_id);
    if (!known || run.created_at > known.created_at) latest.set(run.workflow_id, run);
  }
  return latest;
}
