import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { ADVISOR_SESSIONS, ADVISOR_SESSION_DETAIL, installFixtures } from "./admin-fixtures";
import { boardData, boardFixture } from "./board-fixture";
import { PLAN_ID, planFixture } from "./plan-fixtures";
import { RUN_ID, workflowFixture } from "./workflow-fixtures";

/**
 * `admin-design.spec.ts` checks every page as it opens. What only appears later (a sheet, a dialog,
 * a menu, a field with its error, a failed, denied, empty or waiting list) is checked here, light and
 * dark, on a desktop and on a phone.
 */
type State = { name: string; path: string; answer?: (path: string, body: unknown) => unknown; before?: (page: Page) => Promise<void>; show: (page: Page) => Promise<void> };

const dialog = (page: Page, name: string | RegExp) => page.getByRole("dialog", { name });
const fail = (status: number, body: Record<string, unknown>, glob: string) => async (page: Page) => {
  await page.route(glob, (route) => route.request().method() === "GET" && route.request().headers().accept?.includes("application/json") ? route.fulfill({ status, json: { status: "error", ...body } }) : route.fallback());
};

const refuse = (glob: string, method = "POST") => (page: Page) => page.route(glob, (route) => route.request().method() === method ? route.fulfill({ status: 409, json: { message: "Somebody changed it meanwhile" } }) : route.fallback());

const NOW = "2026-10-20T10:00:00.000Z";
const BEATE = { id: "33333333-3333-4333-8333-333333333333", address: "agent:33333333-3333-4333-8333-333333333333", name: "Beate", alias: null, engine: "claude" };
const WAKE_UP = { id: "22222222-2222-4222-8222-222222222222", version: 4, name: "Morning review", target: "agent:11111111-1111-4111-8111-111111111111", kind: "cron", at: null, cron: "0 9 * * 1-5", interval_minutes: null, timezone: "Europe/Berlin", enabled: true, persistent: false, progress_timeout_seconds: null, max_recovery_attempts: null, pause_reason: null, next_due_at: "2099-10-08T07:00:00Z", last_run: null, created_by: "admin:1", updated_by: "admin:1", updated_at: NOW };
const WORKTREE = { worktree_id: "work1", worktree_path: "/work/repo/feature", username: "Beate", engine: "claude", branch: "feature", target_branch: "main", head_sha: "123abc", task: "Improve settings", declared_paths: ["frontend/page.svelte"], agent_address_bound: true, heartbeat_at: NOW, expires_at: null, status: "active", ownership_mode: "connection" };
const CLONE = { clone_id: "clone1", host_id: 1, fqdn: "host.example", repo_root: "/work/repo", remote_url: "ssh://git.example/repo.git", remote_key: "remote", last_seen_at: NOW, worktrees: [WORKTREE], recent: [], stale: [],
  leases: [{ request_id: "merge1", worktree_id: "work1", target_branch: "main", verdict: "wait", decided_by: "policy", reason: "Another agent merges into main", overlap: ["frontend/page.svelte"], lease_expires_at: NOW, requested_at: NOW }] };
const FILE = { id: "f1", name: "build.tar", description: null, mime_type: "application/x-tar", size_bytes: 1048576, expected_size_bytes: null, content_sha256: null, status: "live", source_host_id: 1, uploaded_by: "Beate", uploaded_from: "host.example", requested_ttl_seconds: 86400, ttl_clamped: false, download_count: 0, expires_at: "2099-10-10T09:00:00Z", sealed_at: NOW, created_at: NOW, updated_at: NOW };
const REPORT = { id: "00000000-0000-4000-8000-000000000061", title: "Wrapper manifest parsing fails", type: "bug", priority: "high", component: "wrapper", status: "open", version: 1, report: { description: "The parser throws." }, source: { host_id: 1, engine: "codex" }, claim_owner: null, claim_expires_at: null, result: null, deployment: "unknown", deployment_ref: null, duplicate_of: null, created_at: NOW, updated_at: NOW };
const TASK = { id: "44444444-4444-4444-8444-444444444444", conversation_id: "55555555-5555-4555-8555-555555555555", sequence: 1, kind: "request", work_kind: "request", status: "dead", execution_version: 1, task_result_status: null, last_error_code: "native_transcript_missing", content_bytes: 5, attempts: 1, created_at: NOW, sender: BEATE, target: { ...BEATE, id: "66666666-6666-4666-8666-666666666666", address: "agent:66666666-6666-4666-8666-666666666666", name: "Konstantin" }, needs_fresh_start: true, redrivable: true };

const ACCOUNT = { id: 1, engine: "claude", label: "ops@example.test", state: "enabled", verification_state: "failed", verification_reason: "invalid_grant", verification_checked_at: NOW, login_checked_at: NOW, login_health: "failed", proven: true, proof_gap: null, generation: 1, refresh_state: "login_required", refresh_expires_at: null, sessions: [],
  usage: { supported: true, fetched_at: NOW, checked_at: NOW, stale: false, current_window: null, short_used_percent: 86, short_resets_at: NOW, weekly_used_percent: 40, weekly_resets_at: NOW } };
const CLIENT = { id: "a1", name: "pager-bot", description: "Pages the person on call", trust: "trusted", enabled: true, key_prefix: "cxe_9f2", project_repository_key: null, address: null, last_poll_at: null, created_at: NOW, updated_at: NOW };
const PERSON = { id: 7, name: "Kim Vale", username: "kim", email: "kim@example.test", access_level: "viewer", active: true, created_at: NOW, last_login_at: null };
const KEY = { id: 42, label: "ci", name: "ci", is_active: true, key_prefix: "sk-cdx-0123456789", use_count: 3, created_at: NOW, last_used_at: NOW, engine: null, source: null, fallback: null, provider_key_id: null };
const SETUP = { setup_complete: true, critical_complete: true, owner_created: true, configured_engines: ["codex", "claude"], default_engines: ["codex", "claude"], canonical_auth: { codex: false, claude: false, grok: false, kimi: false }, credentials: { codex: "none", claude: "none", grok: "none", kimi: "none" }, hosts: { total: 0, synced: 0 }, public_base_url: "https://console.example.test", warnings: [], next_actions: [],
  checks: [{ id: "database", label: "Database", ok: true, critical: true, detail: "Schema is current" }, { id: "runner", label: "Authentication runner", ok: false, critical: true, detail: "Runner unreachable" }], wizard: { completed_at: null, dismissed_at: null, last_step: "infrastructure", engines: ["codex", "claude"] } };
const signedOut = (path: string) => path === "/admin/auth/status" ? { authenticated: false, enforced: true, user: null, roles: [], capabilities: [], password_reset: "email" } : path === "/admin/auth/login/method" ? { methods: ["password"], password_reset: "email" } : undefined;

const STATES: State[] = [
  { name: "Add host", path: "/admin/hosts?dialog=new-host", show: (page) => expect(dialog(page, "Add host").getByRole("button", { name: "Add host", exact: true })).toBeVisible() },
  {
    name: "a form sent with nothing in it", path: "/admin/projects/fleet-console/documents",
    show: async (page) => {
      await page.getByRole("button", { name: "New document" }).click();
      await page.getByRole("menuitem", { name: "New note" }).click();
      await dialog(page, "New note").getByRole("button", { name: "Save note" }).click();
      await expect(page.getByText("Give the note a title.")).toBeVisible();
    },
  },
  {
    name: "a card with a question", path: "/admin/projects/fleet-console/board?card=3",
    answer: (path, body) => /\/admin\/board\/op\//.test(path) ? boardFixture(path, body, boardData(), { inbox: "full" }) : undefined,
    show: (page) => expect(dialog(page, /Rotate the staging signing keys/).getByRole("heading", { name: /Rotate the staging signing keys/ })).toBeVisible(),
  },
  {
    name: "an access request", path: "/admin/hosts",
    answer: (path) => path === "/admin/insecure-approvals/pending" ? { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.test", request_ip: "203.0.113.9", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 240_000).toISOString() }] } : undefined,
    show: (page) => expect(dialog(page, "A host is asking for access").getByRole("button", { name: "Allow for 8 hours" })).toBeEnabled(),
  },
  { name: "the filter menu", path: "/admin/hosts", show: async (page) => { await page.getByRole("button", { name: /^Filter/ }).first().click(); await expect(page.getByRole("dialog").or(page.getByRole("menu")).first()).toBeVisible(); } },
  { name: "the palette", path: "/admin/dashboard", show: async (page) => { await expect(page.getByRole("heading", { level: 1 })).toBeVisible(); await page.keyboard.press("Control+k"); await expect(page.getByPlaceholder("Search fleet or run a command…")).toBeFocused(); } },
  { name: "a value that cannot be stored", path: "/admin/limits", show: async (page) => {
    await page.getByRole("button", { name: /^Limit/ }).first().click();
    await page.locator("#quota-limit-percent").fill("7");
    await expect(page.locator("#quota-limit-percent")).toHaveAttribute("aria-invalid", "true");
  } },
  { name: "nothing found", path: "/admin/hosts?q=absent", show: (page) => expect(page.getByText("Nothing matches “absent”")).toBeVisible() },
  { name: "a failed list", path: "/admin/hosts", before: fail(500, { message: "Database unavailable" }, "**/admin/hosts"), show: (page) => expect(page.getByRole("button", { name: /Retry/ }).first()).toBeVisible() },
  { name: "a page without access", path: "/admin/secrets", before: fail(403, { message: "Forbidden", required_capability: "secrets.read" }, "**/admin/secrets"), show: (page) => expect(page.getByRole("heading", { name: "No access", exact: true }).first()).toBeVisible() },
  {
    name: "a list that is still loading", path: "/admin/hosts",
    before: (page) => page.route("**/admin/hosts", (route) => route.request().headers().accept?.includes("application/json") ? new Promise<void>(() => {}) : route.fallback()),
    show: (page) => expect(page.getByRole("main").getByRole("status", { name: /^Loading/ }).first()).toBeVisible(),
  },
  {
    name: "a wake-up without an agent", path: "/admin/schedules",
    show: async (page) => {
      await page.getByRole("button", { name: "New wake-up" }).first().click();
      await dialog(page, "New wake-up").getByRole("button", { name: "Create wake-up" }).click();
      await expect(page.getByText("Choose an agent.")).toBeVisible();
    },
  },
  {
    name: "a wake-up that would not pause", path: "/admin/schedules", before: refuse(`**/admin/schedules/${WAKE_UP.id}`, "PATCH"),
    answer: (path) => path === "/admin/schedules" ? { schedules: [WAKE_UP], needs_operator: 0, next_cursor: null } : path.startsWith("/admin/schedules/") ? { schedule: { ...WAKE_UP, prompt: "Review the open changes" }, runs: [] } : undefined,
    show: async (page) => {
      await page.getByRole("button", { name: "Morning review", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Pause", exact: true }).click();
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText("Not saved");
    },
  },
  {
    name: "a merge that is allowed anyway", path: "/admin/git-director", before: refuse("**/admin/git-director/requests/*/decide"),
    answer: (path) => path === "/admin/git-director" ? { clones: [CLONE] } : undefined,
    show: async (page) => {
      await page.getByRole("button", { name: "feature → main" }).click();
      await page.getByRole("button", { name: "Allow anyway", exact: true }).click();
      await dialog(page, "Allow this merge anyway?").getByRole("button", { name: "Allow merge", exact: true }).click();
      await expect(dialog(page, "Allow this merge anyway?").getByRole("alert")).toContainText("Not saved");
    },
  },
  {
    name: "a file that did not download", path: "/admin/transfers", before: (page) => page.route("**/admin/transfers/f1/content", (route) => route.fulfill({ status: 500, json: { message: "The file is not readable" } })),
    answer: (path) => path === "/admin/transfers" ? { transfers: [FILE] } : path.endsWith("/events") ? { events: [] } : undefined,
    show: async (page) => {
      await page.getByRole("button", { name: "build.tar", exact: true }).click();
      await dialog(page, "build.tar").getByRole("button", { name: "Download", exact: true }).click();
      await expect(dialog(page, "build.tar").getByRole("alert")).toContainText("Could not download");
    },
  },
  {
    name: "an advisor that did not start", path: "/admin/advisor",
    answer: (path) => path.startsWith("/admin/advisor/sessions/") ? { ...ADVISOR_SESSION_DETAIL, ...ADVISOR_SESSIONS[2], verdict: null, diagnostic: { code: "offer_expired", action: "Check the advisor container." }, turn_log: [{ ...ADVISOR_SESSION_DETAIL.turn_log[1], turn: 1, status: "abandoned", diagnostic: { code: "offer_expired" } }] } : undefined,
    show: async (page) => {
      await page.getByRole("button", { name: "Kai", exact: true }).click();
      await dialog(page, "Kai").getByRole("button", { name: "Technical details" }).click();
      await expect(dialog(page, "Kai").getByText("code: offer_expired")).toBeVisible();
    },
  },
  {
    name: "a report closed without words", path: "/admin/reports",
    answer: (path) => path === "/admin/feedback" ? { feedback: [REPORT], next_offset: null } : path === `/admin/feedback/${REPORT.id}` ? { feedback: REPORT, events: [] } : path === "/admin/feedback/summary" ? { open: 1, in_progress: 0, blocked: 0 } : undefined,
    show: async (page) => {
      await page.getByRole("button", { name: /Wrapper manifest parsing fails/ }).click();
      await dialog(page, REPORT.title).getByRole("button", { name: "Resolve", exact: true }).click();
      await dialog(page, REPORT.title).getByRole("button", { name: "Mark as resolved", exact: true }).click();
      await expect(page.getByText("Say what fixes it.")).toBeVisible();
    },
  },
  {
    name: "a plan with a decision", path: `/admin/plans/${PLAN_ID}`,
    answer: (path, body) => path.startsWith("/admin/board/op/") ? boardFixture(path, body, boardData(), { inbox: "full" }) : planFixture(path),
    show: (page) => expect(page.getByRole("region", { name: "Needs you" }).getByRole("button", { name: "Rotate now", exact: true })).toBeVisible(),
  },
  { name: "the menu of a run", path: `/admin/workflows/runs/${RUN_ID}`, answer: (path) => workflowFixture(path), show: async (page) => { await page.getByRole("button", { name: "More run actions" }).click(); await expect(page.getByRole("menuitem").first()).toBeVisible(); } },
  {
    name: "a fresh start and its reason", path: "/admin/agent-messaging?view=deliveries",
    answer: (path) => path.startsWith("/admin/agent-messaging/messages") ? { messages: [TASK] } : undefined,
    show: async (page) => { await page.getByRole("button", { name: "Approve fresh start" }).first().click(); await expect(dialog(page, "Approve one fresh start?").getByLabel("Why is a fresh start authorized?")).toBeVisible(); },
  },
  {
    name: "a report without a title", path: "/admin/reports",
    show: async (page) => {
      await page.getByRole("button", { name: "New report", exact: true }).click();
      await dialog(page, "New report").getByRole("button", { name: "Add report", exact: true }).click();
      await expect(dialog(page, "New report").getByLabel("Title")).toBeFocused();
      await expect(dialog(page, "New report").getByText("Say what goes wrong.")).toBeVisible();
    },
  },
  {
    name: "an account whose sign-in failed", path: "/admin/accounts?engine=claude", answer: (path) => path === "/admin/accounts" ? { accounts: [ACCOUNT, { ...ACCOUNT, id: 2, label: "spare@example.test", verification_state: "verified", login_health: "ok", refresh_state: "idle" }] } : undefined,
    show: async (page) => {
      await page.getByTestId("account-row").getByRole("button", { name: "ops@example.test", exact: true }).click();
      await expect(page.getByTestId("account-detail").getByRole("heading", { name: "ops@example.test" })).toBeVisible();
    },
  },
  { name: "Add account", path: "/admin/accounts?login=new", show: (page) => expect(dialog(page, /^Add .*account$/)).toBeVisible() },
  { name: "accounts that did not load", path: "/admin/accounts", before: fail(500, { message: "Database unavailable" }, "**/admin/accounts"), show: (page) => expect(page.getByRole("button", { name: /Retry/ }).first()).toBeVisible() },
  {
    name: "accounts that are still loading", path: "/admin/accounts",
    before: (page) => page.route("**/admin/accounts", (route) => route.request().headers().accept?.includes("application/json") ? new Promise<void>(() => {}) : route.fallback()),
    show: (page) => expect(page.getByRole("main").getByRole("status", { name: /^Loading/ }).first()).toBeVisible(),
  },
  {
    name: "the settings of a key", path: "/admin/api-keys", answer: (path) => path === "/admin/openai/keys" ? [KEY] as unknown as Record<string, unknown> : undefined,
    show: async (page) => { await page.getByRole("button", { name: "ci", exact: true }).click(); await expect(page.getByRole("dialog").getByRole("button", { name: /^Save/ })).toBeVisible(); },
  },
  {
    name: "a person sent without a name", path: "/admin/people", answer: (path) => path === "/admin/users" ? { users: [PERSON] } : undefined,
    show: async (page) => {
      await page.getByRole("button", { name: "Add person", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Add person", exact: true }).click();
      await expect(page.getByRole("dialog").getByLabel("Name", { exact: true })).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByRole("dialog").getByLabel("Name", { exact: true })).toBeFocused();
    },
  },
  { name: "people without access", path: "/admin/people", before: fail(403, { message: "Forbidden", required_capability: "users.read" }, "**/admin/users"), show: (page) => expect(page.getByRole("heading", { name: "No access", exact: true }).first()).toBeVisible() },
  {
    name: "an external client", path: "/admin/external-clients", answer: (path) => path === "/admin/external-clients" ? { clients: [CLIENT] } : undefined,
    show: async (page) => { await page.getByRole("button", { name: "pager-bot", exact: true }).click(); await expect(page.getByRole("dialog").getByLabel("Name", { exact: true })).toHaveValue("pager-bot"); },
  },
  { name: "the password form", path: "/admin/account", show: async (page) => { await page.getByRole("button", { name: "Password", exact: true }).click(); await expect(page.getByLabel("Current password", { exact: true })).toBeVisible(); } },
  {
    name: "a choice that was not saved", path: "/admin/account", before: refuse("**/admin/theme"),
    show: async (page) => { await page.getByRole("radio", { name: "System", exact: true }).click({ force: true }); await page.getByRole("radio", { name: "Dark", exact: true }).click({ force: true }); await expect(page.locator("#appearance").getByRole("alert")).toBeVisible(); },
  },
  {
    name: "a wrong password", path: "/admin/login", answer: signedOut, before: (page) => page.route("**/admin/auth/login", (route) => route.request().method() === "POST" ? route.fulfill({ status: 401, json: { status: "error", message: "Wrong username or password" } }) : route.fallback()),
    show: async (page) => {
      await page.getByLabel("Username").fill("operator");
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByLabel("Password").fill("not-this-one");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("alert").filter({ hasText: /./ }).first()).toBeVisible();
    },
  },
  ...["infrastructure", "auth", "defaults", "modules", "collaboration"].map((step): State => ({
    name: `setup, ${step}`, path: `/admin/setup?step=${step}`, answer: (path) => path === "/admin/setup/status" ? { ...SETUP, wizard: { ...SETUP.wizard, last_step: step } } : undefined,
    show: async (page) => { await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible(); await expect(page.getByRole("status", { name: /^Loading/ })).toHaveCount(0); },
  })),
];

for (const colorScheme of ["light", "dark"] as const) for (const width of [1440, 390]) {
  test.describe(`${colorScheme} ${width}`, () => {
    test.use({ viewport: { width, height: 900 }, colorScheme });
    for (const state of STATES) test(`accessible: ${state.name}`, async ({ page }) => {
      await page.addInitScript((theme) => localStorage.setItem("codex.theme", theme), colorScheme);
      await installFixtures(page, (path, body) => state.answer?.(path, body) as Record<string, unknown> | undefined);
      await state.before?.(page);
      await page.goto(state.path);
      await state.show(page);
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);
    });
  });
}
