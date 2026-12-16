import { expect, test, type Locator, type Page } from "@playwright/test";
import { installOwnerUpdates } from "./owner-stream";
import { installFixtures, paceExample } from "./admin-fixtures";

const reset = "2026-10-01T12:00:00Z";
function account(id: number, engine: "claude" | "codex" | "grok" | "kimi", label: string, percent: number | null) {
  return { id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: reset, generation: 1, refresh_state: "idle",
    usage: { supported: true, fetched_at: engine === "grok" ? null : reset, checked_at: reset, stale: engine === "grok", current_window: null, short_used_percent: percent, short_resets_at: engine === "grok" ? null : reset, weekly_used_percent: percent, weekly_resets_at: engine === "grok" ? null : reset }, sessions: [] };
}
async function fixtures(page: Page, canManage = true, extra: ReturnType<typeof account>[] = []) {
  const accounts = [account(1, "claude", "Claude Alpha", 20), account(2, "claude", "Claude Beta", 80), account(3, "claude", "Claude Gamma", 20), ...extra];
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const path = new URL(request.url()).pathname;
    const method = request.method();
    let body: unknown = {};
    if (path === "/admin/auth/status") body = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: canManage ? ["auth.manage", "auth.metadata.read"] : ["auth.metadata.read"] };
    else if (path === "/admin/setup/status") body = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: reset } };
    else if (path === "/admin/ws/info") body = { enabled: false };
    else if (path === "/admin/accounts" && method === "GET") body = { accounts };
    else if (path.startsWith("/admin/accounts") && method !== "GET") {
      const payload = request.postData() ? request.postDataJSON() : {};
      writes.push({ method, path, body: payload });
      const id = Number(path.split("/")[3]);
      const target = accounts.find((a) => a.id === id);
      if (method === "PATCH" && target) Object.assign(target, payload);
      if (method === "DELETE") accounts.splice(accounts.findIndex((a) => a.id === id), 1);
      if (method === "POST" && path === "/admin/accounts") accounts.push(account(4, payload.engine, payload.label, 0));
      body = { status: "ok", verification_state: "verified", account_id: id || 4 };
    }
    await route.fulfill({ json: { status: "ok", data: body } });
  });
  return writes;
}

// Account rows only: an engine group's header names its least-used account too.
const rowOf = (page: Page, name: string | RegExp) => page.getByRole("row", { name }).and(page.locator(":not([data-testid=account-group])"));
/** Opens an account's detail row (once) and returns it. */
async function details(page: Page, label: string) {
  const toggle = page.getByRole("button", { name: `Details for ${label}`, exact: true });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  return page.locator(`#${await toggle.getAttribute("aria-controls")}`);
}
/** Opens the tooltip behind a pace figure's label and returns it. */
async function paceTip(page: Page, panel: Locator, name: string) {
  await panel.getByRole("button", { name }).focus();
  // A tooltip that is still closing stays in the page for its exit animation.
  return page.locator('[role=tooltip]:not([data-state="closed"])');
}
/** The large value of one pace figure. */
const figure = (panel: Locator, testId: string) => panel.getByTestId(testId).getByTestId("figure-value");
async function choose(page: Page, row: ReturnType<typeof rowOf>, label: string, item: string) {
  await row.getByRole("button", { name: `Actions for ${label}` }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

test("a failed load names what failed and claims no stopped sessions", async ({ page }) => {
  const shell = new Set(["/admin/auth/status", "/admin/theme", "/admin/ws/info", "/admin/setup/status", "/admin/engines/state"]);
  await installFixtures(page);
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    if (!request.headers().accept?.includes("application/json") || request.method() !== "GET" || shell.has(path)) return route.fallback();
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", message: "The database did not answer in time." }) });
  });
  await page.goto("/admin/accounts");
  await expect(page.getByText("Could not load accounts: The database did not answer in time.")).toBeVisible();
  await expect(page.getByText("Could not load stopped sessions: The database did not answer in time.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Stopped sessions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sessions stopped at a usage limit" })).toHaveCount(0);
});

test("manages a Claude-only pool and shows each quota separately", async ({ page }) => {
  const writes = await fixtures(page);
  await page.goto("/admin/accounts");
  // Claude opens on its own tab; the summary above the table judges the pool, every account is a plain row.
  await expect(page.getByRole("tab", { name: /^Claude/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("summary-logins")).toContainText("3 of 3 OK");
  await expect(page.getByTestId("summary-usage").locator("dt")).toHaveText("Weekly avg");
  await expect(page.getByTestId("summary-usage").getByTestId("figure-value")).toHaveText("40%");
  await page.getByTestId("summary-usage").getByRole("button", { name: "How usage is counted" }).focus();
  await expect(page.getByRole("tooltip")).toContainText("Least used: Claude Alpha 20%");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("account-group")).toHaveCount(0);
  await expect(page.getByRole("columnheader")).toHaveText(["Account", "Sign-in", "Now", "5-hour", "Weekly", "Banked", "Actions"]);
  await expect(rowOf(page, /Claude Alpha/)).toBeVisible();
  await expect(rowOf(page, /Claude Beta/)).toBeVisible();
  await expect(rowOf(page, /Claude Gamma/)).toBeVisible();
  await expect(page.getByText("80%", { exact: true })).toHaveCount(2);
  // Pausing moves running sessions: it asks first and names the consequence.
  await choose(page, rowOf(page, /Claude Alpha/), "Claude Alpha", "Pause…");
  const pause = page.getByRole("dialog");
  await expect(pause).toContainText("New sessions stop using this account.");
  await pause.getByRole("button", { name: "Pause account", exact: true }).click();
  await expect(rowOf(page, /Claude Alpha/)).toContainText("Paused");
  await expect(page.getByText("Claude Alpha paused. New sessions skip it; running sessions move to another account whose sign-in is proven.")).toBeVisible();
  await choose(page, rowOf(page, /Claude Alpha/), "Claude Alpha", "Resume");
  await choose(page, rowOf(page, /Claude Alpha/), "Claude Alpha", "Rename");
  await page.getByRole("dialog").getByRole("textbox", { name: "Account name" }).fill("Claude Primary");
  await page.getByRole("dialog").getByRole("button", { name: "Save name", exact: true }).click();
  await expect(rowOf(page, /Claude Primary/)).toBeVisible();
  await choose(page, rowOf(page, /Claude Primary/), "Claude Primary", "Verify");
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Account name" }).fill("Claude Fourth");
  await dialog.getByRole("radio", { name: "Claude", exact: true }).click();
  await dialog.locator("textarea").fill('{"claudeAiOauth":{"accessToken":"test"}}');
  await dialog.getByRole("button", { name: "Upload credentials" }).click();
  await expect(rowOf(page, /Claude Fourth/)).toBeVisible();
  await choose(page, rowOf(page, /Claude Fourth/), "Claude Fourth", "Replace credentials");
  await page.getByRole("dialog").locator("textarea").fill('{"claudeAiOauth":{"accessToken":"replacement"}}');
  await page.getByRole("dialog").getByRole("button", { name: "Upload credentials" }).click();
  await choose(page, rowOf(page, /Claude Fourth/), "Claude Fourth", "Remove account");
  await page.getByRole("dialog").getByRole("button", { name: "Remove account", exact: true }).click();
  await expect(rowOf(page, /Claude Fourth/)).toHaveCount(0);
  expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["PATCH /admin/accounts/1", "PATCH /admin/accounts/1", "PATCH /admin/accounts/1", "POST /admin/accounts/1/verify", "POST /admin/accounts", "POST /admin/accounts/4/credentials", "DELETE /admin/accounts/4"]);
});

test("an account in use is tinted and its status says In use with its count; sessions and hosts are in the tooltip and details", async ({ page }) => {
  const busy = { ...account(4, "claude", "Claude Delta", 10), sessions: [{ id: "s1", host_id: 0, expires_at: "2099-01-01T00:00:00Z" }] } as unknown as ReturnType<typeof account>;
  await fixtures(page, true, [busy]);
  await page.goto("/admin/accounts?open=claude");
  await expect(page.getByRole("columnheader", { name: "Sessions" })).toHaveCount(0);
  const row = rowOf(page, /^Claude Delta/);
  await expect(row).toHaveAttribute("data-in-use", "true");
  await expect(row.getByTestId("account-usage-state")).toHaveText("In use · 1 session");
  await row.getByRole("button", { name: "In use · 1 session: Claude Delta" }).focus();
  await expect(page.getByRole("tooltip")).toContainText("In use: 1 session on the server (runner task).");
  await row.getByRole("button", { name: "Details for Claude Delta" }).click();
  await expect(page.getByTestId("account-sessions")).toContainText("1 session");
  await expect(page.getByTestId("account-sessions")).toContainText("Runner task");
  const alpha = rowOf(page, /^Claude Alpha/);
  await expect(alpha).not.toHaveAttribute("data-in-use", "true");
  await expect(alpha.getByTestId("account-usage-state")).toHaveCount(0);
});

test("a stale reading says how old it is; a full account is red only when no other account has room", async ({ page }) => {
  const old = new Date(Date.now() - 43 * 3_600_000).toISOString();
  const idle = account(4, "claude", "Claude Delta", 96);
  const stale = { ...idle, usage: { ...idle.usage, stale: true, fetched_at: old } } as unknown as ReturnType<typeof account>;
  const lone = account(5, "codex", "ChatGPT Solo", 96);
  await fixtures(page, true, [stale, lone]);
  await page.goto("/admin/accounts?engine=claude");
  const row = rowOf(page, /^Claude Delta/);
  await expect(row.getByTestId("usage-stale").first()).toHaveText("read 43 h ago");
  // Alpha and Gamma have room: Delta being full is the pool working, not a warning.
  await expect(row.locator(".bg-primary").first()).toBeVisible();
  await expect(row.locator(".bg-destructive")).toHaveCount(0);
  await expect(row.locator(".bg-muted-foreground\\/50")).toHaveCount(0);
  // The only Codex account at 96 %: nothing covers it.
  await page.getByRole("tab", { name: /^Codex/ }).click();
  await expect(rowOf(page, /^ChatGPT Solo/).locator(".bg-destructive").first()).toBeVisible();
  await expect(page.getByTestId("summary-usage")).toContainText("No account has room");
});

test("read-only operators can inspect quotas without management actions", async ({ page }) => {
  const writes = await fixtures(page, false);
  await page.goto("/admin/accounts?open=claude");
  await expect(rowOf(page, /Claude Alpha/)).toBeVisible();
  await expect(page.getByText("80%", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Add account" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Actions for/ })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("one tab per engine scopes the list, the pace and the policy, and keeps engine-specific empty states", async ({ page }) => {
  const broken = { ...account(7, "grok", "Grok Primary", null), verification_state: "failed", verification_reason: "bad token" } as unknown as ReturnType<typeof account>;
  await fixtures(page, false, [broken]);
  await page.goto("/admin/accounts");
  const tabs = page.getByRole("tablist", { name: "Engines" });
  // Fleet engine order; Claude is still the default tab because it has accounts.
  // An engine without accounts shows no count and says so; the tab row is the engine strip (Direction B).
  await expect(tabs.getByRole("tab")).toHaveText([/^\s*Codex\s*No accounts\s*$/, /^\s*Claude\s*3\b/, /^\s*Grok\s*1/, /^\s*Kimi Code\s*No accounts\s*$/]);
  // A tab whose engine has a broken login says so in words, with a glyph; the dot is identity only.
  await expect(tabs.getByRole("tab", { name: /Grok/ }).getByTestId("engine-tab-state")).toContainText("1 needs you");
  await expect(tabs.getByRole("tab", { name: /Grok/ }).locator("span.rounded-full")).toHaveClass(/bg-persona-grok/);
  await expect(rowOf(page, /Claude Alpha/)).toBeVisible();
  await expect(rowOf(page, /Grok Primary/)).toHaveCount(0);
  await tabs.getByRole("tab", { name: /^Codex/ }).click();
  await expect(page).toHaveURL(/[?&]engine=codex/);
  await expect(page.getByText("No Codex accounts", { exact: true })).toBeVisible();
  await tabs.getByRole("tab", { name: /^Grok/ }).click();
  await expect(rowOf(page, /Grok Primary/)).toBeVisible();
  await expect(rowOf(page, /Claude Alpha/)).toHaveCount(0);
  // The tab survives a reload; a legacy "all" falls back to the default tab.
  await page.reload();
  await expect(tabs.getByRole("tab", { name: /^Grok/ })).toHaveAttribute("aria-selected", "true");
  await page.goto("/admin/accounts?engine=all");
  await expect(tabs.getByRole("tab", { name: /^Claude/ })).toHaveAttribute("aria-selected", "true");
  // Three accounts are read at a glance: no search field.
  await expect(page.getByRole("textbox", { name: "Search accounts" })).toHaveCount(0);
});

test("where sessions run shows for every engine that switches live, and says how each scope switches (D-18)", async ({ page }) => {
  const codex = [account(5, "codex", "Codex One", 30), account(6, "codex", "Codex Two", 10)];
  const grok = [account(7, "grok", "Grok One", null), account(8, "grok", "Grok Two", null)];
  const writes = await fixtures(page, true, [...codex, ...grok]);
  // Codex has live switching on, Grok has it off.
  await page.route(/\/admin\/accounts\/live-switch\/(codex|grok|kimi)$/, (route) => {
    const engine = route.request().url().split("/").pop()!;
    return route.fulfill({ json: { status: "ok", data: { engine, live_switch: engine === "codex", always: false } } });
  });
  const scope = (host_id: number, extra: Record<string, unknown>) => ({
    host_id, host_fqdn: `host${host_id}.example.org`, scope_id: `scope-codex-${host_id}`, account_id: 5, account_label: "Codex One", binding_generation: 3, sessions: 1, bound_at: reset, account_switch: null, ...extra,
  });
  const scopeReads: string[] = [];
  await page.route("**/admin/accounts/scopes?engine=*", (route) => {
    const engine = new URL(route.request().url()).searchParams.get("engine")!;
    scopeReads.push(engine);
    const data = engine === "codex"
      ? [
          scope(1, { switch_modes: ["live", "restart"] }),
          scope(2, { switch_modes: ["restart"] }),
          scope(3, { switch_modes: [], attention: { kind: "no_proven_target", at: reset, bound_proof_gap: null } }),
        ]
      : [];
    return route.fulfill({ json: { status: "ok", data } });
  });
  await page.goto("/admin/accounts?engine=codex");
  const section = page.getByRole("region", { name: "Where Codex sessions run" });
  await expect(section).toBeVisible();
  await expect(section.getByRole("row", { name: /host1\.example\.org/ }).getByTestId("scope-switch-way")).toHaveCount(0);
  await expect(section.getByRole("row", { name: /host2\.example\.org/ }).getByTestId("scope-switch-way")).toHaveText("Switches with a restart");
  await expect(section.getByRole("row", { name: /host3\.example\.org/ }).getByTestId("scope-switch-way")).toHaveText("Changes account at its next launch");
  // The server refuses a switch no launch of the scope can carry out: no button.
  await expect(section.getByRole("row", { name: /host3\.example\.org/ }).getByRole("button", { name: "Switch to…" })).toHaveCount(0);
  // A stuck Codex scope is counted on its tab like a sign-in that needs the operator.
  await expect(page.getByRole("tab", { name: /^Codex/ }).getByTestId("engine-tab-state")).toContainText("1 needs you");
  // A switch on a restart-only scope says what will happen.
  await section.getByRole("row", { name: /host2\.example\.org/ }).getByRole("button", { name: "Switch to…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: /Codex Two/ }).click();
  await dialog.getByRole("button", { name: "Request switch" }).click();
  await expect(page.getByText("Switch requested. The wrapper restarts its backend with the new sign-in; sessions continue after it.")).toBeVisible();
  expect(writes.at(-1)).toMatchObject({ path: "/admin/accounts/scopes/switch", body: { engine: "codex", host_id: 2, scope_id: "scope-codex-2", account_id: 6 } });

  // Grok switches only at launch: no section, and its scopes are not read.
  await page.getByRole("tab", { name: /^Grok/ }).click();
  await expect(page.getByRole("tab", { name: /^Grok/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: /Where .* sessions run/ })).toHaveCount(0);
  expect(scopeReads).not.toContain("grok");
  // Claude keeps its section.
  await page.getByRole("tab", { name: /^Claude/ }).click();
  await expect(page.getByRole("heading", { name: "Where Claude sessions run" })).toBeVisible();
});

test("a long account list gets a search, scoped to its tab", async ({ page }) => {
  const more = [4, 5, 6, 7, 8, 9].map((id) => account(id, "claude", `Claude Extra ${id}`, 10));
  await fixtures(page, false, more);
  await page.goto("/admin/accounts?engine=claude");
  await page.getByRole("textbox", { name: "Search accounts" }).fill("beta");
  await expect(rowOf(page, /Claude Beta/)).toBeVisible();
  await expect(rowOf(page, /Claude Alpha/)).toHaveCount(0);
  await page.getByRole("textbox", { name: "Search accounts" }).fill("zzz");
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
});

test("a login enrolled after load appears without a reload and joins its engine's summary", async ({ page }) => {
  // The page once froze after its first render (the policy form's effect looped), so a second
  // Claude account enrolled later never appeared and the first kept its default label.
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await fixtures(page);
  let listed = [account(1, "claude", "Claude", 87)];
  await page.route("**/admin/accounts", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType()) ? route.fulfill({ json: { status: "ok", data: { accounts: listed } } }) : route.continue());
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/accounts");
  // A default label never reads like the provider itself.
  await expect(rowOf(page, /Claude account #1/)).toBeVisible();
  await expect(page.getByTestId("summary-logins")).toContainText("OK");
  listed = [account(1, "claude", "Claude", 87), account(8, "claude", "ops@example.test", 5)];
  await emit("accounts.updated");
  await expect(rowOf(page, /ops@example\.test/)).toBeVisible();
  await expect(page.getByTestId("summary-logins")).toContainText("2 of 2 OK");
  await page.getByTestId("summary-usage").getByRole("button", { name: "How usage is counted" }).focus();
  await expect(page.getByRole("tooltip")).toContainText("Least used: ops@example.test 5%");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tab", { name: /^Claude/ })).toContainText("2");
  expect(errors).toEqual([]);
});

test("with one engine switched on there is no tab row: its accounts stand alone (2026-12-16)", async ({ page }) => {
  await fixtures(page, true, [account(4, "codex", "Codex Hidden", 10)]);
  await page.route(/\/admin\/engines\/(state|active)$/, (route) => route.fulfill({ json: { status: "ok", data: {
    engines: (["codex", "claude", "grok", "kimi"] as const).map((engine) => ({ engine, label: engine, enabled: engine === "claude", updated_at: null, updated_by: null, assigned_hosts: 1 })),
  } } }));
  await page.goto("/admin/accounts?engine=claude");
  await expect(page.getByTestId("account-summary")).toBeVisible();
  await expect(rowOf(page, /Claude Alpha/)).toBeVisible();
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expect(page.getByRole("tabpanel")).toHaveCount(0);
  // The policy sits right under the figures, above the table.
  const policy = (await page.getByTestId("policy-bar").boundingBox())!;
  expect(policy.y).toBeLessThan((await page.getByRole("table", { name: /accounts$/ }).boundingBox())!.y);
  await expect(page.getByText("1 account of switched-off engines hidden")).toBeVisible();
  await expect(rowOf(page, /Codex Hidden/)).toHaveCount(0);
});

test("accounts that need attention are counted and marked on their engine tab; the rows go by their next reset", async ({ page }) => {
  const resetting = (id: number, label: string, days: number) => {
    const row = account(id, "codex", label, 10);
    return { ...row, usage: { ...row.usage, weekly_resets_at: new Date(Date.now() + days * 86_400_000).toISOString() } };
  };
  const broken = { ...resetting(9, "ChatGPT Team", 2), refresh_state: "login_required" };
  await fixtures(page, true, [resetting(10, "ChatGPT Plus", 3), broken, resetting(11, "ChatGPT Work", 1)]);
  await page.goto("/admin/accounts");
  const codex = page.getByRole("tab", { name: /^Codex/ });
  await expect(codex).toContainText("1 needs you");
  // The strip carries the pool's next reset too, and the verdict sentence counts the same sign-in.
  await expect(codex).toContainText("resets in 1d");
  await expect(page.getByTestId("verdict-lead")).toHaveText("1 sign-in needs you");
  await codex.click();
  await expect(rowOf(page, /ChatGPT Plus/)).toBeVisible();
  await expect(rowOf(page, /ChatGPT Team/)).toContainText("Sign-in needed");
  // Neither the problem nor the name decides the order: the account that resets next comes first.
  for (const [index, name] of ["ChatGPT Work", "ChatGPT Team", "ChatGPT Plus"].entries()) await expect(page.getByRole("row").nth(index + 1)).toContainText(name);
  await expect(rowOf(page, /ChatGPT Team/).getByRole("button", { name: "Sign in for ChatGPT Team" })).toBeVisible();
  await expect(page.getByTestId("summary-logins")).toContainText("1 needs you");
  await expect(page.getByTestId("summary-logins")).toContainText("ChatGPT Team");
});

test("Grok subscription accounts show unavailable quota and upload full OIDC credentials", async ({ page }) => {
  const grok = { ...account(5, "grok", "Grok Primary", null), refresh_state: "login_required" };
  const writes = await fixtures(page, true, [grok]);
  await page.goto("/admin/accounts?engine=grok");
  const row = rowOf(page, /Grok Primary/);
  await expect(row).toContainText("Usage unavailable");
  await expect(row).toContainText("Sign-in needed");
  // The explanation opens on focus as well as on hover.
  await row.getByRole("button", { name: "Sign-in needed: Grok Primary" }).focus();
  await expect(page.getByRole("tooltip")).toContainText("Sign in again as Grok Primary");
  await expect(row.getByRole("meter")).toHaveCount(0);
  await choose(page, row, "Grok Primary", "Replace credentials");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Subscription sign-in credentials include refresh material");
  await expect(dialog.getByText("OpenAI API key", { exact: true })).toHaveCount(0);
  const payload = JSON.stringify({ "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
    auth_mode: "oidc", key: "fake-access", refresh_token: "fake-refresh", oidc_issuer: "https://auth.x.ai",
    oidc_client_id: "b1a00492-073a-47ea-816f-4c329264a828", expires_at: reset, user_id: "fake-user" } });
  await dialog.locator("textarea").fill(payload);
  await dialog.getByRole("button", { name: "Upload credentials" }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ method: "POST", path: "/admin/accounts/5/credentials", body: { payload } }]);
});

for (const mobile of [false, true]) {
  test(`quota overrides preserve failed saves and PayG suppresses controls (${mobile ? "mobile" : "desktop"})`, async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: mobile ? "dark" : "light" });
    await fixtures(page);
    const defaults = { unlimited: false, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false };
    let override: typeof defaults | null = null, fail = true;
    await page.route("**/admin/accounts/1/quota-policy", async route => {
      if (route.request().method() === "PUT") {
        if (fail) { fail = false; await route.fulfill({ status: 503, json: { status: "error", message: "Policy save unavailable" } }); return; }
        override = route.request().postDataJSON().policy;
      }
      await route.fulfill({ json: { status: "ok", data: { defaults, override, effective: override ?? defaults } } });
    });
    await page.goto("/admin/accounts?open=claude");
    if (mobile) {
      // C-10: with the column headers hidden, the windows keep the Overview's long words, never "5h"/"7d".
      const windows = rowOf(page, /Claude Alpha/).getByTestId("usage-window");
      await expect(windows).toHaveText(["5-hour", "Weekly"]);
      await expect(rowOf(page, /Claude Alpha/)).not.toContainText(/\b(5h|7d)\b/);
    }
    await choose(page, rowOf(page, /Claude Alpha/), "Claude Alpha", "Quota policy");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("switch", { name: "Use engine defaults" })).toBeChecked();
    await dialog.getByRole("switch", { name: "Use engine defaults" }).click();
    await dialog.getByRole("switch", { name: "PayG / unlimited" }).click();
    await expect(dialog.getByRole("switch", { name: "Warn agents" }).first()).toBeDisabled();
    await dialog.getByRole("button", { name: "Save quota policy" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Policy save unavailable");
    await expect(dialog.getByRole("switch", { name: "PayG / unlimited" })).toBeChecked();
    await dialog.getByRole("button", { name: "Save quota policy" }).click();
    await expect(dialog.getByRole("status")).toContainText("Quota policy saved");
    expect(override).toMatchObject({ unlimited: true });
    await dialog.getByRole("switch", { name: "Use engine defaults" }).click();
    await dialog.getByRole("button", { name: "Save quota policy" }).click();
    await expect.poll(() => override).toBeNull();
    await expect(dialog.getByRole("switch", { name: "PayG / unlimited" })).not.toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const { default: AxeBuilder } = await import("@axe-core/playwright");
    const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(axe.violations).toEqual([]);
  });
}

test("sets an account's quota reserve and marks it on the meters", async ({ page }) => {
  const kept = { ...account(4, "claude", "Claude Delta", 75), reserve_percent: 20, drain_ceiling_percent: 90,
    pool: { score: 95, used: 75, reserve_percent: 20, short: 75, weekly: 75, usable: true, emulation_blocked: false } };
  const writes = await fixtures(page, true, [kept as ReturnType<typeof account>]);
  await page.route("**/admin/accounts/*/quota-policy", async route => {
    const defaults = { unlimited: false, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false };
    await route.fulfill({ json: { status: "ok", data: { defaults, override: null, effective: defaults } } });
  });
  await page.goto("/admin/accounts?open=claude");
  const row = rowOf(page, /Claude Delta/);
  // Only the reserve puts it at its limit: the neutral word, not Cooldown, and the raw figure.
  await expect(row.getByText("Reserve", { exact: true })).toBeVisible();
  await expect(row.getByText("Cooldown", { exact: true })).toHaveCount(0);
  const ticks = row.getByTestId("usage-reserve-tick");
  await expect(ticks.first()).toHaveAttribute("style", /left: 80%/);
  await expect(row.getByLabel(/usage of Claude Delta: 75%.*20% reserved for your own use from 80%/).first()).toBeVisible();
  // An account without a reserve has no tick.
  await expect(rowOf(page, /Claude Alpha/).getByTestId("usage-reserve-tick")).toHaveCount(0);

  await choose(page, row, "Claude Delta", "Quota policy");
  const dialog = page.getByRole("dialog");
  const field = dialog.getByLabel("Reserve (% of quota)");
  await expect(field).toHaveValue("20");
  await expect(dialog.getByRole("button", { name: "Save reserve" })).toBeDisabled();
  await field.fill("60");
  await expect(dialog.getByText("A whole number from 0 to 50.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save reserve" })).toBeDisabled();
  await field.fill("30");
  await dialog.getByRole("button", { name: "Save reserve" }).click();
  await expect(dialog.getByRole("status")).toContainText("Reserve saved: 30%");
  expect(writes).toContainEqual({ method: "PATCH", path: "/admin/accounts/4", body: { reserve_percent: 30 } });
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
  expect(axe.violations).toEqual([]);
});

for (const engine of ["codex", "claude", "grok", "kimi"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`provider credential layout ${engine} ${theme}`, async ({ page }, testInfo) => {
      await fixtures(page);
      await page.setViewportSize({ width: theme === "dark" ? 320 : 1440, height: 900 });
      await page.addInitScript(value => localStorage.setItem("codex.theme", value), theme);
      await page.route("**/admin/auth/seed-command", async route => {
        const selected = route.request().postDataJSON().engine;
        await route.fulfill({ json: { status: "ok", data: { command: `echo fixture-${selected}`, expires_at: "2026-10-26T12:00:00Z" } } });
      });
      await page.goto("/admin/accounts");
      await page.getByRole("button", { name: "Add account", exact: true }).click();
      const dialog = page.getByRole("dialog");
      const label = engine === "codex" ? "Codex" : engine === "claude" ? "Claude" : engine === "grok" ? "Grok" : "Kimi Code";
      await dialog.getByRole("radio", { name: label, exact: true }).click();
      if (engine === "codex") await dialog.getByText("ChatGPT session", { exact: true }).click();
      await expect(dialog.getByLabel("Or choose a credentials file")).toBeVisible();
      await dialog.getByLabel("Or choose a credentials file").focus();
      await expect(dialog.getByLabel("Or choose a credentials file")).toBeFocused();
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const { default: AxeBuilder } = await import("@axe-core/playwright");
      expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
      await dialog.evaluate(el => { el.scrollTop = 0; });
      await page.screenshot({ path: testInfo.outputPath(`provider-${engine}-${theme}.png`), fullPage: true });
      await dialog.getByRole("tab", { name: "One-time command" }).click();
      await expect(dialog.getByRole("radiogroup", { name: "Engine", exact: true })).toHaveCount(1);
      await dialog.getByRole("button", { name: "Generate", exact: true }).click();
      await expect(dialog.getByText(`echo fixture-${engine}`, { exact: true })).toHaveText(`echo fixture-${engine}`);
      await dialog.getByRole("radio", { name: engine === "grok" ? "Claude" : "Grok", exact: true }).click();
      await expect(dialog.getByText(`echo fixture-${engine}`, { exact: true })).toHaveCount(0);
    });
  }
}

test("the distribution policy is chosen on cards and limited on one two-thumb slider", async ({ page }) => {
  await fixtures(page);
  let policy = { mode: "auto", strategy: "balanced", spread: "normal", spread_points: 20, soft_ceiling: 90, hard_ceiling: 96, min_dwell_minutes: 15, use_up_before_reset_hours: 24 };
  const posts: unknown[] = [];
  await page.route("**/admin/accounts/policy/claude", async (route) => {
    if (route.request().method() === "POST") {
      const changes = route.request().postDataJSON();
      posts.push(changes);
      policy = { ...policy, ...changes };
    }
    await route.fulfill({ json: { status: "ok", data: policy } });
  });
  await page.goto("/admin/accounts");
  // At a glance the saved policy is one row under the figures; the form opens in a sheet.
  await expect(page.getByTestId("policy-summary")).toHaveText("Saved policy: Automatic · Balanced · Band normal (20 points) · Dwell 15 min");
  await page.getByRole("button", { name: "Edit policy" }).click();
  const automatic = page.getByRole("radio", { name: /^Automatic/ });
  await expect(automatic).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radio", { name: /^Balanced/ })).toHaveAttribute("aria-checked", "true");
  // Balanced uses the band: no limits until a filling strategy is chosen.
  await expect(page.getByRole("slider")).toHaveCount(0);
  await page.getByRole("radio", { name: /^Expiring first/ }).click();
  await expect(page.getByRole("radio", { name: /^Balanced/ })).toHaveAttribute("aria-checked", "false");

  // D-19: the ceilings say what they do, and the fleet limit is one link away.
  const soft = page.getByRole("slider", { name: "Prefer below" });
  const hard = page.getByRole("slider", { name: "Use up to" });
  await expect(page.getByRole("dialog").getByRole("link", { name: "Usage limits" })).toHaveAttribute("href", "/admin/limits#quotas");
  // Reset-aware only: the use-up window before a weekly reset sits beside the ceilings.
  const useUp = page.getByLabel("Use up to the limit in the last N hours before a weekly reset");
  await expect(useUp).toHaveValue("24");
  await useUp.fill("12");
  await expect(soft).toHaveAttribute("aria-valuenow", "90");
  await expect(hard).toHaveAttribute("aria-valuetext", "96%");
  await soft.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
  await hard.focus();
  await page.keyboard.press("End");
  await expect(page.getByTestId("policy-limits")).toHaveText(/Prefer below\s*85%\s*Use up to\s*100%/);
  // Pushed to the end, the soft thumb stops one short of the hard one: the server allows 99 at most.
  await soft.focus();
  await page.keyboard.press("End");
  await expect(page.getByTestId("policy-limits")).toHaveText(/Prefer below\s*99%\s*Use up to\s*100%/);
  await page.keyboard.press("Home");
  // The pointer moves the thumbs too: drag the hard limit down from 100%.
  const box = (await hard.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  const dragged = Number(await hard.getAttribute("aria-valuenow"));
  expect(dragged).toBeLessThan(100);
  expect(dragged).toBeGreaterThan(50);
  expect(posts).toEqual([]);

  await page.getByRole("button", { name: "Save policy" }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({ mode: "auto", strategy: "reset_aware", min_dwell_minutes: 15, soft_ceiling: 50, hard_ceiling: dragged, use_up_before_reset_hours: 12 });
  await expect(page.getByTestId("policy-summary")).toContainText(`Prefer below 50 % · use up to ${dragged} % · Use up 12 h before reset`);

  // Manual hides strategy and limits and sends only the mode.
  await page.getByRole("radio", { name: /^Manual/ }).click();
  await expect(page.getByRole("radio", { name: /^Expiring first/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toEqual({ mode: "manual" });
});

test("auto-drain before the weekly reset is a Claude policy switch saved with the policy", async ({ page }) => {
  await fixtures(page);
  let policy = { mode: "auto", strategy: "reset_aware", spread: "normal", spread_points: 20, soft_ceiling: 95, hard_ceiling: 100, min_dwell_minutes: 15, auto_drain: true };
  const posts: unknown[] = [];
  await page.route("**/admin/accounts/policy/claude", async (route) => {
    if (route.request().method() === "POST") {
      const changes = route.request().postDataJSON();
      posts.push(changes);
      policy = { ...policy, ...changes };
    }
    await route.fulfill({ json: { status: "ok", data: policy } });
  });
  await page.goto("/admin/accounts");
  await expect(page.getByTestId("policy-summary")).toContainText("Auto-drain on");
  await page.getByRole("button", { name: "Edit policy" }).click();
  const toggle = page.getByRole("switch", { name: "Auto-drain before reset" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("Drains an account to 100 % in the 24 h before its weekly reset; Claude only.")).toBeVisible();
  await toggle.click();
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ mode: "auto", auto_drain: false });
  await expect(page.getByTestId("policy-summary")).toContainText("Auto-drain off");
});

test("auto-drain stored on under the Manual policy is called inactive, and its switch is off", async ({ page }) => {
  await fixtures(page);
  await page.route("**/admin/accounts/policy/claude", (route) =>
    route.fulfill({ json: { status: "ok", data: { mode: "manual", strategy: "reset_aware", spread: "normal", spread_points: 20, soft_ceiling: 95, hard_ceiling: 100, min_dwell_minutes: 15, auto_drain: true } } }));
  await page.goto("/admin/accounts");
  await expect(page.getByTestId("policy-summary")).toContainText("Auto-drain on (inactive under Manual)");
  await page.getByRole("button", { name: "Edit policy" }).click();
  await expect(page.getByRole("switch", { name: "Auto-drain before reset" })).toBeDisabled();
  await expect(page.getByText("It needs the automatic mode.")).toBeVisible();
});

for (const mobile of [false, true]) {
  test(`pausing sessions for a switch is its own choice and each scope says where it stands (${mobile ? "mobile" : "desktop"})`, async ({ page }, testInfo) => {
    if (mobile) await page.setViewportSize({ width: 320, height: 900 });
    await fixtures(page);
    let policy = { mode: "manual", strategy: "balanced", spread: "normal", spread_points: 20, soft_ceiling: 90, hard_ceiling: 96, min_dwell_minutes: 15, pause: "off", pause_after_seconds: 120, pause_hold_seconds: 90 };
    const posts: unknown[] = [];
    await page.route("**/admin/accounts/policy/claude", async (route) => {
      if (route.request().method() === "POST") {
        const changes = route.request().postDataJSON();
        posts.push(changes);
        policy = { ...policy, ...changes };
      }
      await route.fulfill({ json: { status: "ok", data: policy } });
    });
    const directive = (reason: string) => ({ account_id: 3, account_label: "Claude Gamma", binding_generation: 7, reason, requested_at: new Date(Date.now() - 4 * 60_000).toISOString() });
    const quiet = { pausable: true, blocked_by: [], round: null, last: null, retry_at: null };
    const scope = (host_id: number, host_fqdn: string, sessions: number, extra: Record<string, unknown>) => ({
      host_id, host_fqdn, scope_id: `scope-${host_id}`, account_id: 1, account_label: "Claude Alpha", binding_generation: 7, sessions, bound_at: reset, account_switch: null, pause: quiet, ...extra,
    });
    await page.route("**/admin/accounts/scopes?engine=claude", (route) =>
      route.fulfill({
        json: {
          status: "ok",
          data: [
            scope(1, "resting.test", 1, {}),
            scope(2, "pausing.test", 3, {
              account_switch: directive("policy"),
              pause: { ...quiet, round: { id: "r1", deadline: new Date(Date.now() + 60_000).toISOString(), ready_at: null, sessions: [{ session_id: "a", state: "paused", reported_at: reset }, { session_id: "b", state: "paused", reported_at: reset }, { session_id: "c", state: "requested", reported_at: null }] } },
            }),
            scope(3, "old-session.test", 3, { account_switch: directive("admin"), pause: { ...quiet, pausable: false, blocked_by: [{ session_id: "x", reason: "no_hooks" }] } }),
            scope(4, "straggler.test", 2, {
              account_switch: directive("agent"),
              pause: { ...quiet, last: { round: "r0", outcome: "deadline", at: reset, asked: 2, paused: 1, blocker: "y", detail: null }, retry_at: new Date(Date.now() + 5 * 60_000).toISOString() },
            }),
            // A server before pause rounds says nothing about pausing.
            scope(5, "plain.test", 1, { account_switch: directive("host"), pause: undefined }),
          ],
        },
      }),
    );
    await page.goto("/admin/accounts");
    await expect(page.getByTestId("policy-summary")).toHaveText(/^Saved policy: Manual · Pausing off$/);
    await page.getByRole("button", { name: "Edit policy" }).click();

    // Off: one switch, no durations, and nothing about pausing in the summary line.
    const toggle = page.getByRole("switch", { name: "Pause sessions for a switch" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(page.getByLabel("Hold a session at most (seconds)")).toHaveCount(0);
    await toggle.click();
    const wait = page.getByLabel("Wait for a natural gap first (seconds)");
    const hold = page.getByLabel("Hold a session at most (seconds)");
    await expect(wait).toHaveValue("120");
    await expect(hold).toHaveValue("90");
    await expect(page.getByText("or while the sessions are paused for it")).toBeVisible();
    // The bounds are the server's, said next to the field, and block the save.
    await hold.fill("10");
    await expect(page.getByText("Enter a whole number of seconds from 30 to 300.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save policy" })).toBeDisabled();
    await hold.fill("60");
    await wait.fill("30");
    await page.getByRole("button", { name: "Save policy" }).click();
    await expect.poll(() => posts.length).toBe(1);
    // Manual mode sends the pause choice too: an operator's own switch is paused for as well.
    expect(posts[0]).toEqual({ mode: "manual", pause: "on", pause_after_seconds: 30, pause_hold_seconds: 60 });
    await toggle.click();
    await page.getByRole("button", { name: "Save policy" }).click();
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[1]).toEqual({ mode: "manual", pause: "off" });
    // Saved, so the sheet closes without asking.
    await expect(page.getByRole("dialog").getByRole("button", { name: "Cancel" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const row = (host: string) => page.getByRole("row", { name: new RegExp(host.replace(".", "\\.")) });
    await expect(row("resting.test")).toContainText("None");
    await expect(row("resting.test").getByTestId("scope-pause-status")).toHaveCount(0);
    await expect(row("pausing.test")).toContainText("To Claude Gamma");
    // It applies itself: plain words, no warning badge (C1).
    await expect(row("pausing.test").getByTestId("scope-switch")).toHaveText("To Claude Gamma");
    await expect(row("pausing.test").locator(".bg-warning-muted")).toHaveCount(0);
    await expect(row("pausing.test").getByTestId("scope-pause-status")).toHaveText("Pausing sessions: 2 of 3 paused.");
    await expect(row("pausing.test")).not.toContainText("not applied yet");
    await expect(row("old-session.test").getByTestId("scope-pause-status")).toContainText("Cannot pause for this switch: 1 session of 3 was started before pausing was available");
    await expect(row("old-session.test")).toContainText("Requested by an admin");
    await expect(row("straggler.test").getByTestId("scope-pause-status")).toContainText("The last pause ran out of time with 1 of 2 sessions paused. Next attempt");
    await expect(row("plain.test")).toContainText("not applied yet");
    await expect(row("plain.test").getByTestId("scope-pause-status")).toHaveCount(0);

    // Nothing may force the page sideways at 320 px.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("button", { name: "Edit policy" }).click();
    await toggle.click();
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`accounts-pause-${mobile ? "mobile" : "desktop"}.png`), fullPage: true });
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await row("pausing.test").scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`accounts-pause-scopes-${mobile ? "mobile" : "desktop"}.png`), fullPage: true });
  });
}

// Quota pace payloads from the server's worked examples, relabelled to this spec's Claude accounts.
const PACE_LABELS = { Private: "Claude Alpha", Cod: "Claude Beta", Bay: "Claude Gamma", Spare: "Claude Spare" };
const pace = (kind: Parameters<typeof paceExample>[0], patch: (p: ReturnType<typeof paceExample>) => void = () => {}) => {
  const value = paceExample(kind, { labels: PACE_LABELS });
  patch(value);
  return value;
};
async function servePace(page: Page, answer: () => { status?: number; engines?: Record<string, unknown> }) {
  await page.route("**/admin/accounts/pace", (route) => {
    const { status = 200, engines = {} } = answer();
    return status === 200
      ? route.fulfill({ json: { status: "ok", data: { computed_at: "2026-11-28T12:00:00.000Z", engines } } })
      : route.fulfill({ status, json: { status: "error", message: "Pace cache unavailable" } });
  });
}
const spare = account(4, "claude", "Claude Spare", null);

test("quota pace: Room to spare names what expires, what is not counted and how it is calculated", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await fixtures(page, true, [spare]);
  await servePace(page, () => ({ engines: { claude: pace("room") } }));
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [390, "light"], [390, "dark"], [320, "light"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/admin/accounts?open=claude");
    const panel = page.locator("#pace-claude");
    await expect(panel.getByRole("heading", { name: "Claude quota pace", level: 2 })).toBeVisible();
    await expect(panel.getByText("Room to spare", { exact: true })).toBeVisible();
    // At a glance (no chart served here): the verdict and one row of figures, no headline fragment, no "Pace details".
    await expect(panel.getByTestId("pace-headline")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Pace details" })).toHaveCount(0);
    await expect(figure(panel, "pace-now")).toHaveText("0.67/h");
    await expect(figure(panel, "pace-waste")).toHaveText("52 points");
    await expect(figure(panel, "pace-dry")).toHaveText("No");
    await expect(figure(panel, "pace-room")).toHaveText("3 of 3 accounts");
    await expect(panel.getByRole("img", { name: "Current pace 0.67 points/h. 1.1–2.7 points/h uses what expires without emptying the pool." })).toBeVisible();
    // What expires is listed under its figure: a loss stays visible, not only in a tooltip.
    await expect(panel.getByTestId("pace-waste").getByRole("listitem")).toHaveText([/^4 points on Claude Beta at its reset/, /^48 points on Claude Gamma at its reset/]);
    await expect(panel.getByTestId("pace-waste").locator("time").first()).toHaveAttribute("datetime", "2026-12-01T12:00:00.000Z");
    await expect(panel.getByTestId("pace-excluded")).toHaveText("Claude Spare: no reading");
    // The figures' labels explain them: the basis and the server's sentence, the band's ends, the 5-hour room.
    const now = await paceTip(page, panel, "About the current pace");
    await expect(now.getByTestId("pace-sentence")).toHaveText(/^Room to spare: at 0\.67 points\/h \(last 24 h\) 52 points expire unused, 4 on Claude Beta in 3 d and 48 on Claude Gamma in 5 d\./);
    await expect(now).toContainText("0.67 points/h, measured over the last 24 h");
    await expect(now).toContainText("Last 60 min: 1.2 points/h with 2 running sessions, about 0.60 per agent");
    const target = await paceTip(page, panel, "About the target pace");
    await expect(target).toContainText("At least 1.1 points/h (+0.43, about 1 more agent running continuously) uses what expires");
    await expect(target).toContainText("up to 2.7 points/h (+2.0) never leaves the pool empty");
    const room = await paceTip(page, panel, "About room in the 5-hour window");
    await expect(room).toHaveText("5 h: Claude Beta 16 % has room; Claude Alpha and Claude Gamma have no 5-hour reading (not counted for right now).");
    // Low confidence is explained, the routing assumption holds (Expiring first), so no strategy note.
    const confidence = await paceTip(page, panel, "Low confidence: Claude quota pace");
    await expect(confidence.getByTestId("pace-confidence")).toContainText("judged on the counted accounts only");
    await expect(panel.getByTestId("pace-strategy-note")).toHaveCount(0);
    // Each counted account row carries the server's mark as one caption.
    // The server's mark per counted account: in the row's weekly tooltip and its detail row.
    await rowOf(page, /Claude Gamma/).getByRole("button", { name: /^Weekly usage of Claude Gamma/ }).focus();
    await expect(page.locator('[role=tooltip]:not([data-state="closed"])')).toContainText("Behind linear pace by 12 points · 48 points expire at reset");
    await expect(await details(page, "Claude Gamma")).toContainText("Behind linear pace by 12 points · 48 points expire at reset");
    await expect((await details(page, "Claude Alpha")).getByTestId("pace-mark")).toHaveText("On linear pace");
    await expect((await details(page, "Claude Spare")).getByTestId("pace-mark")).toHaveCount(0);
    // The assumptions are disclosed on demand.
    const how = panel.getByRole("button", { name: "How this is calculated" });
    await expect(how).toHaveAttribute("aria-expanded", "false");
    await how.click();
    await expect(page.getByText(/target of 95 %, the routing ceiling/)).toBeVisible();
    await expect(page.getByText(/whose quota expires first/).first()).toBeVisible();
    // Nothing scrolls the page sideways.
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const { default: AxeBuilder } = await import("@axe-core/playwright");
    expect((await new AxeBuilder({ page }).include("#pace-claude").analyze()).violations).toEqual([]);
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`accounts-pace-room-${width}-${scheme}.png`), fullPage: true });
  }
  expect(errors).toEqual([]);
});

test("quota pace: Tight is plain information stated as a fact, Too hot is a warning badge with its action (D-17)", async ({ page }) => {
  await fixtures(page);
  let answer = { engines: { claude: pace("tight") } };
  await servePace(page, () => answer);
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/accounts");
  const panel = page.locator("#pace-claude");
  const tight = panel.getByText("Tight", { exact: true });
  await expect(tight).toBeVisible();
  await expect(tight).not.toHaveClass(/warning/);
  // A fact under Tight, never an imperative (C-7).
  await expect(panel.getByTestId("pace-action")).toHaveText("The pool lasts with about 1-2 fewer agents.");
  await expect(page.getByRole("tab", { name: /Claude/ })).toContainText("Tight");
  answer = { engines: { claude: pace("hot") } };
  await emit("quota.pace.updated", { engine: "claude", verdict: "hot" });
  const hot = panel.getByText("Too hot", { exact: true });
  await expect(hot).toBeVisible();
  await expect(hot).toHaveClass(/warning/);
});

test("quota pace: Too hot names the dry spans, and a non-expiring-first policy says losses will be higher", async ({ page }) => {
  await fixtures(page);
  const line = "Use the weekly reset on Claude Beta now: it saves about 35 h without capacity.";
  await servePace(page, () => ({ engines: { claude: pace("hot", (p) => { p.strategy = "balanced"; p.assumes_expiring_first = true; Object.assign(p, { banked: { advice: {}, line } }); }) } }));
  await page.goto("/admin/accounts");
  const panel = page.locator("#pace-claude");
  await expect(panel.getByText("Too hot", { exact: true })).toBeVisible();
  // Too hot carries its action in the visible line, never in a tooltip (D-17).
  await expect(panel.getByTestId("pace-action")).toHaveText("Run about 1-2 fewer agents.");
  await expect(panel.getByTestId("pace-action")).toBeVisible();
  await expect(panel.getByTestId("pace-headline")).toHaveCount(0);
  await expect(figure(panel, "pace-dry").locator("time")).toHaveAttribute("datetime", "2026-12-01T04:51:25.714Z");
  // The policy caveat is one visible line.
  await expect(panel.getByTestId("pace-strategy-note")).toBeVisible();
  // The server's advice to spend a banked reset is the panel's call to action: visible, in warning tone (D-11).
  await expect(panel.getByTestId("pace-banked")).toBeVisible();
  await expect(panel.getByTestId("pace-banked")).toHaveText(`Banked reset: ${line}`);
  await expect(panel.getByTestId("pace-banked").locator(".text-warning")).toHaveText("Banked reset:");
  const now = await paceTip(page, panel, "About the current pace");
  await expect(now.getByTestId("pace-sentence")).toHaveText("Too hot: at 3.5 points/h the pool runs dry in 2 d 17 h, until Claude Beta resets 7 h later. Stay below 2.7 points/h (-0.82, about 1-2 fewer agents).");
  const target = await paceTip(page, panel, "About the target pace");
  await expect(target).toContainText("1.1 points/h, already reached at the current pace");
  await expect(target).toContainText("stay below 2.7 points/h (−0.82)");
  // The agents range is the server sentence's alone; the band adds no second figure.
  await expect(target).not.toContainText("agent");
  await page.keyboard.press("Escape");
  // The empty spans are listed under their figure, visible.
  await expect(panel.getByTestId("pace-dry").getByRole("listitem")).toHaveCount(2);
  await expect(panel.getByTestId("pace-dry").getByRole("listitem").first().locator("time").first()).toHaveAttribute("datetime", "2026-12-01T04:51:25.714Z");
  await expect(figure(panel, "pace-waste")).toHaveText("Nothing");
  await expect(panel.getByRole("button", { name: /^Low confidence/ })).toHaveCount(0);
  const note = panel.getByTestId("pace-strategy-note");
  await expect(note).toContainText("the Claude policy is Balanced, so real losses are higher.");
  // The note's link opens the policy sheet, also a second time.
  for (let i = 0; i < 2; i++) {
    await note.getByRole("link", { name: "Change the distribution policy" }).click();
    const sheet = page.getByRole("dialog", { name: "Claude distribution policy" });
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(page).not.toHaveURL(/#account-policy$/);
  }
});

test("quota pace: Unknown names what is missing and shows nothing as zero", async ({ page }) => {
  await fixtures(page, true, [spare]);
  await servePace(page, () => ({ engines: { claude: pace("unknown") } }));
  await page.goto("/admin/accounts?open=claude");
  const panel = page.locator("#pace-claude");
  await expect(panel.getByText("Usage unavailable", { exact: true })).toBeVisible();
  // No band and no number without a reading: dashes, never zero.
  await expect(panel.getByTestId("pace-band")).toHaveCount(0);
  await expect(panel.getByTestId("pace-facts").getByTestId("figure-value")).toHaveText(["—", "—", "—", "—"]);
  await expect(panel.getByTestId("pace-now").getByTestId("figure-sub")).toHaveText("Unavailable");
  const now = await paceTip(page, panel, "About the current pace");
  await expect(now.getByTestId("pace-sentence")).toHaveText("Usage unavailable: no account is counted (Claude Spare: no reading).");
  await page.keyboard.press("Escape");
  await expect(panel.getByTestId("pace-excluded")).toHaveText("Claude Spare: no reading");
  await expect((await details(page, "Claude Spare")).getByTestId("pace-mark")).toHaveCount(0);
});

test("quota pace: an aged reading is a lower bound with its report time", async ({ page }) => {
  // Hand-derived from the room example: Claude Alpha last reported two hours before the computation.
  await fixtures(page);
  await servePace(page, () => ({ engines: { claude: pace("room", (p) => {
    p.excluded = [];
    p.accounts[0].long.freshness = "aged";
    p.accounts[0].long.observed_at = "2026-11-28T10:00:00.000Z";
    p.accounts[0].mark_text = "On linear pace · reported 2 h ago";
  }) } }));
  await page.goto("/admin/accounts?open=claude");
  const aged = page.getByTestId("pace-aged");
  await expect(aged).toHaveText(/^Claude Alpha ≥86 %, .+ \(a lower bound: usage only grows until a reset\)$/);
  await expect(aged.locator("time")).toHaveAttribute("datetime", "2026-11-28T10:00:00.000Z");
  await expect((await details(page, "Claude Alpha")).getByTestId("pace-mark")).toHaveText("On linear pace · reported 2 h ago");
  await expect(page.getByTestId("pace-excluded")).toHaveCount(0);
});

test("quota pace: a failed load offers Retry, keeps the last result as stale and announces only verdict changes", async ({ page }) => {
  await fixtures(page);
  let answer: { status?: number; engines?: Record<string, unknown> } = { status: 503 };
  await servePace(page, () => answer);
  // Until Retry is clicked every read fails. The live stream's resync invalidation waits for the
  // in-flight read and runs right after it fails; it must not load the answer and take the Retry
  // button away before the click lands.
  await page.addInitScript(() => document.addEventListener("click", (event) => {
    if ((event.target as Element | null)?.closest("[role=alert]")?.textContent?.includes("Could not load quota pace")) (window as { paceRetried?: boolean }).paceRetried = true;
  }, true));
  await page.route("**/admin/accounts/pace", async (route) => {
    const retried = await page.evaluate(() => (window as { paceRetried?: boolean }).paceRetried === true).catch(() => false);
    if (retried) return route.fallback();
    return route.fulfill({ status: 503, json: { status: "error", message: "Pace cache unavailable" } });
  });
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/accounts");
  // Nothing loaded yet: the region says what failed and offers Retry (the client retries once first).
  const failed = page.getByRole("alert").filter({ hasText: "Could not load quota pace" });
  await expect(failed).toBeVisible({ timeout: 10_000 });
  answer = { engines: { claude: pace("room") } };
  await failed.getByRole("button", { name: "Retry" }).click();
  const panel = page.locator("#pace-claude");
  await expect(panel.getByText("Room to spare", { exact: true })).toBeVisible();
  const live = page.locator("[aria-live=polite]").filter({ hasText: /quota pace/ });
  await expect(live).toHaveCount(0);
  // A refresh with the same verdict says nothing; a changed verdict is announced once.
  await emit("quota.pace.updated", { engine: "claude", verdict: "room" });
  answer = { engines: { claude: pace("hot") } };
  await emit("quota.pace.updated", { engine: "claude", verdict: "hot" });
  await expect(panel.getByText("Too hot", { exact: true })).toBeVisible();
  await expect(page.getByText("Claude quota pace is now Too hot.")).toHaveCount(1);
  // The next refresh fails: the last result stays, labelled stale, with its own Retry.
  answer = { status: 503 };
  await emit("quota.pace.updated", { engine: "claude", verdict: "hot" });
  const stale = page.getByTestId("pace-stale");
  await expect(stale).toContainText("Could not load quota pace, showing the last result; it may be stale.", { timeout: 10_000 });
  // Polite and muted with the info glyph, never an amber alert: the next refresh repairs it (C-8).
  await expect(stale).toHaveAttribute("role", "status");
  await expect(stale).toHaveClass(/text-muted-foreground/);
  await expect(stale.locator('svg[data-glyph="info"]')).toHaveCount(1);
  await expect(panel.getByText("Stale", { exact: true })).toBeVisible();
  await expect((await paceTip(page, panel, "About the current pace")).getByTestId("pace-sentence")).toContainText("Too hot: at 3.5 points/h");
  await page.keyboard.press("Escape");
  answer = { engines: { claude: pace("hot") } };
  await stale.getByRole("button", { name: "Retry quota pace" }).click();
  await expect(page.getByTestId("pace-stale")).toHaveCount(0);
  await expect(panel.getByText("Stale", { exact: true })).toHaveCount(0);
});

for (const covered of [true, false]) test(`a full window says At limit and when it comes back, in danger only when no account covers it (covered: ${covered})`, async ({ page }) => {
  const soon = new Date(Date.now() + (2 * 60 + 53) * 60_000).toISOString();
  const row = account(20, "codex", "ChatGPT Full", 100);
  const full = { ...row, usage: { ...row.usage, short_resets_at: soon, weekly_used_percent: 40, weekly_resets_at: new Date(Date.now() + 3 * 86_400_000).toISOString() } };
  // Covered: another Codex account has room, so the pool works on; alone, nothing takes over.
  await fixtures(page, true, covered ? [full, account(21, "codex", "ChatGPT Room", 10)] : [full]);
  await page.goto("/admin/accounts?engine=codex");
  const limit = rowOf(page, /ChatGPT Full/).getByTestId("usage-limit").first();
  await expect(limit).toHaveText(/^At limit · back in 2 hours 5[23] minutes$/);
  if (covered) await expect(limit).not.toHaveClass(/text-destructive/);
  else await expect(limit).toHaveClass(/text-destructive/);
});

test("usage cells: the percent never straddles the fill, both windows start on one line, and large text stacks them (C-8, C-9)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await fixtures(page);
  await page.goto("/admin/accounts?open=claude");
  for (const name of [/Claude Alpha/, /Claude Beta/]) {
    const row = rowOf(page, name);
    const figures = row.getByTestId("usage-figure");
    await expect(figures).toHaveCount(2);
    for (const figure of await figures.all()) {
      // Inside the fill or wholly past its end: the figure's box never crosses the fill's edge.
      const crosses = await figure.evaluate((el) => {
        const fill = el.previousElementSibling!.getBoundingClientRect();
        const text = el.getBoundingClientRect();
        return el.getAttribute("data-inside") === "true" ? text.right > fill.right + 0.5 : text.left < fill.right - 0.5;
      });
      expect(crosses).toBe(false);
    }
    const tops = await row.getByTestId("usage-window").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(tops).toHaveLength(2);
    expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThanOrEqual(1);
  }
  // 320 px at 200 % text: the window words stay whole and the meters stack instead.
  await page.setViewportSize({ width: 320, height: 844 });
  await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
  const windows = rowOf(page, /Claude Alpha/).getByTestId("usage-window");
  await expect(windows).toHaveText(["5-hour", "Weekly"]);
  for (const word of await windows.all()) {
    const lines = await word.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines).toBe(1);
  }
  const [first, second] = await windows.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
  expect(second!).toBeGreaterThan(first! + 10);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
