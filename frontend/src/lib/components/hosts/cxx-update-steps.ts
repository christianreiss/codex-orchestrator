/**
 * A host's cxx self-update as live steps (LIVE-1). The steps come only from
 * what the host's cxx reported (`cxx_update` of the host list and detail,
 * docs/interface-api.md → `POST /host/cxx-update/report`); a host whose cxx
 * predates the reports has `cxx_update: null` and no steps are drawn.
 */
import type { LiveStep } from "#lib/components/page/live-steps.ts";
import type { CxxUpdateView } from "#lib/api/types.ts";

type Phase = keyof CxxUpdateView["reached"];

const PHASES: ReadonlyArray<{ id: Phase; label: string }> = [
  { id: "started", label: "Started" },
  { id: "downloaded", label: "Downloaded" },
  { id: "verified", label: "Verified" },
  { id: "swapped", label: "Installed" },
];

/** In flight, finished cleanly (calm, collapses), or failed (the only one that warns). */
export type CxxUpdateKind = "inflight" | "done" | "failed";

export function cxxUpdateKind(update: Pick<CxxUpdateView, "status">): CxxUpdateKind {
  return update.status === "failed" ? "failed" : update.status === "running" ? "done" : "inflight";
}

const STALLED = "no report for 30 minutes";

export function cxxUpdateSteps(update: CxxUpdateView): LiveStep[] {
  const failed = update.status === "failed";
  const running = update.status === "running";
  const steps: LiveStep[] = [];
  // A step the host did not report, before one it did, was not observed: it is not drawn.
  const last = PHASES.reduce((n, p, i) => (update.reached[p.id] ? i : n), -1);
  let waiting = false;
  PHASES.forEach((p, i) => {
    const at = update.reached[p.id];
    if (at) return void steps.push({ id: p.id, label: p.label, state: "done", at });
    if (i < last) return;
    if (failed) {
      // The failure happened in the step after the last one reached.
      const here = !waiting;
      waiting = true;
      steps.push(here ? { id: p.id, label: p.label, state: "failed", detail: update.reason, at: update.updated_at } : { id: p.id, label: p.label, state: "skipped" });
    } else if (!waiting) {
      waiting = true;
      steps.push({ id: p.id, label: p.label, state: "active", detail: update.stalled ? STALLED : null });
    } else steps.push({ id: p.id, label: p.label, state: "pending" });
  });
  const label = `Running ${update.target_version}`;
  if (running) steps.push({ id: "running", label, state: "done" });
  else if (failed) steps.push({ id: "running", label, state: "skipped" });
  else if (!waiting) steps.push({ id: "running", label, state: "active", detail: update.stalled ? STALLED : "when the host reports the new version" });
  else steps.push({ id: "running", label, state: "pending" });
  return steps;
}

/** The one calm line of a finished update. */
export function cxxUpdateDoneText(update: Pick<CxxUpdateView, "target_version">): string {
  return `Updated to cxx ${update.target_version}`;
}
