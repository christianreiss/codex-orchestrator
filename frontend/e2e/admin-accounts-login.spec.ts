import { expect, test, type Page } from "@playwright/test";
import { installOwnerUpdates } from "./owner-stream";

// Console provider sign-in (docs/interface-api.md, "Console provider sign-in") against a mocked API.
const SHOTS = process.env.LOGIN_SHOTS_DIR;
const reset = "2026-10-01T12:00:00Z";
const ATTEMPT = "0123456789ab-0123456789abcdef0123456789abcdef";
const CLAUDE_URL = "https://claude.ai/oauth/authorize?code=true&client_id=fixture";
const CODEX_URL = "https://auth.openai.com/codex/device";

type Engine = "claude" | "codex" | "grok" | "kimi";
function account(id: number, engine: Engine, label: string, patch: Record<string, unknown> = {}) {
  return {
    id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: reset, generation: 1, refresh_state: "idle",
    usage: { supported: true, fetched_at: reset, checked_at: reset, stale: false, current_window: null, short_used_percent: 10, short_resets_at: reset, weekly_used_percent: 10, weekly_resets_at: reset },
    sessions: [], ...patch,
  };
}

type Attempt = Record<string, unknown> & { state: string; mode: string; engine: Engine; account_id: number | null };
function attempt(patch: Partial<Attempt> & Pick<Attempt, "state">): Attempt {
  const now = new Date().toISOString();
  return {
    attempt_id: ATTEMPT, mode: "renew", engine: "claude", account_id: 1, account_label: "ops@example.test", created_at: now, updated_at: now,
    deadline_at: new Date(Date.now() + 15 * 60_000).toISOString(), retry_until: null, sign_in: null, input_error: null, failure: null, result: null, transcript: [],
    ...patch,
  };
}
const claudeAwaiting = (patch: Partial<Attempt> = {}) => attempt({ state: "awaiting_user", sign_in: { url: CLAUDE_URL, user_code: null, needs_code: true, code_expires_at: null, login_hint: "ops@example.test" }, ...patch });

interface Mock {
  accounts: ReturnType<typeof account>[];
  /** Engine capability overrides for the overview. */
  engines?: Partial<Record<Engine, { available: boolean; reason: string | null }>>;
  /** Attempts of other admins, listed in the overview only. */
  foreign?: Attempt[];
  /** The caller's attempt: what POST answers and GET reads back. */
  current: Attempt | null;
  onStart?: (body: Record<string, unknown>) => Attempt;
  onCode?: (code: string) => Attempt;
  writes: string[];
}

async function fixtures(page: Page, mock: Mock) {
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const ok = (data: unknown, status = 200) => route.fulfill({ status, json: { status: "ok", data } });
    if (path === "/admin/auth/status") return ok({ authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: ["auth.manage", "auth.read_metadata", "auth.login"] });
    if (path === "/admin/setup/status") return ok({ setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: reset } });
    if (path === "/admin/ws/info") return ok({ enabled: false });
    if (path === "/admin/accounts" && method === "GET") return ok({ accounts: mock.accounts });
    if (path === "/admin/accounts/logins" && method === "GET") {
      const engines = Object.fromEntries((["codex", "claude", "grok", "kimi"] as const).map((engine) => {
        const base = engine === "claude" || engine === "codex" ? { available: true, reason: null } : { available: false, reason: "not_available_yet" };
        return [engine, { ...base, ...mock.engines?.[engine], cli_version: null }];
      }));
      const mine = mock.current ? [{ ...mock.current, mine: true }] : [];
      const attempts = [...mine, ...(mock.foreign ?? []).map((other) => ({ ...other, mine: false }))].map((a) => ({
        attempt_id: a.attempt_id, mode: a.mode, engine: a.engine, account_id: a.account_id, state: a.state, created_at: a.created_at, updated_at: a.updated_at, mine: a.mine, failure_code: null,
      }));
      return ok({ service: { configured: true, reachable: true }, engines, limits: { max_open_attempts: 4 }, attempts });
    }
    if (path.startsWith("/admin/accounts/logins")) {
      if (method !== "GET") mock.writes.push(`${method} ${path}`);
      const id = path.split("/")[4];
      if (method === "POST" && !id) {
        const created = mock.onStart!(request.postDataJSON());
        mock.current = created;
        return ok(created, 201);
      }
      const foreign = (mock.foreign ?? []).find((other) => other.attempt_id === id);
      if (method === "DELETE" && foreign) {
        mock.foreign = (mock.foreign ?? []).filter((other) => other !== foreign);
        return ok({ ...foreign, state: "cancelled" });
      }
      if (!mock.current) return route.fulfill({ status: 404, json: { status: "error", message: "Sign-in attempt not found", code: "login_not_found" } });
      if (method === "GET") return ok(mock.current);
      if (method === "POST" && path.endsWith("/code")) { mock.current = mock.onCode!(request.postDataJSON().code); return ok(mock.current); }
      if (method === "DELETE") { mock.current = { ...mock.current, state: "cancelled", sign_in: null }; return ok(mock.current); }
    }
    return ok({});
  });
}

/** The server moving on: the attempt changes and the live event says so (it carries no link or code). */
async function advance(mock: Mock, emit: (type: string, payload?: unknown) => Promise<void>, next: Attempt) {
  mock.current = next;
  await emit("accounts.login.updated", { attempt_id: next.attempt_id, account_id: next.account_id, state: next.state });
}

const rowOf = (page: Page, name: string | RegExp) => page.getByRole("row", { name });
async function axe(page: Page) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
}
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

for (const view of [{ theme: "light", width: 1440 }, { theme: "dark", width: 320 }] as const) {
  test(`renews a Claude login by pasting the code, and only a verified store is success (${view.theme}, ${view.width} px)`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 900 });
    await page.emulateMedia({ colorScheme: view.theme });
    await page.addInitScript((value) => localStorage.setItem("codex.theme", value), view.theme);
    const mock: Mock = {
      accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test", refresh_state: "login_required", verification_state: "failed" })],
      current: null,
      writes: [],
      onStart: (body) => { expect(body).toEqual({ mode: "renew", account_id: 1, login_hint: "ops@example.test" }); return claudeAwaiting(); },
      onCode: (code) => { expect(code).toBe("fixture-code#state"); return attempt({ state: "verifying" }); },
    };
    await fixtures(page, mock);
    const emit = await installOwnerUpdates(page);
    await page.goto("/admin/accounts");
    const row = rowOf(page, /ops@example\.test/);
    await expect(row).toContainText("Sign-in needed");
    await row.getByRole("button", { name: "Sign in for ops@example.test" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Sign in as ops@example.test" })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Sign in here" })).toHaveAttribute("aria-selected", "true");
    await expect(dialog.getByRole("tab").first()).toHaveText("Sign in here");
    // Nothing starts on its own.
    expect(mock.writes).toEqual([]);
    await dialog.getByRole("button", { name: "Sign in to Claude" }).click();
    await expect(dialog.getByRole("heading", { name: "1. Open the Claude sign-in page" })).toBeVisible();
    await expect(dialog).toContainText("Sign in as ops@example.test.");
    await expect(dialog.getByRole("link", { name: "Open sign-in page" })).toHaveAttribute("href", CLAUDE_URL);
    await expect(dialog.getByRole("link", { name: "Open sign-in page" })).toHaveAttribute("target", "_blank");
    await expect(dialog.getByRole("button", { name: "Copy link" })).toBeVisible();
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await axe(page);
    await shot(page, `login-claude-code-${view.theme}-${view.width}`);

    // Closing keeps the attempt; the row offers to continue it.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(row.getByTestId("account-login")).toContainText("Sign-in in progress · Continue · Cancel");
    await row.getByRole("button", { name: "Continue sign-in for ops@example.test" }).click();
    await expect(dialog.getByRole("heading", { name: "2. Paste the sign-in code" })).toBeVisible();

    await dialog.getByRole("textbox", { name: "Sign-in code" }).fill("fixture-code#state");
    await dialog.getByRole("button", { name: "Complete sign-in" }).click();
    await expect(dialog.getByRole("status").filter({ hasText: "Verifying with Claude…" })).toBeVisible();
    await advance(mock, emit, attempt({ state: "stored", result: { account_id: 1, account_label: "ops@example.test", account_created: false, canonical_generation: 4, verification_state: "verified" } }));
    await expect(dialog.getByRole("alert").filter({ hasText: "Claude credentials verified" })).toContainText("Signed in again as ops@example.test.");
    await shot(page, `login-claude-stored-${view.theme}-${view.width}`);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
    expect(mock.writes).toEqual([`POST /admin/accounts/logins`, `POST /admin/accounts/logins/${ATTEMPT}/code`]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test(`adds a Codex account with a device code, and names an existing account it refreshed (${view.theme}, ${view.width} px)`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 900 });
    await page.emulateMedia({ colorScheme: view.theme });
    await page.addInitScript((value) => localStorage.setItem("codex.theme", value), view.theme);
    const mock: Mock = {
      accounts: [account(2, "codex", "Team", {})],
      current: null,
      writes: [],
      onStart: (body) => {
        expect(body).toEqual({ mode: "add", engine: "codex", label: "Night shift" });
        return attempt({ mode: "add", engine: "codex", account_id: null, account_label: null, state: "awaiting_user", sign_in: { url: CODEX_URL, user_code: "ABCD-EF123", needs_code: false, code_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(), login_hint: null } });
      },
    };
    await fixtures(page, mock);
    const emit = await installOwnerUpdates(page);
    await page.goto("/admin/accounts");
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    const dialog = page.getByRole("dialog");
    // The name is optional: without one the list shows the e-mail.
    await dialog.getByRole("button", { name: "More options" }).click();
    await dialog.getByRole("textbox", { name: "Account name" }).fill("Night shift");
    await expect(dialog.getByRole("tab", { name: "Sign in here" })).toHaveAttribute("aria-selected", "true");
    await dialog.getByRole("button", { name: "Sign in to ChatGPT" }).click();
    await expect(dialog.getByRole("heading", { name: "2. Enter this code" })).toBeVisible();
    await expect(dialog.getByText("ABCD-EF123", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Copy code" })).toBeVisible();
    await expect(dialog).toContainText("Code expires in 1");
    await expect(dialog.getByRole("status").filter({ hasText: "Waiting for your approval…" })).toBeVisible();
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await axe(page);
    await shot(page, `login-codex-device-${view.theme}-${view.width}`);
    // Approval in the browser: the server stores the login and says so.
    await advance(mock, emit, attempt({ mode: "add", engine: "codex", account_id: 2, account_label: "Team", state: "stored", result: { account_id: 2, account_label: "Team", account_created: false, canonical_generation: 9, verification_state: "verified" } }));
    await expect(dialog.getByRole("alert").filter({ hasText: "Codex credentials verified" })).toContainText("This sign-in belongs to Team already in the pool, so that existing account was refreshed");
  });
}

test("a sign-in service that is down leaves Upload and the one-time command working", async ({ page }) => {
  const mock: Mock = { accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test" })], engines: { claude: { available: false, reason: "service_unavailable" } }, current: null, writes: [] };
  await fixtures(page, mock);
  await page.goto("/admin/accounts");
  const row = rowOf(page, /ops@example\.test/);
  await row.getByRole("button", { name: "Actions for ops@example.test" }).click();
  await page.getByRole("menuitem", { name: "Sign in…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert").filter({ hasText: "The sign-in service is not available" })).toContainText("Upload and the one-time command still work");
  await expect(dialog.getByRole("button", { name: "Sign in to Claude" })).toHaveCount(0);
  await dialog.getByRole("tab", { name: "Upload" }).click();
  await expect(dialog.locator("textarea")).toBeVisible();
  expect(mock.writes).toEqual([]);
});

test("Grok reads not available yet and keeps Upload", async ({ page }) => {
  const mock: Mock = { accounts: [account(5, "grok", "Grok Primary", { refresh_state: "login_required" })], current: null, writes: [] };
  await fixtures(page, mock);
  await page.goto("/admin/accounts");
  const row = rowOf(page, /Grok Primary/);
  await row.getByRole("button", { name: "Sign in for Grok Primary" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert").filter({ hasText: "Grok sign-in is not available yet" })).toContainText("Use Upload or the one-time command.");
  await expect(dialog.getByRole("tab", { name: "Upload" })).toBeVisible();
  await axe(page);
  expect(mock.writes).toEqual([]);
});

test("a login of another account is refused as the wrong account", async ({ page }) => {
  const mock: Mock = {
    accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test" })],
    current: null,
    writes: [],
    onStart: () => claudeAwaiting(),
    onCode: () => attempt({ state: "failed", failure: { code: "account_identity_mismatch", message: "You signed in to a different provider account than this one. Nothing was changed.", retryable: false, signed_in_as: "other@example.test" } }),
  };
  await fixtures(page, mock);
  await page.goto("/admin/accounts?login=1");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Sign in as ops@example.test" })).toBeVisible();
  await expect(page).not.toHaveURL(/login=/);
  await dialog.getByRole("button", { name: "Sign in to Claude" }).click();
  await dialog.getByRole("textbox", { name: "Sign-in code" }).fill("code#state");
  await dialog.getByRole("button", { name: "Complete sign-in" }).click();
  const alert = dialog.getByRole("alert").filter({ hasText: "Wrong account" });
  await expect(alert).toContainText("You signed in as other@example.test; this account is ops@example.test. Nothing was changed.");
  await expect(dialog.getByRole("button", { name: "Start a new sign-in" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Store the credential again" })).toHaveCount(0);
});

test("an expired sign-in says nothing changed and offers a new one", async ({ page }) => {
  const mock: Mock = { accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test" })], current: null, writes: [], onStart: () => claudeAwaiting() };
  await fixtures(page, mock);
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/accounts?login=1");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Sign in to Claude" }).click();
  await expect(dialog.getByRole("heading", { name: "2. Paste the sign-in code" })).toBeVisible();
  await advance(mock, emit, attempt({ state: "expired" }));
  const alert = dialog.getByRole("alert").filter({ hasText: "The sign-in expired" });
  await expect(alert).toContainText("Nothing was changed.");
  await expect(dialog.getByRole("button", { name: "Start a new sign-in" })).toBeVisible();
});

test("Start over cancels the running sign-in and starts a fresh one in one click", async ({ page }) => {
  let starts = 0;
  const mock: Mock = { accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test" })], current: null, writes: [], onStart: () => { starts += 1; return claudeAwaiting(); } };
  await fixtures(page, mock);
  await page.goto("/admin/accounts?login=1");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Sign in to Claude" }).click();
  await expect(dialog.getByRole("heading", { name: "2. Paste the sign-in code" })).toBeVisible();
  await dialog.getByRole("button", { name: "Start over" }).click();
  await expect.poll(() => starts).toBe(2);
  expect(mock.writes.filter((w) => w.startsWith("DELETE"))).toHaveLength(1);
  await expect(dialog.getByRole("heading", { name: "2. Paste the sign-in code" })).toBeVisible();
});

test("the link and a refused code arrive through the live event alone", async ({ page }) => {
  const mock: Mock = { accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test" })], current: null, writes: [], onStart: () => attempt({ state: "starting" }) };
  await fixtures(page, mock);
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/accounts?login=1");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Sign in to Claude" }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Starting the Claude sign-in…" })).toBeVisible();
  await advance(mock, emit, claudeAwaiting());
  await expect(dialog.getByRole("link", { name: "Open sign-in page" })).toHaveAttribute("href", CLAUDE_URL);
  // Same state, new sidecar version: the hint reaches the field without a poll.
  await advance(mock, emit, claudeAwaiting({ input_error: { code: "code_rejected", message: "That doesn't look like the full code." } }));
  await expect(dialog.getByRole("textbox", { name: "Sign-in code" })).toHaveAccessibleDescription(/That doesn't look like the full code\./);
});

test("another admin's sign-in is shown and can be cancelled, not continued", async ({ page }) => {
  const mock: Mock = {
    accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test" })],
    foreign: [attempt({ attempt_id: "aaaaaaaaaaaa-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", state: "awaiting_user" })],
    current: null,
    writes: [],
  };
  await fixtures(page, mock);
  await page.goto("/admin/accounts");
  const row = rowOf(page, /ops@example\.test/);
  await expect(row.getByTestId("account-login")).toHaveText("Sign-in in progress by another admin · Cancel");
  await expect(row.getByRole("button", { name: "Continue sign-in for ops@example.test" })).toHaveCount(0);
  await row.getByRole("button", { name: "Actions for ops@example.test" }).click();
  await page.getByRole("menuitem", { name: "Sign in…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert").filter({ hasText: "Another admin is signing in" })).toContainText("Only they can continue it");
  await dialog.getByRole("button", { name: "Cancel their sign-in" }).click();
  await expect(dialog.getByRole("button", { name: "Sign in to Claude" })).toBeVisible();
  expect(mock.writes).toEqual(["DELETE /admin/accounts/logins/aaaaaaaaaaaa-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);
});

test("?login=new opens Add account on Sign in here", async ({ page }) => {
  const mock: Mock = { accounts: [account(2, "codex", "Team")], current: null, writes: [] };
  await fixtures(page, mock);
  await page.goto("/admin/accounts?login=new");
  await expect(page.getByRole("heading", { name: "Accounts", level: 1 })).toBeVisible();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add account" })).toBeVisible();
  await expect(dialog.getByRole("tab", { name: "Sign in here" })).toHaveAttribute("aria-selected", "true");
  await expect(page).not.toHaveURL(/login=/);
  expect(mock.writes).toEqual([]);
});

test("the command palette offers the renewal of a login that needs it, and a new sign-in", async ({ page }) => {
  const mock: Mock = { accounts: [account(1, "claude", "ops@example.test", { email: "ops@example.test", refresh_state: "login_required" }), account(2, "codex", "Team")], current: null, writes: [] };
  await fixtures(page, mock);
  await page.goto("/admin/dashboard");
  // The shortcut is bound once the session is known.
  await page.getByRole("button", { name: "Account menu for Operator" }).waitFor();
  await page.keyboard.press("ControlOrMeta+k");
  // With no query only the login that needs renewal is offered.
  await expect(page.getByRole("option", { name: /Renew sign-in: ops@example\.test/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Renew sign-in: Team/ })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /Sign in to a provider account/ })).toBeVisible();
  await page.getByRole("option", { name: /Renew sign-in: ops@example\.test/ }).click();
  await expect(page).toHaveURL(/\/admin\/accounts$/);
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Sign in as ops@example.test" })).toBeVisible();
});
