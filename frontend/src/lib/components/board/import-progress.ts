/**
 * A board import or its preview as live steps, one per project (operator
 * directive 2026-12-15: whatever the console starts that runs elsewhere shows
 * its progress step by step). Pure and import-free so `node --test` loads it.
 *
 * The server publishes each step of a run as the admin WebSocket event
 * `board.import.progress` (card #3 P5, `api/src/services/board/import-progress.ts`):
 * `started` (the number of projects), `project` (project N of M begins),
 * `imported`, `conflicts`, `failed` (with the error) and `done`; one run shares
 * one `run_id`, a preview carries `dry_run: true`. The console feeds the same
 * reducer from its own request (without a `run_id` until the server names one),
 * so the steps move with or without a live link.
 *
 * Step states are those of `page/LiveSteps.svelte`.
 */

export type ImportStep = "started" | "project" | "imported" | "conflicts" | "failed" | "done";

/** `board.import.progress`; the console's own events leave out what it does not know. */
export interface ImportProgressEvent {
  run_id?: string | null;
  trigger?: "boot" | "console";
  dry_run?: boolean;
  step: ImportStep;
  total?: number;
  index?: number | null;
  project?: { id?: number; slug: string } | null;
  counts?: { cards_created?: number; cards_updated?: number; cards_unchanged?: number; conflicts?: number } | null;
  error?: { code?: string; message: string } | null;
  summary?: { imported: number; conflicts: number; failed: number } | null;
}

// The step model of `page/LiveSteps.svelte` (`live-steps.ts`), restated so this file stays import-free.
export type StepState = "pending" | "active" | "done" | "failed" | "skipped";
export interface ProgressStep {
  id: string;
  label: string;
  state: StepState;
  detail?: string;
}

export interface ImportRun {
  run_id: string | null;
  preview: boolean;
  total: number | null;
  /** Project slugs in the order of the run. */
  order: string[];
  steps: Record<string, ProgressStep>;
  finished: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function countsText(counts: ImportProgressEvent["counts"], preview: boolean): string {
  const c = counts ?? {};
  const parts = [
    c.cards_created ? `${preview ? "would create" : "created"} ${plural(c.cards_created, "card", "cards")}` : null,
    c.cards_updated ? `${preview ? "would update" : "updated"} ${c.cards_updated}` : null,
    c.cards_unchanged ? `${c.cards_unchanged} unchanged` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Nothing to change";
}

const label = (slug: string, preview: boolean) => `${preview ? "Preview" : "Import"} ${slug}`;

/** Folds one step into the run; a `started` of another run (another `run_id`) starts afresh. */
export function reduceImport(run: ImportRun | null, event: ImportProgressEvent): ImportRun {
  const fresh = (): ImportRun => ({ run_id: event.run_id ?? null, preview: event.dry_run === true, total: event.total ?? null, order: [], steps: {}, finished: false });
  const sameRun = run && (!event.run_id || !run.run_id || event.run_id === run.run_id);
  if (event.step === "started" && (!sameRun || run!.finished)) {
    // A server `started` for the run the console just began names it; anything else is a new run.
    if (run && sameRun && !run.run_id && event.run_id && !run.finished) return { ...run, run_id: event.run_id, total: event.total ?? run.total };
    return fresh();
  }
  const next: ImportRun = run && sameRun ? { ...run, steps: { ...run.steps }, order: [...run.order] } : fresh();
  if (!next.run_id && event.run_id) next.run_id = event.run_id;
  if (event.total !== undefined) next.total = event.total;
  if (event.step === "started") return next;
  if (event.step === "done") {
    for (const id of next.order) {
      const step = next.steps[id]!;
      if (step.state === "pending" || step.state === "active") next.steps[id] = { ...step, state: "skipped", detail: "Not reached" };
    }
    return { ...next, finished: true };
  }
  const slug = event.project?.slug;
  if (!slug) return next;
  if (!next.order.includes(slug)) next.order.push(slug);
  const step = next.steps[slug] ?? { id: slug, label: label(slug, next.preview), state: "pending" as StepState };
  const position = event.index && next.total ? `Project ${event.index} of ${next.total}` : null;
  if (event.step === "project")
    next.steps[slug] = { ...step, state: "active", detail: position ?? (next.preview ? "Comparing with the previous board" : "Copying cards, lanes and claims") };
  if (event.step === "imported") next.steps[slug] = { ...step, state: "done", detail: countsText(event.counts, next.preview) };
  if (event.step === "conflicts")
    next.steps[slug] = { ...step, state: "done", detail: `${countsText(event.counts, next.preview)}; ${plural(event.counts?.conflicts ?? 0, "conflict", "conflicts")} to check` };
  if (event.step === "failed") next.steps[slug] = { ...step, state: "failed", detail: event.error?.message ?? "The import failed; nothing of this project changed." };
  return next;
}

/** The steps in run order, as LiveSteps renders them. */
export function runSteps(run: ImportRun | null): ProgressStep[] {
  return run ? run.order.map((id) => run.steps[id]!) : [];
}
