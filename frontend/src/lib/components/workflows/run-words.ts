/** The tasks and the history of a run as marks and words, apart from the markup so the rules are tested. */
import type { WorkflowEvent, WorkflowRun, WorkflowTask } from "../../api/workflows";
import type { LiveStep, StepState } from "../page/live-steps";
import { canceledBeforeExecution } from "./helpers.ts";
import type { RunTone } from "./run-state.ts";

const STEP: Record<string, StepState> = { succeeded: "done", running: "active", failed: "failed", skipped: "skipped" };
/** A blocked or uncertain task is neither done nor failed: its mark stays open and the words beside it say why. */
export const taskStep = (task: Pick<WorkflowTask, "task_id" | "title" | "status">): LiveStep => ({ id: task.task_id, label: task.title, state: STEP[task.status] ?? "pending" });

const TASK_WORDS: Record<string, { text: string; tone: RunTone }> = {
  failed: { text: "Failed", tone: "failed" },
  blocked: { text: "Blocked", tone: "attention" },
  uncertain: { text: "Outcome unclear", tone: "attention" },
  skipped: { text: "Skipped", tone: "plain" },
};
/** The state a task's mark cannot say; nothing for one that is waiting, running or done. */
export const taskWord = (status: string): { text: string; tone: RunTone } | null => TASK_WORDS[status] ?? null;
/** Tasks somebody has to look at before the run can end well. */
export const isTaskIssue = (task: Pick<WorkflowTask, "status">): boolean => ["uncertain", "blocked", "failed"].includes(task.status);

/**
 * Finished work at the head of a long list, which folds into one row so the work under way is in view.
 * The last two stay: they are what the current step builds on.
 */
export function foldedHead<T>(items: readonly T[], settled: (item: T) => boolean, limit = 10): number {
  if (items.length <= limit) return 0;
  const first = items.findIndex((item) => !settled(item));
  const head = first === -1 ? items.length : first - 2;
  return head > 2 ? head : 0;
}
export const foldedTasks = (tasks: readonly Pick<WorkflowTask, "status">[]): number => foldedHead(tasks, (task) => task.status === "succeeded" || task.status === "skipped");

/**
 * What happens before an agent works: questions, the summary somebody confirms, the start. Only what
 * really happened is done; in a run canceled before it started (D-21) the rest was skipped, not done.
 */
export function preparationSteps(run: Pick<WorkflowRun, "status" | "outcome" | "started_at" | "preparation" | "coordinator">): LiveStep[] {
  const confirmed = !!run.preparation?.confirmation;
  const reached = confirmed ? 2 : run.preparation?.phase === "awaiting_confirmation" ? 1 : 0;
  const never = canceledBeforeExecution(run);
  const state = (index: number): StepState => (index < reached ? "done" : never ? "skipped" : index === reached ? "active" : "pending");
  return [
    { id: "questions", label: reached > 0 ? "Questions answered" : never ? "Questions not answered" : "Answer the questions", state: state(0), waiting: true },
    { id: "summary", label: confirmed ? "Summary confirmed" : never ? "Summary not confirmed" : "Confirm the summary", state: state(1), waiting: true },
    { id: "work", label: never ? "Not executed" : confirmed ? "Ready to start" : "An agent does the work", state: state(2), waiting: !run.coordinator },
    ...(never ? [] : [{ id: "report", label: "Report", state: "pending" as const }]),
  ];
}

export type RunAction = "pause" | "block" | "resume" | "prepare_cancel" | "request_cancel";
/** Which changes the server accepts from an operator in this state; it refuses the others. */
export function runActions(run: Pick<WorkflowRun, "status" | "coordinator" | "preparation">): Record<RunAction, boolean> {
  const prepared = run.status === "pending" && (!run.coordinator || !!run.preparation);
  return {
    pause: run.status === "running",
    block: ["running", "paused"].includes(run.status),
    resume: ["paused", "blocked"].includes(run.status),
    prepare_cancel: prepared,
    request_cancel: !prepared && ["running", "paused", "blocked"].includes(run.status),
  };
}

const EVENT_WORDS: Record<string, string> = {
  "run.created": "prepared the run",
  "run.configure": "changed the answers",
  "run.present_summary": "put the summary up for confirmation",
  "run.confirm_summary": "confirmed the summary",
  "run.start": "started the run",
  "run.pause": "paused the run",
  "run.block": "recorded a blocker",
  "run.resume": "resumed the run",
  "run.coordinator_acquire": "took the coordination",
  "run.coordinator_transfer": "handed the coordination over",
  "run.coordinator_recover": "assigned a coordinator",
  "run.request_cancel": "asked to cancel the run",
  "run.prepared_cancel": "canceled the run before it started",
  "run.finished": "ended the work",
  "note.note": "left a note",
  "note.knowledge": "read a source",
  "note.improvement": "suggested an improvement",
  "member.invited": "invited an agent",
  "member.accepted": "joined the run",
  "member.declined": "declined the invitation",
  "member.revoked": "withdrew an invitation",
  "member.left": "left the run",
  "member.removed": "removed an agent",
  "evaluation.save_draft": "drafted the evaluation",
  "evaluation.finalize": "finished the evaluation",
  "evaluation.conflict": "found a newer version of the workflow while evaluating",
};
const TASK_EVENTS: Record<string, (task: string) => string> = {
  acquire: (task) => `took ${task}`,
  renew: (task) => `is still on ${task}`,
  release: (task) => `gave ${task} back`,
  reconcile: (task) => `checked how ${task} ended`,
  retry: (task) => `allowed another try at ${task}`,
  skip: (task) => `skipped ${task}`,
};
const RESULTS: Record<string, (task: string) => string> = {
  succeeded: (task) => `finished ${task}`,
  failed: (task) => `failed at ${task}`,
  blocked: (task) => `is blocked at ${task}`,
  uncertain: (task) => `could not tell how ${task} ended`,
};

/** One event as a sentence without its subject ("finished “Sign the packages”"), with what was written along. */
export function eventWords(event: Pick<WorkflowEvent, "type" | "detail">, titleOf: (taskId: string) => string | undefined): { text: string; note?: string } {
  const detail = (event.detail ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const note = text(detail.reason) ?? text(detail.text);
  const [area, action = ""] = event.type.split(".");
  if (area === "task") {
    const id = text(detail.task_id);
    const task = id ? `“${titleOf(id) ?? id}”` : "a task";
    const say = action === "result" ? RESULTS[String(detail.status)] : TASK_EVENTS[action];
    if (say) return { text: say(task), note };
  }
  return { text: EVENT_WORDS[event.type] ?? event.type.replaceAll(/[._]/g, " "), note };
}

/** Who did it: an agent's or an operator's name, or what kind of actor it was. */
export function actorName(actor: unknown): string {
  if (!actor || typeof actor !== "object") return "Somebody";
  const { name, address_id, kind } = actor as Record<string, unknown>;
  return String(name ?? address_id ?? (kind === "admin" ? "Operator" : "An agent"));
}
