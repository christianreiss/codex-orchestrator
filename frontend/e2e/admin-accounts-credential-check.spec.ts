import { expect, test, type Page } from "@playwright/test";

// The engine's credential check on Accounts (decision D-9): when it ran beside the list's heading, a
// failure where nobody else says it, "Check <Engine> now" for auth.manage, and Claude's sign-in expiry
// on the account it concerns, with the console sign-in as its remedy (mocked admin routes). The
// Overview shows only the check service.
const now = Date.now();
const iso = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const checked = iso(-0.2);
function account(id: number, engine: string, label: string, patch: Record<string, unknown> = {}) {
  return {
    id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: checked, login_checked_at: checked,
    login_health: "ok", proven: true, proof_gap: null, generation: 1, refresh_state: "idle", refresh_expires_at: iso(24 * 30),
    usage: { supported: true, fetched_at: checked, checked_at: checked, stale: false, current_window: null, short_used_percent: 20, short_resets_at: iso(3), weekly_used_percent: 30, weekly_resets_at: iso(72) },
    sessions: [], ...patch,
  };
}
const expiresAt = iso(40);
const accounts = [
  account(1, "claude", "Claude Alpha"),
  account(2, "claude", "Claude Beta", { refresh_expires_at: expiresAt }),
  account(3, "codex", "ChatGPT Main"),
];
const runner = {
  configured: true, url: "http://runner.example.org", ready: true, detail: "",
  engines: {
    claude: { state: "fail", last_check: iso(-1), last_fail: iso(-1), last_ok: iso(-30), last_error: "Claude Beta failed its check: invalid_grant", login_expiry: { state: "expiring", expires_at: expiresAt, days_remaining: 2 } },
    codex: { state: "ok", last_check: checked, last_ok: checked, last_error: null, login_expiry: { state: "not_applicable", expires_at: null, days_remaining: null } },
  },
};

async function fixtures(page: Page, capabilities: string[], listed: ReturnType<typeof account>[] = accounts) {
  const runs: string[] = [];
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const path = new URL(request.url()).pathname;
    let body: unknown = {};
    if (path === "/admin/auth/status") body = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "admin" }, roles: ["admin"], capabilities };
    else if (path === "/admin/setup/status") body = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: checked } };
    else if (path === "/admin/ws/info") body = { enabled: false };
    else if (path === "/admin/accounts") body = { accounts: listed };
    else if (path.startsWith("/admin/accounts/policy/")) body = { mode: "auto", strategy: "balanced", spread: "normal", spread_points: 20, soft_ceiling: 90, hard_ceiling: 96, min_dwell_minutes: 15, pause: "off", pause_after_seconds: 120, pause_hold_seconds: 90 };
    else if (path === "/admin/accounts/scopes") body = [];
    else if (path === "/admin/quota-stops") body = { stops: [], open_count: 0, recovering_count: 0, server_time: checked };
    else if (path === "/admin/runner") body = { runner };
    else if (path.startsWith("/admin/runner/run")) { runs.push(path); body = { status: "ok", engine: "claude", verdict: "verified" }; }
    await route.fulfill({ status: 200, json: { status: "ok", data: body } });
  });
  return runs;
}

const rowOf = (page: Page, name: string) => page.getByTestId("account-row").filter({ hasText: name });

test("each engine names its credential check, and the account whose sign-in ends says so with the console sign-in", async ({ page }) => {
  const runs = await fixtures(page, ["admin.read", "auth.manage", "auth.login", "auth.metadata.read"]);
  await page.goto("/admin/accounts?engine=claude");
  const check = page.getByTestId("summary-credential-check");
  // Beta's row passed its own last check and cannot say it, so the failure stands above the list.
  const failure = page.getByTestId("credential-check-error");
  await expect(failure).toHaveText(/^\s*Check failed (1 h|\d+ min) ago · Claude Beta failed its check: invalid_grant$/);
  await expect(failure.getByText(/^Check failed/)).toHaveClass(/text-destructive/);
  // The expiry needs the operator: in the row it concerns, warning tone, the exact time behind it, the
  // console sign-in as the remedy (never `/login`). It is said there only.
  const beta = rowOf(page, "Claude Beta");
  const expiry = beta.locator("[data-part=sign-in]");
  await expect(expiry).toHaveText("Sign-in ends in 2 days");
  await expect(expiry).toHaveAttribute("data-tone", "warning");
  await expect(expiry.locator("[title]")).toHaveAttribute("title", /\d{1,2}:\d{2}/);
  await expect(beta).not.toContainText("/login");
  await expect(page.getByTestId("account-row").locator("[data-part=sign-in]")).toHaveCount(1);
  await expect(page.getByTestId("summary-sign-in-expiry")).toHaveCount(0);
  await beta.getByRole("button", { name: "Sign in for Claude Beta" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in as Claude Beta" })).toBeVisible();
  await page.keyboard.press("Escape");
  // One engine is checked from its own tab.
  await check.getByRole("button", { name: "Check Claude now" }).click();
  await expect.poll(() => runs).toEqual(["/admin/runner/run-claude"]);
  // Codex: a passing check is plain words, and there is no sign-in expiry for it.
  await page.getByRole("tab", { name: /ChatGPT|Codex/ }).click();
  await expect(check).toHaveText(/^\s*Checked \d+ min ago\s*$/);
  await expect(check).toHaveAttribute("data-state", "OK");
  await expect(failure).toHaveCount(0);
  await expect(page.locator("[data-part=sign-in]")).toHaveCount(0);
});

test("a failed check is said once: by the row of the account it blames, with the button that repairs it", async ({ page }) => {
  await fixtures(page, ["admin.read", "auth.manage", "auth.login", "auth.metadata.read"], [
    account(1, "claude", "Claude Alpha"),
    account(2, "claude", "Claude Beta", { login_health: "rejected", refresh_state: "login_required", refresh_error: "refresh_rejected", proven: false, proof_gap: "login_required" }),
  ]);
  await page.goto("/admin/accounts?engine=claude");
  const beta = rowOf(page, "Claude Beta");
  await expect(beta.locator("[data-part=sign-in]")).toHaveText("Sign-in needed");
  await expect(beta.locator("[data-part=sign-in]")).toHaveAttribute("data-tone", "danger");
  await expect(beta.getByRole("button", { name: "Sign in for Claude Beta" })).toBeVisible();
  await expect(page.getByTestId("credential-check-error")).toHaveCount(0);
  // When it was checked stays readable, as after a passing check.
  await expect(page.getByTestId("summary-credential-check")).toHaveText(/^\s*Checked (1 h|\d+ min) ago\s*$/);
});

test("a sign-in that ends on an account nobody can name is said above the list", async ({ page }) => {
  await fixtures(page, ["admin.read", "auth.manage", "auth.login", "auth.metadata.read"], [account(1, "claude", "Claude Alpha"), account(4, "claude", "Claude Delta")]);
  await page.goto("/admin/accounts?engine=claude");
  await expect(page.getByTestId("summary-sign-in-expiry")).toContainText("A Claude sign-in ends in 2 days");
  await expect(page.locator("[data-part=sign-in]")).toHaveCount(0);
});

test("without auth.manage the check is read only and says why", async ({ page }) => {
  const runs = await fixtures(page, ["admin.read", "auth.metadata.read"]);
  await page.goto("/admin/accounts?engine=claude");
  const button = page.getByTestId("summary-credential-check").getByRole("button", { name: "Check Claude now" });
  await expect(button).toBeDisabled();
  await expect(page.getByTestId("summary-credential-check").getByTitle("Read only. Changing this needs auth.manage.")).toBeVisible();
  // No sign-in is offered to a role that cannot start one; the account's sheet says what renewing needs.
  const beta = rowOf(page, "Claude Beta");
  await expect(beta.locator("[data-part=sign-in]")).toHaveText("Sign-in ends in 2 days");
  await expect(beta.getByRole("button", { name: /^Sign in/ })).toHaveCount(0);
  await beta.getByRole("button", { name: "Claude Beta", exact: true }).click();
  const problem = page.getByTestId("account-problem");
  await expect(problem).toContainText("Sign-in ends in 2 days");
  await expect(problem).toContainText("auth.manage");
  await expect(problem.getByRole("button", { name: /^Sign in/ })).toHaveCount(0);
  expect(runs).toEqual([]);
});

test("without admin.read the runner is not read and the item is left out", async ({ page }) => {
  const reads: string[] = [];
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/admin/runner") reads.push(request.url()); });
  await fixtures(page, ["auth.metadata.read"]);
  await page.goto("/admin/accounts?engine=claude");
  await expect(rowOf(page, "Claude Beta")).toBeVisible();
  await expect(page.getByTestId("account-summary")).toBeVisible();
  await expect(page.getByTestId("summary-credential-check")).toHaveCount(0);
  expect(reads).toEqual([]);
});
