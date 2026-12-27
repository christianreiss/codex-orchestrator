/** What the Git merges page lists and says, from the clone registry. Pure, so `node --test` can load it. */
import type { GitCloneRow, GitLeaseRow, GitRequestRow, GitStaleWorktreeRow, GitWorktreeRow } from "#lib/api/gitDirector.ts";
import { plural, type Verdict } from "../../verdict/verdict";

export type GitView = "merges" | "worktrees" | "history";
const GIT_VIEWS: readonly string[] = ["merges", "worktrees", "history"];

/** Old `?tab=` links used these names. */
const LEGACY_VIEW: Record<string, GitView> = { activity: "worktrees", merges: "merges", history: "history" };

export function parseGitView(view: string | null, legacyTab: string | null): GitView {
  if (view && GIT_VIEWS.includes(view)) return view as GitView;
  return (legacyTab && LEGACY_VIEW[legacyTab]) || "merges";
}

export type GitRow =
  | { kind: "lease"; id: string; clone: GitCloneRow; lease: GitLeaseRow }
  | { kind: "worktree"; id: string; clone: GitCloneRow; worktree: GitWorktreeRow }
  | { kind: "recent"; id: string; clone: GitCloneRow; request: GitRequestRow }
  | { kind: "stale"; id: string; clone: GitCloneRow; stale: GitStaleWorktreeRow };
export type GitSelection = Pick<GitRow, "kind" | "id">;

export function repoName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

type Registration = GitWorktreeRow | GitStaleWorktreeRow;
/** The worktree a request came from, also when it has been released since. */
function requesterOf(clone: GitCloneRow, request: Pick<GitLeaseRow, "worktree_id">): Registration | null {
  const own = (row: Registration) => row.worktree_id === request.worktree_id;
  return clone.worktrees.find(own) ?? clone.stale.find(own) ?? null;
}

/** "feature → main"; a request whose worktree is gone keeps its target. */
export function mergeName(clone: GitCloneRow, request: Pick<GitLeaseRow, "worktree_id" | "target_branch">): string {
  return `${requesterOf(clone, request)?.branch ?? "Unknown branch"} → ${request.target_branch}`;
}

/** A recorded reason as a sentence of its own: the row already says that it waits. */
export function plainReason(reason: string | null): string | null {
  const text = reason?.replace(/^Wait: /, "").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : null;
}

export interface GitState {
  dot: "on" | "waiting" | "failed" | "off";
  words: string;
  /** The merge it waits for: the words end on its branch (or its agent, for a detached one). */
  holder?: { id: string; name: string };
  /** Why, or what came of it. */
  note?: string | null;
}

/** Whether an open request may merge, whom it waits for, and who waits for it. One merge at a time holds a target branch. */
export function mergeState(clone: GitCloneRow, lease: GitLeaseRow): GitState {
  const rivals = clone.leases.filter((other) => other.request_id !== lease.request_id && other.target_branch === lease.target_branch);
  if (lease.verdict === "allow") {
    const behind = rivals.filter((other) => other.verdict === "wait").length;
    return { dot: "on", words: "May merge", note: behind ? `${plural(behind, "merge waits", "merges wait")} for it` : null };
  }
  const note = plainReason(lease.reason);
  if (lease.verdict === "deny") return { dot: "failed", words: "Denied", note };
  if (lease.verdict !== "wait") return { dot: "off", words: "Decision unknown", note };
  const holder = rivals.find((other) => other.verdict === "allow");
  const by = holder && requesterOf(clone, holder);
  return by ? { dot: "waiting", words: "Waits for", holder: { id: holder.request_id, name: by.branch ?? agentLabel(by) } } : { dot: "waiting", words: "Waits", note };
}

/** How a finished request ended. The decision behind it is a separate fact (`decisionWords`). */
export function endState(request: Pick<GitRequestRow, "verdict" | "outcome" | "reason" | "reported_outcome" | "reported_target_head_sha">): { words: string; note: string | null } {
  const reason = request.verdict === "allow" ? null : plainReason(request.reason);
  const outcome = request.outcome ?? (request.reported_outcome === "merged" ? "merged" : request.reported_outcome === "aborted" ? "failed" : request.verdict === "deny" ? "denied" : null);
  switch (outcome) {
    case "merged": return { words: "Merged", note: request.reported_target_head_sha?.slice(0, 8) ?? null };
    case "failed": return { words: request.reported_outcome === "aborted" ? "Aborted" : "Failed", note: null };
    case "withdrawn": return { words: "Withdrawn", note: request.reported_outcome === "unknown" ? "The agent could not say whether it merged" : reason };
    case "expired": return { words: "Ran out of time", note: null };
    case "denied": return { words: "Denied", note: reason };
    default: return { words: request.reported_outcome === "unknown" ? "The agent could not say whether it merged" : "Result not reported", note: null };
  }
}

const DECIDED_BY = { policy: "by rule", llm: "by the arbiter", operator: "by an operator" } as const;
/** "Allowed by rule". A request from before the decision was kept says so instead of guessing. */
export function decisionWords(request: Pick<GitRequestRow, "verdict" | "decided_by"> & { model?: string | null }): string {
  const what = request.verdict === "allow" ? "Allowed" : request.verdict === "deny" ? "Denied" : request.verdict === "wait" ? "Told to wait" : null;
  if (!what) return "Not recorded";
  return `${what} ${DECIDED_BY[request.decided_by] ?? `by ${request.decided_by}`}${request.model ? ` (${request.model})` : ""}`;
}

export function staleLabel(status: GitStaleWorktreeRow["status"]): string {
  return status === "superseded" ? "Reassigned" : status === "abandoned" ? "Session ended" : status === "released" ? "Released" : "Went quiet";
}

/** When a row's thing happened: a finished one when it ended, an open one when it was last heard of. */
export function rowTime(row: GitRow): string {
  if (row.kind === "lease") return row.lease.requested_at;
  if (row.kind === "worktree") return row.worktree.heartbeat_at;
  if (row.kind === "recent") return row.request.completed_at ?? row.request.requested_at;
  return row.stale.released_at ?? row.stale.last_seen_at;
}

/** The agent by its own name; the OS user when the server knows no session behind the registration. */
export const agentLabel = (agent: Pick<Registration, "username" | "agent_name">): string => agent.agent_name ?? agent.username;

/** Who is behind a row; null when its registration is gone. */
export function rowAgent(row: GitRow): Pick<Registration, "username" | "agent_name" | "engine" | "task" | "branch" | "worktree_path"> | null {
  if (row.kind === "worktree") return row.worktree;
  if (row.kind === "stale") return row.stale;
  return requesterOf(row.clone, row.kind === "lease" ? row.lease : row.request);
}

/** Flatten the clone registry into the rows of one view, applying the search box. */
export function buildGitRows(clones: readonly GitCloneRow[], view: GitView, query = ""): GitRow[] {
  const rows = clones.flatMap((clone): GitRow[] =>
    view === "worktrees" ? clone.worktrees.map((worktree) => ({ kind: "worktree", id: worktree.worktree_id, clone, worktree }))
      : view === "merges" ? clone.leases.map((lease) => ({ kind: "lease", id: lease.request_id, clone, lease }))
        : [...clone.recent.map((request): GitRow => ({ kind: "recent", id: request.request_id, clone, request })),
          ...clone.stale.map((stale): GitRow => ({ kind: "stale", id: stale.worktree_id, clone, stale }))]);
  const needle = query.trim().toLowerCase();
  const found = rows.filter((row) => {
    if (!needle) return true;
    const agent = rowAgent(row);
    const request = row.kind === "lease" ? row.lease : row.kind === "recent" ? row.request : null;
    const target = request?.target_branch ?? (row.kind === "worktree" ? row.worktree.target_branch : null);
    return [row.clone.repo_root, row.clone.remote_url, row.clone.fqdn, agent?.agent_name, agent?.username, agent?.engine, agent?.task, agent?.branch, agent?.worktree_path, target, request?.reason].join(" ").toLowerCase().includes(needle);
  });
  // Whoever waits comes first, the longest wait on top; everything else reads newest first.
  const waits = (row: GitRow) => row.kind === "lease" && row.lease.verdict === "wait";
  return found.sort((a, b) => Number(waits(b)) - Number(waits(a)) || (waits(a) ? rowTime(a).localeCompare(rowTime(b)) : rowTime(b).localeCompare(rowTime(a))));
}

/** The row behind an open sheet, also after it moved on: a merge that finished, a worktree that was released. */
export function findRow(clones: readonly GitCloneRow[], selection: GitSelection | null): GitRow | null {
  if (!selection) return null;
  const all = GIT_VIEWS.flatMap((view) => buildGitRows(clones, view as GitView));
  const as = (kind: GitRow["kind"]) => all.find((row) => row.kind === kind && row.id === selection.id);
  return as(selection.kind) ?? as(selection.kind === "worktree" ? "stale" : "recent") ?? null;
}

/** "1 merge waits · 1 may merge now". A wait settles itself, so nothing here is amber (C1). */
export function gitVerdict(clones: readonly GitCloneRow[]): Verdict | null {
  const leases = clones.flatMap((clone) => clone.leases);
  if (!leases.length && !clones.some((clone) => clone.worktrees.length)) return null;
  const waiting = leases.filter((lease) => lease.verdict === "wait").length;
  const allowed = leases.filter((lease) => lease.verdict === "allow").length;
  return {
    lead: waiting ? { text: plural(waiting, "merge waits", "merges wait"), tone: "muted" } : { text: "No merge waits", tone: "ok" },
    parts: allowed ? [{ text: `${allowed} may merge now`, tone: "muted" }] : [],
  };
}
