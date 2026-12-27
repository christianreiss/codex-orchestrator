import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const modulePath: string = "./git-rows.ts";
const textModule: string = "../../verdict/verdict.ts";
const { agentLabel, buildGitRows, decisionWords, endState, findRow, gitVerdict, holderOf, mergeName, mergeState, parseGitView, plainReason, queueState, queueSteps, staleLabel, withQueues } = (await import(modulePath)) as typeof import("./git-rows");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const lease = (over: Record<string, unknown> = {}) => ({ request_id: "r1", worktree_id: "w1", target_branch: "main", verdict: "wait", decided_by: "policy", reason: "Wait: another worktree holds the lease on this branch.", overlap: [], lease_expires_at: null, requested_at: "2026-01-01T10:00:00Z", ...over });
const clone = (over: Record<string, unknown> = {}) =>
  ({
    clone_id: "c1", host_id: 1, fqdn: null, repo_root: "/srv/repo", remote_url: null, remote_key: null, last_seen_at: "2026-01-01T00:00:00Z",
    worktrees: [
      { worktree_id: "w1", worktree_path: "/srv/repo/a", username: "ada", engine: "codex", branch: "feat/a", task: null, target_branch: "main", heartbeat_at: "2026-01-01T10:00:00Z" },
      { worktree_id: "w2", worktree_path: "/srv/repo/b", username: "grace", engine: "claude", branch: "feat/b", task: "Second", target_branch: "main", heartbeat_at: "2026-01-01T10:00:00Z" },
    ],
    leases: [], stale: [], recent: [], ...over,
  }) as never;
const ended = { reported_outcome: null, reported_target_head_sha: null, reason: null };

describe("git merges rows", () => {
  it("names whom a merge waits for: the one that may merge into the same branch", () => {
    const repo = clone({ leases: [lease(), lease({ request_id: "r2", worktree_id: "w2", verdict: "allow" }), lease({ request_id: "r3", worktree_id: "w2", verdict: "allow", target_branch: "release" })] });
    assert.deepEqual(mergeState(repo, lease() as never), { dot: "waiting", words: "Waits for", holder: { id: "r2", name: "feat/b" } });
    assert.deepEqual(mergeState(repo, lease({ request_id: "r2", verdict: "allow" }) as never), { dot: "on", words: "May merge", note: "1 merge waits for it" });
  });
  it("knows who holds the branch, also when nobody can say whose merge that is", () => {
    const may = lease({ request_id: "r2", worktree_id: "gone", verdict: "allow" });
    const repo = clone({ leases: [lease(), may, lease({ request_id: "r3", worktree_id: "w2", target_branch: "release" })] });
    assert.equal(holderOf(repo, lease() as never)?.request_id, "r2");
    assert.equal(mergeState(repo, lease() as never).words, "Waits");
    // The one that holds it is not its own rival, and another branch is another matter.
    assert.equal(holderOf(repo, may as never), undefined);
    assert.equal(holderOf(repo, lease({ request_id: "r3", target_branch: "release" }) as never), undefined);
  });
  it("calls an agent by its own name, and by its user only when the server knows no session", () => {
    assert.equal(agentLabel({ username: "root", agent_name: "Therese" }), "Therese");
    assert.equal(agentLabel({ username: "root" }), "root");
    const repo = clone({ worktrees: [{ worktree_id: "w1", worktree_path: "/srv/repo/a", username: "root", agent_name: "Therese", engine: "codex", branch: "feat/a", task: null, target_branch: "main", heartbeat_at: "2026-01-01T10:00:00Z" }] });
    assert.equal(buildGitRows([repo], "worktrees", "therese").length, 1);
  });
  it("gives the recorded reason when nobody holds the branch", () => {
    assert.deepEqual(mergeState(clone({ leases: [lease()] }), lease() as never), { dot: "waiting", words: "Waits", note: "Another worktree holds the lease on this branch." });
    assert.equal(plainReason("  "), null);
  });
  it("keeps an unknown decision unknown", () => {
    assert.equal(mergeState(clone(), lease({ verdict: null }) as never).words, "Decision unknown");
    assert.equal(decisionWords({ verdict: null, decided_by: "policy" }), "Not recorded");
    assert.equal(decisionWords({ verdict: "deny", decided_by: "llm", model: "test-arbiter" }), "Denied by the arbiter (test-arbiter)");
  });
  it("words what the agent reported", () => {
    assert.deepEqual(endState({ ...ended, verdict: "allow", reported_outcome: "merged", reported_target_head_sha: "0123456789abcdef" }), { words: "Merged", note: "01234567" });
    assert.equal(endState({ ...ended, verdict: "allow", reported_outcome: "aborted" }).words, "Aborted");
    assert.equal(endState({ ...ended, verdict: "allow" }).words, "Result not reported");
    assert.equal(endState({ ...ended, verdict: "deny", reason: "Paths overlap" }).words, "Denied");
  });
  it("words how a request ended apart from its decision", () => {
    assert.equal(endState({ ...ended, verdict: "allow", outcome: "failed" }).words, "Failed");
    assert.equal(endState({ ...ended, verdict: "wait", outcome: "withdrawn" }).words, "Withdrawn");
    assert.equal(endState({ ...ended, verdict: "allow", outcome: "expired" }).words, "Ran out of time");
    assert.deepEqual(endState({ ...ended, verdict: "deny", outcome: "denied", reason: "Paths overlap" }), { words: "Denied", note: "Paths overlap" });
    // A request from before the decision was kept: unknown decision, but how it ended is still said.
    assert.equal(endState({ ...ended, verdict: null, outcome: "withdrawn" }).words, "Withdrawn");
  });
  it("names a merge by its branches, also when the worktree is gone", () => {
    assert.equal(mergeName(clone(), { worktree_id: "w1", target_branch: "main" }), "feat/a → main");
    assert.equal(mergeName(clone(), { worktree_id: "gone", target_branch: "main" }), "Unknown branch → main");
  });
  it("puts who waits first, the longest wait on top", () => {
    const rows = buildGitRows([clone({ leases: [lease({ request_id: "new", requested_at: "2026-01-01T12:00:00Z" }), lease({ request_id: "may", verdict: "allow", requested_at: "2026-01-01T13:00:00Z" }), lease({ request_id: "old", requested_at: "2026-01-01T09:00:00Z" })] })], "merges");
    assert.deepEqual(rows.map((row) => row.id), ["old", "new", "may"]);
  });
  it("joins the requests for one branch into its queue: who may merge first, then in the order they asked", () => {
    const at = (hour: string) => `2026-01-01T${hour}:00:00Z`;
    const rows = buildGitRows([
      clone({ leases: [
        lease({ request_id: "second", worktree_id: "w2", requested_at: at("12") }), lease({ request_id: "alone", target_branch: "release", requested_at: at("11") }),
        lease({ request_id: "may", worktree_id: "gone", verdict: "allow", requested_at: at("13") }), lease({ request_id: "first", requested_at: at("09") }),
      ] }),
      // The same branch of another checkout has a queue of its own, or none.
      clone({ clone_id: "c2", leases: [lease({ request_id: "elsewhere", requested_at: at("10") })] }),
    ], "merges");
    const items = withQueues(rows);
    assert.deepEqual(items.map((item) => (item.kind === "queue" ? item.rows.map((row) => row.id) : item.id)), [["may", "first", "second"], "elsewhere", "alone"]);
    const queue = items[0];
    assert.ok(queue?.kind === "queue");
    assert.equal(queue.target, "main");
    assert.deepEqual(queueSteps(queue).map((step) => [step.label, step.state]), [["Unknown branch → main", "active"], ["feat/a → main", "pending"], ["feat/b → main", "pending"]]);
  });
  it("leaves out in a queue what the place says already, and keeps why somebody waits for nobody", () => {
    const states = (leases: Record<string, unknown>[]) => { const queue = withQueues(buildGitRows([clone({ leases })], "merges"))[0]; assert.ok(queue?.kind === "queue"); return queue.rows.map(queueState); };
    assert.deepEqual(states([lease(), lease({ request_id: "r2", worktree_id: "w2", verdict: "allow" })]), [{ dot: "on", words: "May merge" }, { dot: "waiting", words: "Waits" }]);
    assert.deepEqual(states([lease({ reason: "Paths overlap" }), lease({ request_id: "r2", worktree_id: "w2", reason: null, requested_at: "2026-01-01T11:00:00Z" })]), [{ dot: "waiting", words: "Waits", note: "Paths overlap" }, { dot: "waiting", words: "Waits", note: null }]);
  });
  it("lists released registrations and puts History in time order across kinds", () => {
    const rows = buildGitRows(
      [clone({
        recent: [lease({ verdict: "allow", completed_at: "2026-01-01T10:05:00Z" })],
        stale: [
          { worktree_id: "s1", worktree_path: "/a", username: "ada", status: "released", last_seen_at: "2026-01-01T09:00:00Z", released_at: "2026-01-01T11:00:00Z" },
          { worktree_id: "s2", worktree_path: "/b", username: "ada", status: "expired", last_seen_at: "2026-01-01T08:00:00Z", released_at: "2026-01-01T07:00:00Z" },
        ],
      })],
      "history",
    );
    assert.deepEqual(rows.map((row) => row.id), ["s1", "r1", "s2"]);
    assert.equal(staleLabel("released"), "Released");
  });
  it("searches branch, agent, task, host and repository", () => {
    for (const query of ["feat/b", "grace", "second", "/srv/repo"]) assert.ok(buildGitRows([clone()], "worktrees", query).some((row) => row.id === "w2"), query);
    assert.equal(buildGitRows([clone()], "worktrees", "missing").length, 0);
  });
  it("follows an open entry after it ended", () => {
    const before = { kind: "lease", id: "r1" } as const;
    assert.equal(findRow([clone({ leases: [lease()] })], before)?.kind, "lease");
    assert.equal(findRow([clone({ recent: [lease({ outcome: "merged" })] })], before)?.kind, "recent");
    assert.equal(findRow([clone()], before), null);
  });
  it("keeps the old tab links working", () => {
    assert.equal(parseGitView(null, "activity"), "worktrees");
    assert.equal(parseGitView("settings", null), "merges");
    assert.equal(parseGitView(null, "unknown"), "merges");
  });
});

describe("git merges verdict", () => {
  it("says who waits, who may merge and how much is going on, without raising an alarm", () => {
    const verdict = gitVerdict([clone({ leases: [lease(), lease({ request_id: "r2", worktree_id: "w2", verdict: "allow" })] })])!;
    assert.equal(verdictText(verdict), "1 merge waits · 1 may merge now");
    assert.equal(verdict.lead.tone, "muted");
  });
  it("says that nothing waits, and nothing at all for an empty registry", () => {
    assert.equal(verdictText(gitVerdict([clone()])!), "No merge waits");
    assert.equal(gitVerdict([]), null);
  });
});
