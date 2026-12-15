import type {
  GitCloneRow,
  GitLeaseRow,
  GitRequestRow,
  GitStaleWorktreeRow,
  GitVerdict,
  GitWorktreeRow,
} from "#lib/api/gitDirector.ts";

export type GitView = "merges" | "worktrees" | "history" | "settings";
export const GIT_VIEWS: readonly GitView[] = ["merges", "worktrees", "history", "settings"];

/** Old `?tab=` links used these names. */
const LEGACY_VIEW: Record<string, GitView> = { activity: "worktrees", merges: "merges", history: "history" };

export function parseGitView(view: string | null, legacyTab: string | null): GitView {
  if (view && (GIT_VIEWS as readonly string[]).includes(view)) return view as GitView;
  if (legacyTab && LEGACY_VIEW[legacyTab]) return LEGACY_VIEW[legacyTab];
  return "merges";
}

export type GitSelectionKind = "worktree" | "lease" | "recent" | "stale";
export type GitSelection = { cloneId: string; kind: GitSelectionKind; id: string };

export type GitRow =
  | { kind: "lease"; id: string; clone: GitCloneRow; lease: GitLeaseRow }
  | { kind: "worktree"; id: string; clone: GitCloneRow; worktree: GitWorktreeRow }
  | { kind: "recent"; id: string; clone: GitCloneRow; request: GitRequestRow }
  | { kind: "stale"; id: string; clone: GitCloneRow; stale: GitStaleWorktreeRow };

export function repoName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/** A waiting request resolves itself on the agent's next poll, so it is information, not a warning. */
export function verdictVariant(verdict: GitVerdict | string | null): "success" | "info" | "destructive" | "secondary" {
  return verdict === "allow" ? "success" : verdict === "wait" ? "info" : verdict === "deny" ? "destructive" : "secondary";
}

/** The decision as a word. A request from before the decision was kept says so instead of guessing. */
export function verdictLabel(verdict: GitVerdict | null): string {
  return verdict ?? "decision unknown";
}

export function staleLabel(status: GitStaleWorktreeRow["status"]): string {
  return status === "superseded" ? "Reassigned" : status === "abandoned" ? "Session ended" : status === "released" ? "Released" : "Went quiet";
}

/** How a finished request ended, as a separate fact from its decision (muted words, never a warning). */
export function requestOutcome(request: Pick<GitRequestRow, "verdict" | "outcome" | "reported_outcome" | "reported_target_head_sha">): string | null {
  const outcome = request.outcome ?? null;
  if (outcome === "merged" || (outcome === null && request.reported_outcome === "merged"))
    return request.reported_target_head_sha ? `Merged at ${request.reported_target_head_sha.slice(0, 8)}` : "Merged";
  if (outcome === "failed" || (outcome === null && request.reported_outcome === "aborted")) return request.reported_outcome === "aborted" ? "Aborted" : "Failed";
  if (outcome === "withdrawn") return request.reported_outcome === "unknown" ? "Withdrawn, agent reported an unknown outcome" : "Withdrawn";
  if (outcome === "expired") return "Lease expired";
  if (outcome === "denied") return "Denied";
  if (request.verdict === "deny") return null;
  if (request.reported_outcome === "unknown") return "Agent reported an unknown outcome";
  return request.verdict === "allow" || request.verdict === null ? "Outcome not reported" : null;
}

/** The instant a History entry belongs at: when it ended, else when it was asked or last seen. */
export function historyTime(row: GitRow): string {
  if (row.kind === "recent") return row.request.completed_at ?? row.request.requested_at;
  if (row.kind === "stale") return row.stale.released_at ?? row.stale.last_seen_at;
  return "";
}

/** Branch cell: source branch → target branch, from the registration the request came from. */
export function mergeBranches(clone: GitCloneRow, request: Pick<GitLeaseRow, "worktree_id" | "target_branch">): { source: string | null; requester: string | null } {
  const worktree = clone.worktrees.find((w) => w.worktree_id === request.worktree_id);
  const retired = clone.stale.find((w) => w.worktree_id === request.worktree_id);
  const who = worktree ?? retired;
  return {
    source: who?.branch ?? null,
    requester: who ? `${who.username}${who.engine ? ` · ${who.engine}` : ""}` : null,
  };
}

const matcher = (query: string) => (...values: (string | null | undefined)[]) => values.join(" ").toLowerCase().includes(query.trim().toLowerCase());

/** Flatten the clone registry into the rows of one view, applying the search box. */
export function buildGitRows(clones: GitCloneRow[], view: GitView, query: string): GitRow[] {
  const matches = matcher(query);
  const rows: GitRow[] = [];
  for (const clone of clones) {
    const base = [clone.repo_root, clone.remote_url, clone.fqdn] as const;
    const wt = (id: string) => clone.worktrees.find((w) => w.worktree_id === id);
    if (view === "worktrees") {
      for (const w of clone.worktrees) {
        if (matches(...base, w.username, w.task, w.branch, w.target_branch, w.worktree_path)) rows.push({ kind: "worktree", id: w.worktree_id, clone, worktree: w });
      }
    } else if (view === "merges") {
      for (const l of clone.leases) {
        const w = wt(l.worktree_id);
        if (matches(...base, l.target_branch, l.reason, w?.username, w?.task, w?.branch, w?.worktree_path)) rows.push({ kind: "lease", id: l.request_id, clone, lease: l });
      }
    } else if (view === "history") {
      for (const r of clone.recent) {
        const w = wt(r.worktree_id);
        if (matches(...base, r.target_branch, r.reason, w?.username, w?.task, w?.branch, w?.worktree_path)) rows.push({ kind: "recent", id: r.request_id, clone, request: r });
      }
      for (const s of clone.stale) {
        if (matches(...base, s.username, s.task, s.branch, s.worktree_path)) rows.push({ kind: "stale", id: s.worktree_id, clone, stale: s });
      }
    }
  }
  // History reads in time order across every clone and kind.
  if (view === "history") rows.sort((a, b) => historyTime(b).localeCompare(historyTime(a)));
  return rows;
}

/** Sheet title and subtitle for a selection (the record may have vanished since it was clicked). */
export function selectionTitle(clone: GitCloneRow | undefined, selection: GitSelection | null): { title: string; subtitle: string } {
  const kind = selection?.kind;
  const found = !clone || !selection
    ? false
    : kind === "worktree"
      ? clone.worktrees.some((w) => w.worktree_id === selection.id)
      : kind === "stale"
        ? clone.stale.some((w) => w.worktree_id === selection.id)
        : clone.leases.some((l) => l.request_id === selection.id) || clone.recent.some((l) => l.request_id === selection.id);
  const title = !found ? "Details unavailable" : kind === "worktree" ? "Worktree details" : kind === "stale" ? "Released registration" : "Merge decision";
  const subtitle = clone ? `${repoName(clone.repo_root)} · ${clone.fqdn ?? clone.host_id}` : "This record may have expired or been released.";
  return { title, subtitle };
}
