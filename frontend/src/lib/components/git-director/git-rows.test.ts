import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./git-rows.ts";
const { buildGitRows, mergeBranches, requestOutcome, staleLabel, verdictLabel, verdictVariant } = (await import(modulePath)) as typeof import("./git-rows");

const clone = (over: Record<string, unknown> = {}) =>
  ({
    clone_id: "c1", host_id: 1, fqdn: null, repo_root: "/srv/repo", remote_url: null, remote_key: null, last_seen_at: "2026-01-01T00:00:00Z",
    worktrees: [{ worktree_id: "w1", worktree_path: "/srv/repo/wt", username: "dev", engine: "codex", branch: "feat/a", task: null, target_branch: "main" }],
    leases: [], stale: [], recent: [], ...over,
  }) as never;

describe("git merges rows", () => {
  it("shows a waiting request as information, not a warning", () => {
    assert.equal(verdictVariant("wait"), "info");
    assert.equal(verdictVariant("allow"), "success");
    assert.equal(verdictVariant("deny"), "destructive");
  });
  it("words what the agent reported", () => {
    const base = { verdict: "allow" as const, reported_target_head_sha: null };
    assert.equal(requestOutcome({ ...base, reported_outcome: "merged", reported_target_head_sha: "0123456789abcdef" }), "Merged at 01234567");
    assert.equal(requestOutcome({ ...base, reported_outcome: "aborted" }), "Aborted");
    assert.equal(requestOutcome({ ...base, reported_outcome: null }), "Outcome not reported");
    assert.equal(requestOutcome({ verdict: "deny", reported_outcome: null, reported_target_head_sha: null }), null);
  });
  it("words how a request ended apart from its decision", () => {
    const none = { reported_outcome: null, reported_target_head_sha: null };
    assert.equal(requestOutcome({ verdict: "allow", outcome: "merged", reported_outcome: "merged", reported_target_head_sha: "0123456789abcdef" }), "Merged at 01234567");
    assert.equal(requestOutcome({ verdict: "allow", outcome: "failed", ...none }), "Failed");
    assert.equal(requestOutcome({ verdict: "wait", outcome: "withdrawn", ...none }), "Withdrawn");
    assert.equal(requestOutcome({ verdict: "allow", outcome: "expired", ...none }), "Lease expired");
    assert.equal(requestOutcome({ verdict: "deny", outcome: "denied", ...none }), "Denied");
    // A request from before the decision was kept: unknown decision, but how it ended is still said.
    assert.equal(requestOutcome({ verdict: null, outcome: "withdrawn", ...none }), "Withdrawn");
    assert.equal(verdictLabel(null), "decision unknown");
    assert.equal(verdictLabel("allow"), "allow");
    assert.equal(verdictVariant(null), "secondary");
  });
  it("names the source branch and requester of a request", () => {
    assert.deepEqual(mergeBranches(clone(), { worktree_id: "w1", target_branch: "main" }), { source: "feat/a", requester: "dev · codex" });
    assert.deepEqual(mergeBranches(clone(), { worktree_id: "gone", target_branch: "main" }), { source: null, requester: null });
  });
  it("lists released registrations and puts History in time order across kinds", () => {
    const rows = buildGitRows(
      [clone({
        recent: [{ request_id: "r1", worktree_id: "w1", target_branch: "main", verdict: "allow", requested_at: "2026-01-01T10:00:00Z", completed_at: "2026-01-01T10:05:00Z" }],
        stale: [
          { worktree_id: "s1", worktree_path: "/a", username: "dev", status: "released", last_seen_at: "2026-01-01T09:00:00Z", released_at: "2026-01-01T11:00:00Z" },
          { worktree_id: "s2", worktree_path: "/b", username: "dev", status: "expired", last_seen_at: "2026-01-01T08:00:00Z", released_at: "2026-01-01T07:00:00Z" },
        ],
      })],
      "history", "",
    );
    assert.deepEqual(rows.map((row) => row.id), ["s1", "r1", "s2"]);
    assert.equal(staleLabel("released"), "Released");
  });
});
