import { expect, test, type Page } from "@playwright/test";

// Login proof on Accounts: per-account actions, live Verify outcomes, the proof in the status, and
// what the scopes table says about moves the server refused or could not make (mocked admin routes).
const checked = new Date(Date.now() - 5 * 60_000).toISOString();
const reset = new Date(Date.now() + 3 * 86_400_000).toISOString();
function account(id: number, label: string, patch: Record<string, unknown> = {}) {
  return {
    id, engine: "claude", label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: checked, login_checked_at: checked,
    login_health: "ok", proven: true, proof_gap: null, generation: 1, refresh_state: "idle",
    usage: { supported: true, fetched_at: checked, checked_at: checked, stale: false, current_window: null, short_used_percent: 20, short_resets_at: reset, weekly_used_percent: 30, weekly_resets_at: reset },
    sessions: [], ...patch,
  };
}
const policy = { mode: "auto", strategy: "balanced", spread: "normal", spread_points: 20, soft_ceiling: 90, hard_ceiling: 96, min_dwell_minutes: 15, pause: "off", pause_after_seconds: 120, pause_hold_seconds: 90 };

async function fixtures(page: Page, opts: { verify?: (id: number) => Promise<{ status?: number; body: Record<string, unknown> }>; scopes?: unknown[]; switchAnswer?: { status: number; body: Record<string, unknown> }; accounts?: ReturnType<typeof account>[] } = {}) {
  const accounts = opts.accounts ?? [
    account(1, "Claude Alpha"),
    account(2, "Claude Beta"),
    // The server calls it OK but not proven: it is no switch target, so not green either.
    account(3, "Claude Gamma", { proven: false, proof_gap: "check_stale" }),
  ];
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    let status = 200;
    let body: unknown = {};
    if (path === "/admin/auth/status") body = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: ["auth.manage", "auth.metadata.read"] };
    else if (path === "/admin/setup/status") body = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: checked } };
    else if (path === "/admin/ws/info") body = { enabled: false };
    else if (path === "/admin/accounts" && method === "GET") body = { accounts };
    else if (path === "/admin/accounts/policy/claude") body = policy;
    else if (path === "/admin/accounts/scopes") body = opts.scopes ?? [];
    else if (path === "/admin/quota-stops") body = { stops: [], open_count: 0, recovering_count: 0, server_time: checked };
    else if (method !== "GET") {
      const payload = request.postData() ? request.postDataJSON() : {};
      writes.push({ method, path, body: payload });
      const id = Number(path.split("/")[3]);
      const target = accounts.find((a) => a.id === id);
      if (path.endsWith("/verify") && opts.verify) {
        const answer = await opts.verify(id);
        if (answer.status && answer.status !== 200) { await route.fulfill({ status: answer.status, json: { status: "error", ...answer.body } }); return; }
        body = answer.body;
      } else if (path === "/admin/accounts/scopes/switch" && opts.switchAnswer) {
        await route.fulfill({ status: opts.switchAnswer.status, json: { status: "error", ...opts.switchAnswer.body } });
        return;
      } else if (method === "PATCH" && target) Object.assign(target, payload);
      body = Object.keys(body as object).length ? body : { status: "ok" };
    }
    await route.fulfill({ status, json: { status: "ok", data: body } });
  });
  return writes;
}

const rowOf = (page: Page, name: string | RegExp) => page.getByRole("row", { name }).and(page.locator(":not([data-testid=account-group])"));
async function openActions(page: Page, label: string) {
  await rowOf(page, new RegExp(`^${label}`)).getByRole("button", { name: `Actions for ${label}` }).click();
}

test("a slow live check of one account leaves the other accounts' actions usable", async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const writes = await fixtures(page, {
    verify: async () => { await held; return { body: { account_id: 1, verification_state: "verified", reason: null, probe: true, live_check: { ok: true, code: "proven", reason: null } } }; },
  });
  await page.goto("/admin/accounts?open=claude");
  await openActions(page, "Claude Alpha");
  await page.getByRole("menuitem", { name: "Verify", exact: true }).click();
  await expect.poll(() => writes.some((w) => w.path === "/admin/accounts/1/verify")).toBe(true);
  // The account being checked waits, and says why.
  await openActions(page, "Claude Alpha");
  await expect(page.getByRole("menuitem", { name: "Verifying…" })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Pause…" })).toHaveAttribute("title", "Checking the sign-in of this account is still running");
  await page.keyboard.press("Escape");
  // Another account is not blocked by it: Pause reaches the server.
  await openActions(page, "Claude Beta");
  await expect(page.getByRole("menuitem", { name: "Pause…" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "Pause…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Pause account", exact: true }).click();
  await expect.poll(() => writes.find((w) => w.method === "PATCH")).toMatchObject({ path: "/admin/accounts/2", body: { state: "paused" } });
  await expect(rowOf(page, /^Claude Beta/)).toContainText("Paused");
  release();
  await expect(page.getByText("Claude Alpha: sign-in works")).toBeVisible();
});

for (const [code, words] of [
  ["rejected", "Claude Alpha: the provider rejected this login (invalid_grant). Sign in again as Claude Alpha."],
  ["unverifiable", "Claude Alpha: not checked. Its access token expired and a host may still be using the refresh token, so the check was skipped to avoid spending it."],
  ["unavailable", "Claude Alpha: the check could not run (runner unreachable or timed out) (invalid_grant). Nothing changed."],
  ["account_unusable", "Claude Alpha: the account is gone or being removed; nothing was checked."],
] as const) {
  test(`Verify reports the live check's real outcome: ${code}`, async ({ page }) => {
    await fixtures(page, { verify: async () => ({ body: { account_id: 1, verification_state: "verified", reason: null, probe: code !== "unverifiable", live_check: { ok: false, code, reason: "invalid_grant" } } }) });
    await page.goto("/admin/accounts?open=claude");
    await openActions(page, "Claude Alpha");
    await page.getByRole("menuitem", { name: "Verify", exact: true }).click();
    await expect(page.getByText(words)).toBeVisible();
  });
}

test("only a proven login is green, and the detail row names the proof or its gap", async ({ page }) => {
  await fixtures(page);
  await page.goto("/admin/accounts?open=claude");
  // Two-part status: the login badge reads "OK" (named "Sign-in OK" for assistive tech); an idle account has no usage part.
  await expect(rowOf(page, /^Claude Alpha/).getByTestId("account-status").getByRole("button", { name: "Sign-in OK: Claude Alpha" })).toHaveText(/^(Sign-in\s*)?OK$/);
  const gamma = rowOf(page, /^Claude Gamma/);
  await expect(gamma.getByTestId("account-status")).toContainText("Sign-in not recently checked");
  await expect(gamma.getByTestId("account-status").getByRole("button", { name: /^Sign-in OK/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Details for Claude Gamma", exact: true }).click();
  // The gap is a short fact, its reason on demand; the sentence of a login that is not OK stays visible.
  await expect(page.getByTestId("account-proof")).toHaveText(/^Switch target\s*Not proven\s*$/);
  await expect(page.getByTestId("account-login-detail")).toContainText("Not proven right now: its last check is older than 30 minutes.");
  await page.getByTestId("account-proof").getByRole("button").focus();
  await expect(page.getByRole("tooltip")).toHaveText("Not proven: its last check is older than 30 minutes. Nothing is moved onto it until a check proves it.");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Details for Claude Alpha", exact: true }).click();
  // A proven login is two facts in its Login line and no sentence: that is the tooltip of the row's OK.
  const proven = page.getByTestId("account-login-detail").filter({ hasText: "Proven" }).filter({ hasNotText: "Not proven" });
  await expect(proven).toHaveText(/^OK\s*Switch target\s*Proven\s*Last checked .+ ago\s*$/);
  await rowOf(page, /^Claude Alpha/).getByRole("button", { name: "Sign-in OK: Claude Alpha" }).focus();
  await expect(page.getByRole("tooltip").filter({ hasText: "Proven to work; running sessions may move here." })).toBeVisible();
  await expect(page.getByTestId("account-proof")).toHaveCount(1);
  // D-10: a stale check heals by itself (the policy re-proves it): the summary keeps the plain count, no warning.
  await expect(page.getByTestId("summary-logins")).toContainText("3 of 3 OK");
  await expect(page.getByTestId("summary-logins").locator(".text-warning")).toHaveCount(0);
});

test("an expired login whose renewal failed is the one not-checked warning, with Verify as its action (D-10, 2026-12-15)", async ({ page }) => {
  const expired = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const due = new Date(Date.parse(expired) + 10 * 60_000).toISOString();
  await fixtures(page, {
    accounts: [
      account(1, "Claude Alpha"),
      account(2, "Private", {
        login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: expired, login_checked_at: expired, verification_checked_at: expired,
        renewal: { state: "failed", due_at: due, failure: { code: "runner_unavailable", at: due, reason: "runner unreachable", attempts: 3 } },
      }),
      account(3, "Claude Gamma", { login_health: "pending", verification_state: "pending", proven: false, proof_gap: "not_verified" }),
    ],
  });
  await page.goto("/admin/accounts?open=claude");
  const summary = page.getByTestId("summary-logins");
  await expect(summary.locator(".text-warning")).toHaveText("1 not usable as a switch target");
  await expect(summary).toContainText("(Private)");
  await expect(rowOf(page, /^Private/).getByTestId("account-status")).toContainText("Sign-in not checked");
  await page.getByRole("button", { name: "Details for Private", exact: true }).click();
  await expect(page.getByTestId("account-login-detail")).toContainText("The server could not renew it: the credential check could not run, 3 times in a row.");
  await expect(page.getByTestId("account-login-detail")).toContainText("Verify in its actions proves it now.");
  // Not verified yet waits for the worker's first check: plain words, no warning.
  await expect(rowOf(page, /^Claude Gamma/).getByTestId("account-status")).toContainText("Not verified yet");
});

test("the only room left on an unproven sign-in warns on its row, with Verify beside it, until it is proven (2026-12-15)", async ({ page }) => {
  // Operator report 2026-12-15, account ICS: 49 % weekly, access token expired, every other account full: agents were told to pause.
  const expired = new Date(Date.now() - 40 * 60_000).toISOString();
  const full = { supported: true, fetched_at: checked, checked_at: checked, stale: false, current_window: null, short_used_percent: 100, short_resets_at: reset, weekly_used_percent: 100, weekly_resets_at: reset };
  const writes = await fixtures(page, {
    accounts: [
      account(1, "DLS", { usage: full }),
      account(2, "Buffies", { usage: full }),
      account(9, "ICS", {
        login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: expired, login_checked_at: expired, verification_checked_at: expired,
        usage: { ...full, short_used_percent: 0, weekly_used_percent: 49 },
      }),
    ],
  });
  await page.goto("/admin/accounts?open=claude");
  await expect(page.getByTestId("summary-logins").locator(".text-warning")).toHaveText("1 not usable as a switch target");
  const row = rowOf(page, /^ICS/);
  await expect(row.getByTestId("account-status")).toContainText("Sign-in not checked");
  await expect(row.getByTestId("account-status").locator(".text-warning, [class*=warning]").first()).toBeVisible();
  await row.getByRole("button", { name: "Verify the sign-in of ICS" }).click();
  await expect.poll(() => writes.some((w) => w.method === "POST" && w.path === "/admin/accounts/9/verify")).toBe(true);
  // The full accounts carry no such button or warning.
  await expect(rowOf(page, /^DLS/).getByRole("button", { name: /Verify the sign-in/ })).toHaveCount(0);
});

test("a planned renewal reads Renews at its local time, neutral, and the header stays calm (2026-12-15)", async ({ page }) => {
  // Operator report 2026-12-15, account Buffies: the access token expired 5 min ago; the server renews it at expiry + 10 min.
  const expired = new Date(Date.now() - 5 * 60_000).toISOString();
  const due = new Date(Date.now() + 5 * 60_000).toISOString();
  const clock = await page.evaluate((iso) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(Date.parse(iso)), due);
  await fixtures(page, {
    accounts: [
      account(1, "Claude Alpha"),
      account(2, "Buffies", {
        login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: expired, login_checked_at: checked, verification_checked_at: checked,
        renewal: { state: "scheduled", due_at: due, failure: null },
      }),
    ],
  });
  await page.goto("/admin/accounts?open=claude");
  const status = rowOf(page, /^Buffies/).getByTestId("account-status");
  await expect(status).toContainText(`Renews at ${clock}`);
  await expect(status).not.toContainText("Sign-in not checked");
  await expect(status.locator("[class*=warning]")).toHaveCount(0);
  await expect(page.getByTestId("summary-logins").locator(".text-warning")).toHaveCount(0);
  await expect(page.getByTestId("summary-logins")).not.toContainText("not usable");
  await page.getByRole("button", { name: "Details for Buffies", exact: true }).click();
  const login = page.getByTestId("account-login-detail");
  await expect(login).toContainText("The server renews it once no host can still be renewing the same sign-in");
  await expect(login).not.toContainText("Verify in its actions");
});

test("an unchecked login with sessions on it reads Sign-in in use, neutral, and the header stays OK", async ({ page }) => {
  const soon = new Date(Date.now() + 8 * 60_000).toISOString();
  const justNow = new Date(Date.now() - 60_000).toISOString();
  await fixtures(page, {
    accounts: [
      account(1, "Claude Alpha"),
      // Operator report 2026-11-30: access token inside the 15-minute proof margin, checked a minute ago, in use.
      account(2, "Private", { login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: soon, login_checked_at: justNow, verification_checked_at: justNow, sessions: [{ id: "s1", host_id: 7, expires_at: soon }] }),
    ],
  });
  await page.goto("/admin/accounts?open=claude");
  const status = rowOf(page, /^Private/).getByTestId("account-status");
  await expect(status).toContainText("Sign-in in use");
  await expect(rowOf(page, /^Private/).getByTestId("account-usage-state")).toHaveText("In use · 1 session");
  await expect(status).not.toContainText("Sign-in not checked");
  await expect(page.getByTestId("summary-logins")).not.toContainText("not checked");
  await page.getByRole("button", { name: "Details for Private", exact: true }).click();
  const login = page.getByTestId("account-login-detail");
  await expect(login).toContainText("Sign-in in use");
  await expect(login).toContainText(/Its access token expires in \d+ min; the host using it renews it and uploads the new one\./);
  await expect(page.getByTestId("account-proof")).toHaveText(/^Switch target\s*Not proven\s*$/);
  await page.getByTestId("account-proof").getByRole("button").focus();
  await expect(page.getByRole("tooltip")).toContainText("Not proven: its access token has expired or expires within 15 minutes.");
  // Where the sessions run is said once, in the Now line.
  await expect(page.getByTestId("account-detail").getByText(/1 session on/)).toHaveCount(1);
});

test("scopes say who asked, when a move is stuck or withdrawn, and a refused switch says why in the dialog", async ({ page }) => {
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  const quiet = { pausable: true, blocked_by: [], round: null, last: null, retry_at: null };
  const scope = (host_id: number, host_fqdn: string, extra: Record<string, unknown>) => ({
    host_id, host_fqdn, scope_id: `scope-${host_id}`, account_id: 1, account_label: "Claude Alpha", binding_generation: 3, sessions: 2, bound_at: at,
    bound_reason: "policy", previous_account_id: null, account_switch: null, pause: quiet, attention: null, last_withdrawal: null, ...extra,
  });
  await fixtures(page, {
    scopes: [
      scope(1, "dead.test", { account_switch: { account_id: 2, account_label: "Claude Beta", binding_generation: 3, reason: "unusable", requested_at: at } }),
      scope(2, "stuck.test", { attention: { kind: "no_proven_target", at, bound_proof_gap: "login_required" } }),
      scope(3, "withdrawn.test", { last_withdrawal: { withdrawn: "target_unproven", at, to_account_id: 3, requested_reason: "policy", proof_gap: "check_stale" } }),
      scope(4, "rolled.test", { bound_reason: "rollback", previous_account_id: 2 }),
    ],
    switchAnswer: { status: 409, body: { code: "account_switch_target_unproven", message: "The target account's login is not proven to work right now; nothing moved", proof_gap: "check_stale", live_check: "rejected" } },
  });
  await page.goto("/admin/accounts");
  const row = (host: string) => page.getByRole("row", { name: new RegExp(host.replace(".", "\\.")) });
  await expect(row("dead.test")).toContainText("Requested by the policy, because its account cannot carry on");
  await expect(row("stuck.test").getByTestId("scope-attention")).toContainText("Stuck: no proven account");
  await expect(row("stuck.test").getByTestId("scope-attention")).toContainText("Claude Alpha cannot carry on (it needs a new sign-in), and no other account's sign-in is proven");
  await expect(row("withdrawn.test").getByTestId("scope-withdrawal")).toContainText("Switch to Claude Gamma withdrawn: its sign-in is not proven right now (its last check is older than 30 minutes).");
  await expect(row("rolled.test").getByTestId("scope-bound-reason")).toHaveText("Moved back: the account it had moved to was rejected right after the move. Before: Claude Beta.");

  await row("withdrawn.test").getByRole("button", { name: "Switch to…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "New account" }).click();
  await page.getByRole("option", { name: "Claude Gamma, sign-in checked first" }).click();
  await dialog.getByRole("button", { name: "Request switch" }).click();
  await expect(dialog.getByTestId("scope-switch-error")).toHaveText(
    "Claude Gamma's sign-in could not be proven just now (the provider rejected the sign-in; its last check is older than 30 minutes). Nothing moved.",
  );
});

test("a stuck scope offers the two remedies it names, and its engine tab counts it", async ({ page }) => {
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  const quiet = { pausable: true, blocked_by: [], round: null, last: null, retry_at: null };
  await fixtures(page, {
    scopes: [{
      host_id: 2, host_fqdn: "stuck.test", scope_id: "scope-2", account_id: 1, account_label: "Claude Alpha", binding_generation: 3, sessions: 2, bound_at: at,
      bound_reason: "policy", previous_account_id: null, account_switch: null, pause: quiet, last_withdrawal: null,
      attention: { kind: "no_proven_target", at, bound_proof_gap: "login_required" },
    }],
  });
  await page.route("**/admin/auth/status", (route) => route.fulfill({ json: { status: "ok", data: { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: ["auth.manage", "auth.login", "auth.read_metadata"] } } }));
  await page.goto("/admin/accounts");
  // Alpha itself reads fine, so no account row flags it: the tab counts the stuck scope.
  await expect(page.getByRole("tab", { name: /Claude/ }).getByTestId("engine-tab-state")).toContainText("1 needs you");
  const attention = page.getByTestId("scope-attention");
  await attention.getByRole("button", { name: "Verify another account" }).click();
  await expect(page.locator("#accounts-claude")).toBeInViewport();
  await attention.getByRole("button", { name: "Sign in…" }).click();
  await expect(page.getByRole("dialog")).toContainText("Claude Alpha");
});

test("without the sign-in capability a stuck scope still offers verifying another account, not Sign in", async ({ page }) => {
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  await fixtures(page, {
    scopes: [{
      host_id: 2, host_fqdn: "stuck.test", scope_id: "scope-2", account_id: 1, account_label: "Claude Alpha", binding_generation: 3, sessions: 2, bound_at: at,
      bound_reason: "policy", previous_account_id: null, account_switch: null, pause: { pausable: true, blocked_by: [], round: null, last: null, retry_at: null }, last_withdrawal: null,
      attention: { kind: "no_proven_target", at, bound_proof_gap: "login_required" },
    }],
  });
  await page.goto("/admin/accounts");
  await expect(page.getByTestId("scope-attention").getByRole("button", { name: "Verify another account" })).toBeVisible();
  await expect(page.getByTestId("scope-attention").getByRole("button", { name: "Sign in…" })).toHaveCount(0);
});
