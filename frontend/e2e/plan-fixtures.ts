/**
 * Plans (card #2) as the e2e suite answers them: one plan that waits on the
 * operator (an asked decision whose board question is the board fixture's), a
 * second whose coordinator is lost, and a finished one. The shapes follow
 * `api/src/services/plans/console.ts`. Open complaints, failed checks and an
 * uncleared ledger are in the data on purpose: the page must not count them (C1).
 */
import type { PlanDetail, PlanListPage, PlanRow } from "../src/lib/api/plans";

export const PLAN_ID = "11111111-1111-4111-8111-111111111111";
export const LOST_ID = "22222222-2222-4222-8222-222222222222";
export const DONE_ID = "33333333-3333-4333-8333-333333333333";
export const QUESTION_ID = "q0000000-0000-4000-8000-000000000001";
/** Where the board keeps the plan's "audit" group: its key starts with the plan's id. */
export const BOARD_BATCH = "p11111111:audit";
const T = "2026-12-15T09:00:00.000Z";

const coordinator = (connected: boolean, lost: boolean) => ({
  address_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Vivien", host_id: 1, engine: "claude", session_id: "s1", generation: 1, connected,
  detached_at: connected ? null : "2026-12-15T08:00:00.000Z", session_ended: false, takeover_open: lost, token_issued: true, assignment: null,
});

export const listRow = (changes: Partial<PlanRow>): PlanRow => ({
  id: PLAN_ID, slug: "audit-2026-12-14", title: "Audit follow-up", state: "active", outcome: null, standing: "working", revision: 14, project: { id: 1, slug: "fleet-console" }, current_step: "P3",
  steps: { accepted: 1, terminal: 1, total: 4 }, operator_decisions: 1, coordinator: coordinator(true, false), coordinator_connected: true, needs_operator: true, coordinator_lost: false,
  created_at: "2026-12-14T08:00:00.000Z", updated_at: T, completed_at: null, archived_at: null, ...changes,
});

export const planRows = (): PlanRow[] => [
  listRow({}),
  listRow({ id: LOST_ID, slug: "docs-sweep", title: "Documentation sweep", standing: "open", operator_decisions: 0, coordinator: coordinator(false, true), coordinator_connected: false, coordinator_lost: true, current_step: "S-02", updated_at: "2026-12-15T08:30:00.000Z" }),
  listRow({ id: DONE_ID, slug: "readme-shots", title: "README screenshots", project: { id: 2, slug: "website" }, state: "completed", outcome: "succeeded", standing: "finished", current_step: null, steps: { accepted: 3, terminal: 3, total: 3 }, operator_decisions: 0, needs_operator: false, coordinator: null, coordinator_connected: false, updated_at: "2026-12-14T18:00:00.000Z", completed_at: "2026-12-14T18:00:00.000Z" }),
];

/** Twelve plans: enough for tabs. One is worked on, one lost its agent today, two lie untouched, eight are over. */
export const manyRows = (working = 1): PlanRow[] => [
  ...Array.from({ length: working }, (_, i) => listRow({ id: `44444444-4444-4444-8444-44444444444${i}`, slug: `under-way-${i}`, title: `Under way ${i + 1}`, operator_decisions: 0, needs_operator: false })),
  ...planRows().slice(1, 2),
  ...["Old camera", "Shadow run"].map((title, i) => listRow({ id: `55555555-5555-4555-8555-55555555555${i}`, slug: `resting-${i}`, title, standing: "resting", operator_decisions: 0, needs_operator: false, coordinator: coordinator(false, true), coordinator_connected: false, updated_at: "2026-12-10T09:00:00.000Z" })),
  ...Array.from({ length: 9 - working }, (_, i) => listRow({ id: `66666666-6666-4666-8666-66666666666${i}`, slug: `over-${i}`, title: `Finished work ${i + 1}`, state: "completed", outcome: "succeeded", standing: "finished", current_step: null, operator_decisions: 0, needs_operator: false, coordinator: null, coordinator_connected: false, completed_at: T })),
];

const VIEW_OF = { working: "progress", open: "open", resting: "open", finished: "finished" } as const;
/** `GET /admin/plans` over `rows`, as the server answers it (`adminList`). */
export function listPage(rows: PlanRow[], query = new URLSearchParams()): PlanListPage {
  const q = query.get("q")?.toLowerCase(), state = query.get("state"), view = query.get("view");
  const asked = rows.filter((row) => (!q || row.title.toLowerCase().includes(q)) && (!state || row.state === state) && (!query.get("attention") || row.needs_operator));
  const count = (id: string) => { const listed = asked.filter((row) => VIEW_OF[row.standing] === id); return { total: listed.length, needs_operator: listed.filter((row) => row.needs_operator).length }; };
  return {
    enabled: true, needs_operator: rows.filter((row) => row.needs_operator).length, active: rows.filter((row) => row.state === "active").length,
    views: { progress: count("progress"), open: count("open"), finished: count("finished") },
    items: asked.filter((row) => !view || VIEW_OF[row.standing] === view), next_cursor: null,
  };
}

const step = (key: string, position: number, status: PlanDetail["steps"][number]["status"], extra: Partial<PlanDetail["steps"][number]> = {}): PlanDetail["steps"][number] => ({
  id: `st-${key}`, step_key: key, position, kind: null, title: `Step ${key}`, goal: `Goal of ${key}: do the work and record the result.`, depends_on: [], status, blocked_reason: null, revision: 2,
  assignee: null, branch: null, worktree: null, links: {}, result: null, acceptance: null, drop_reason: null, checks_summary: null, handoffs: [], updated_at: T, ready: false, waiting_on: { steps: [], decisions: [] }, ...extra,
});

export function planDetail(changes: Partial<PlanDetail> = {}): PlanDetail {
  const row = listRow({});
  return {
    enabled: true,
    plan: { id: PLAN_ID, slug: row.slug, title: row.title, state: "active", outcome: null, revision: 14, project_id: 1, journal_seq: 9, created_at: row.created_at, updated_at: T, completed_at: null, archived_at: null },
    list: row,
    brief: null,
    base: {
      title: row.title, slug: row.slug, project: row.project, card_ref: null, requester: { kind: "admin", id: "1", display: "Console Operator" },
      order: "Work through the audit findings, ask me where the answer is a matter of taste.", order_redacted: false, order_sha256: "abc", order_source: null,
      repo: { origin: "git@example.test:fleet/console.git", target_branch: "main" }, host_ids: [1], rules: { push: "never", deploy: "never", prohibitions: ["no backups"], approvals: ["Chris approves visual direction"] }, created_by: null, created_at: row.created_at,
    },
    start: { sha: "353c6b880aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", version: "1.0.0", known_problems: ["supervisor flake in the full suite"], observed_at: "2026-12-14T08:00:00.000Z" },
    target: { statement: "Every audit finding is fixed or decided.", criteria: [{ id: "C1", text: "All findings closed", assessment: { met: true, evidence: "tracker is empty" } }, { id: "C2", text: "Gate is green" }] },
    coordinator: coordinator(true, false),
    steps: [
      step("P1", 1, "accepted", { acceptance: { verdict: "accepted", independence: "human", reviewer: { kind: "admin", id: "1" }, evidence: "Looks right.", at: T }, result: { summary: "Fixed the key rotation.", shas: ["0123456789abcdef0123456789abcdef01234567"] }, checks_summary: { total: 4, pass: 4 } }),
      step("P2", 2, "review", { result: { summary: "Docs updated.", shas: ["fedcba9876543210fedcba9876543210fedcba98"] }, branch: "overhaul/docs", checks_summary: { total: 5, pass: 3, fail: 2 }, assignee: { address_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", session_id: "s1", binding_generation: 1, claim_generation: 1 } }),
      step("P3", 3, "in_progress", { branch: "overhaul/p3", depends_on: ["P1"] }),
      step("P4", 4, "pending", { depends_on: ["P3"], waiting_on: { steps: ["P3"], decisions: ["A1"] } }),
    ],
    decisions: [
      { id: "d1", decision_key: "A1", batch_key: "audit", board_batch_key: BOARD_BATCH, batch_group: "A. Security", title: "Rotate the staging keys now?", question: "Rotate the staging signing keys now, or wait for Monday?", options: [{ id: "now", label: "Rotate now" }, { id: "monday", label: "Wait for Monday" }], recommendation: { choice_id: "now", reason: "Nothing depends on the old key." }, blocks: ["P4"], state: "asked", question_ref: { question_id: QUESTION_ID, revision: 1 }, outcome: null, supersedes: null, revision: 2, updated_at: T },
      { id: "d2", decision_key: "A2", batch_key: "audit", board_batch_key: BOARD_BATCH, batch_group: "A. Security", title: "Keep the old log format?", question: "Keep the old log format for one more release?", options: [{ id: "keep", label: "Keep" }, { id: "drop", label: "Drop" }], recommendation: null, blocks: [], state: "decided", question_ref: null, outcome: { choice_id: "keep", text: "Kept, it is cheap.", by: { kind: "agent", id: "x" }, at: T, source: "agent", reason: "Standing instruction." }, supersedes: null, revision: 2, updated_at: T },
    ],
    complaints: [
      { id: "c1", complaint_key: "AC-01", step_key: "P1", text: "The rotation note is missing a date.", raised_by: { kind: "admin", id: "1" }, state: "open", resolution: null, follow_up_step_key: null, revision: 1, updated_at: T },
      { id: "c2", complaint_key: "AC-02", step_key: "P1", text: "Second open point.", raised_by: { kind: "admin", id: "1" }, state: "open", resolution: null, follow_up_step_key: null, revision: 1, updated_at: T },
    ],
    ledger: [
      { id: "l1", kind: "worktree", locator: "/tmp/agents/x/wt/p3", host_id: 1, purpose: "step P3", step_key: "P3", server_ref: null, origin: "auto", state: "active", keep: null, verification: null, created_by: {}, revision: 1, created_at: T, updated_at: T },
      { id: "l2", kind: "db", locator: "ovh_audit", host_id: 1, purpose: "test database", step_key: "P2", server_ref: null, origin: "explicit", state: "verified", keep: null, verification: { method: "agent", evidence: "no such db", by: {}, at: T }, created_by: {}, revision: 2, created_at: T, updated_at: T },
    ],
    handoffs: [],
    journal_tail: [{ seq: 9, at: T, text: "P3 started" }],
    blockers: null,
    complete_ready: false,
    force_close: null,
    report: null,
    ...changes,
  };
}

export function planFixture(path: string): Record<string, unknown> | undefined {
  if (path === "/admin/plans/state") return { enabled: true, protocol_hosts: { ready: 1, outdated: 0 }, open_plans: 2, working_plans: 1 };
  if (path === "/admin/plans") return listPage(planRows()) as unknown as Record<string, unknown>;
  const match = /^\/admin\/plans\/([^/]+)(?:\/(journal|checks))?$/.exec(path);
  if (!match) return undefined;
  if (match[2] === "journal") return { items: [{ seq: 9, at: T, kind: "status", step_key: "P3", text: "P3 started", actor: { kind: "agent" } }, { seq: 8, at: "2026-12-15T08:00:00.000Z", kind: "system", step_key: null, text: "plan activated", actor: { kind: "system" } }, { seq: 7, at: "2026-12-15T07:30:00.000Z", kind: "note", step_key: "P2", text: "Rebuilt the index twice.", actor: { kind: "agent" } }], next_cursor: null };
  if (match[2] === "checks") return { items: [{ id: "k1", step_key: "P2", name: "gate.sh main", command: null, outcome: "fail", counts: { passed: 3, failed: 2, total: 5 }, commit_sha: "fedcba9876543210", log_ref: { kind: "transfer", ref: "t1", expires_at: "2026-12-01T00:00:00.000Z" }, ran_by: null, ran_at: T }], next_cursor: null };
  return planDetail();
}
