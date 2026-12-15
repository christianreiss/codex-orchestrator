/**
 * A board import or its preview as live steps, one per project (operator
 * directive 2026-12-15: whatever the console starts that runs elsewhere shows
 * its progress step by step). Pure and import-free so `node --test` loads it.
 *
 * Two sources feed the same reducer, so the steps move whether or not the live
 * link carries progress:
 *   - the console's own request: `started` when it sends, then the answer
 *     (`imported`, `conflicts`, `failed`, `done`);
 *   - the server's `board.import.progress` admin WebSocket event (card #3 P5),
 *     with the payload below. Events of the same project update the same step.
 *
 * Step states are LiveSteps' (`pending`, `active`, `done`, `failed`, `skipped`).
 */

export type ImportPhase = "started" | "project" | "imported" | "conflicts" | "failed" | "done";

/** `board.import.progress`: one phase of one run; `projects` names every project of the run on `started`. */
export interface ImportProgressEvent {
  run_id?: string;
  mode?: "preview" | "import";
  phase: ImportPhase;
  projects?: string[];
  project?: string;
  index?: number;
  total?: number;
  counts?: { cards_created?: number; cards_updated?: number; cards_unchanged?: number };
  conflicts?: number;
  message?: string;
}

// The step model of the shared `page/LiveSteps.svelte` (`live-steps.ts`), restated so this file stays import-free.
export type StepState = "pending" | "active" | "done" | "failed" | "skipped";
export interface ProgressStep {
  id: string;
  label: string;
  state: StepState;
  detail?: string;
}

export interface ImportRun {
  run_id: string | null;
  mode: "preview" | "import";
  /** Project slugs in the order of the run. */
  order: string[];
  steps: Record<string, ProgressStep>;
  finished: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function countsText(event: ImportProgressEvent, preview: boolean): string {
  const counts = event.counts ?? {};
  const parts = [
    counts.cards_created ? `${preview ? "would create" : "created"} ${plural(counts.cards_created, "card", "cards")}` : null,
    counts.cards_updated ? `${preview ? "would update" : "updated"} ${counts.cards_updated}` : null,
    counts.cards_unchanged ? `${counts.cards_unchanged} unchanged` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Nothing to change";
}

function label(project: string, mode: "preview" | "import"): string {
  return `${mode === "preview" ? "Preview" : "Import"} ${project}`;
}

/** Folds one event into the run; an event of another run (another `run_id`) starts afresh. */
export function reduceImport(run: ImportRun | null, event: ImportProgressEvent): ImportRun {
  const mode = event.mode ?? run?.mode ?? "import";
  let next: ImportRun =
    run && (event.phase !== "started" || !event.run_id || event.run_id === run.run_id || !run.run_id)
      ? { ...run, steps: { ...run.steps }, order: [...run.order] }
      : { run_id: event.run_id ?? null, mode, order: [], steps: {}, finished: false };
  if (event.phase === "started") {
    next = { ...next, run_id: event.run_id ?? next.run_id, mode, finished: false };
    for (const project of event.projects ?? (event.project ? [event.project] : [])) {
      if (!next.order.includes(project)) next.order.push(project);
      next.steps[project] = { id: project, label: label(project, mode), state: "pending" };
    }
    return next;
  }
  if (event.phase === "done") {
    for (const id of next.order) if (next.steps[id]!.state === "pending" || next.steps[id]!.state === "active") next.steps[id] = { ...next.steps[id]!, state: "skipped" };
    return { ...next, finished: true };
  }
  // The console's own run has no id until the server's events name it.
  if (!next.run_id && event.run_id) next.run_id = event.run_id;
  const project = event.project;
  if (!project) return next;
  if (!next.order.includes(project)) next.order.push(project);
  const step = next.steps[project] ?? { id: project, label: label(project, mode), state: "pending" as StepState };
  const preview = next.mode === "preview";
  const position = event.index && event.total ? `Project ${event.index} of ${event.total}` : undefined;
  if (event.phase === "project") next.steps[project] = { ...step, state: "active", detail: position ?? (preview ? "Comparing with the earlier board" : "Copying cards, lanes and claims") };
  if (event.phase === "imported") next.steps[project] = { ...step, state: "done", detail: countsText(event, preview) };
  if (event.phase === "conflicts")
    next.steps[project] = { ...step, state: "done", detail: `${countsText(event, preview)}; ${plural(event.conflicts ?? 0, "conflict", "conflicts")} to check` };
  if (event.phase === "failed") next.steps[project] = { ...step, state: "failed", detail: event.message ?? "The import failed; nothing of this project changed." };
  return next;
}

/** The steps in run order, as LiveSteps renders them. */
export function runSteps(run: ImportRun | null): ProgressStep[] {
  return run ? run.order.map((id) => run.steps[id]!) : [];
}
