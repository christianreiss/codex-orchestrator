import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { ownerStream } from "./owner-stream";
import { ENGINE_META, ENGINES, type Engine } from "../src/lib/constants/engines";
import type { ProviderAccount } from "../src/lib/api/accounts";

const now = new Date().toISOString();
const reset = new Date(Date.now() + 86400_000).toISOString();
function account(id: number, engine: ProviderAccount["engine"], label: string, changes: Partial<ProviderAccount["usage"]> = {}): ProviderAccount {
  return { id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null,
    verification_checked_at: now, generation: 1, sessions: [], usage: {
      supported: true, stale: false, fetched_at: now, short_used_percent: null, short_resets_at: null,
      weekly_used_percent: null, weekly_resets_at: null, ...changes,
    } };
}
function providers() {
  const accounts = [
    account(2, "codex", "ChatGPT", { weekly_used_percent: 15, weekly_limit_seconds: 604800 }),
    account(1, "claude", "Claude", { short_used_percent: 0, short_limit_seconds: 18000, weekly_used_percent: 24, weekly_limit_seconds: 604800, stale: true }),
    account(7, "grok", "Grok account", { current_window: { used_percent: 87, period: "weekly", starts_at: null, resets_at: reset, shared: true } }),
    account(8, "kimi", "Kimi account", { windows: [{ kind: "five_hour", used_percent: 0, resets_at: reset }, { kind: "weekly", used_percent: 12, resets_at: reset }, { kind: "month_total", used_percent: 24, resets_at: reset }, { kind: "month_code", used_percent: 18, resets_at: reset }] }),
  ];
  accounts[0].plan = { name: 'Pro', source: 'chatgpt_usage', observed_at: now, stale: false };
  accounts[1].plan = { name: 'Max 20×', source: 'claude_login', observed_at: now, stale: true };
  accounts[2].plan = { name: 'SuperGrok Heavy', source: 'grok_settings', observed_at: now, stale: false };
  accounts[3].plan = { name: 'Kimi subscription', source: 'kimi_userinfo', observed_at: now, stale: false };
  return accounts;
}
async function fixtures(page: Page, accounts: ProviderAccount[], options: { wait?: Promise<void>; fail?: boolean; disabled?: Engine[]; engineWait?: Promise<void>; unknownState?: boolean; engineFail?: boolean; updates?: boolean; capabilities?: string[]; runner?: unknown; seen?: string[]; setup?: Record<string, unknown> } = {}) {
  let emit: ((data: string) => void) | undefined;
  if (options.updates) await page.routeWebSocket("**/dashboard-usage-ws", socket => {
    ownerStream(socket);
    emit = data => socket.send(data);
  });
  await page.route("**/admin/**", async route => {
    if (!["fetch", "xhr"].includes(route.request().resourceType())) return route.continue();
    const path = new URL(route.request().url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    let data: unknown = {};
    options.seen?.push(path);
    if (path === "/admin/auth/status") data = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: options.capabilities ?? ["settings.read", "auth.read_metadata"] };
    else if (path === "/admin/setup/status") data = { setup_complete: true, next_actions: [], checks: [], wizard: { completed_at: now }, ...options.setup };
    else if (path === "/admin/ws/info") data = options.updates ? { enabled: true, url: "ws://127.0.0.1:4173/dashboard-usage-ws" } : { enabled: false };
    else if (path === "/admin/theme") data = { theme: "auto" };
    else if (path === "/admin/overview") data = { totals: { hosts: 3 }, last_refresh: now, versions: {},
      version_distribution: { codex: [], claude: [], grok: [], engine_counts: { codex: 1, claude: 1, grok: 1, kimi: 1 }, install: { both: 0, codex_only: 1, claude_only: 1, neither: 1 } } };
    else if (path === "/admin/runner") data = { runner: options.runner !== undefined ? options.runner : { configured: false, ready: false, detail: "Not configured" } };
    else if (path === "/admin/engines/state") {
      if (options.engineWait) await options.engineWait;
      if (options.engineFail) return route.fulfill({ status: 503, json: { status: "error", error: { message: "Engine state unavailable" } } });
      data = options.unknownState ? {} : { engines: ENGINES.map(engine => ({ engine, enabled: !options.disabled?.includes(engine) })) };
    }
    else if (path === "/admin/accounts") {
      if (options.wait) await options.wait;
      if (options.fail) return route.fulfill({ status: 503, json: { status: "error", error: { message: "Account service unavailable" } } });
      data = { accounts };
    }
    await route.fulfill({ json: { status: "ok", data } });
  });
  return async () => {
    await expect.poll(() => Boolean(emit)).toBe(true);
    emit!(JSON.stringify({ type: "engine.state.changed", payload: {} }));
  };
}

const USAGE = "Usage by engine";
const quota = (page: Page) => page.getByRole("list", { name: USAGE });
const engineRow = (page: Page, engine: Engine) => quota(page).locator(`[data-testid=engine-quota][data-engine="${engine}"]`);
const accountsFigure = (page: Page) => page.getByTestId("health-accounts").getByTestId("figure");

test("four engines share one quota list in light/dark desktop, tablet and mobile layouts", async ({ page }, info) => {
  test.setTimeout(90_000);
  await fixtures(page, providers());
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [1000, "light"], [768, "light"], [390, "light"], [390, "dark"], [320, "light"]] as const) {
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/admin/dashboard");
    await expect(quota(page).getByTestId("engine-quota")).toHaveCount(4);
    // One row per engine in fleet order; per-account plans and labels live on Accounts.
    expect(await quota(page).getByTestId("engine-quota").evaluateAll(rows => rows.map(row => row.getAttribute("data-engine")))).toEqual(["codex", "claude", "grok", "kimi"]);
    await expect(quota(page)).not.toContainText("Max 20×");
    // Codex reports only its weekly window: one bar, never a 0 % stand-in for the missing one.
    await expect(engineRow(page, "codex").getByRole("meter")).toHaveCount(1);
    await expect(engineRow(page, "codex")).not.toContainText("Short window");
    await expect(engineRow(page, "claude").getByRole("meter", { name: "Claude 5-hour" })).toHaveAttribute("aria-valuenow", "0");
    // Claude's reading is the last known one: the row says how old it is; Codex's fresh one says nothing.
    await expect(engineRow(page, "claude").getByTestId("engine-stale")).toContainText("Last known, read");
    await expect(engineRow(page, "codex").getByTestId("engine-stale")).toHaveCount(0);
    await expect(engineRow(page, "grok").getByRole("meter", { name: "Grok Weekly" })).toHaveAttribute("aria-valuenow", "87");
    // One Grok account at 87 %: no account of the engine has room, so the row says so in words.
    await expect(engineRow(page, "grok")).toContainText("Near quota");
    await expect(engineRow(page, "grok").getByTestId("engine-reset").locator(`time[datetime='${reset}']`)).toHaveCount(1);
    await expect(engineRow(page, "grok").getByTestId("engine-reset")).toContainText("Next reset");
    // Kimi's four windows: two bars, the monthly ones in one caption, so the row keeps its height.
    await expect(engineRow(page, "kimi").getByRole("meter")).toHaveCount(2);
    await expect(engineRow(page, "kimi").getByRole("meter", { name: "Kimi Code 5-hour" })).toHaveAttribute("aria-valuenow", "0");
    await expect(engineRow(page, "kimi").getByTestId("extra-windows")).toHaveText("Monthly 24% · code 18%");
    // One compact list: every meter has the same height and the page never scrolls sideways.
    const heights = await quota(page).getByRole("meter").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
    expect(new Set(heights).size).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // The figures wrap: the list never scrolls sideways either, so no figure (Pace) is cut off.
    expect(await quota(page).evaluate(list => list.scrollWidth <= list.clientWidth)).toBe(true);
    const findings = await new AxeBuilder({ page }).include("section#usage").include("[data-testid=fleet-health]").analyze();
    expect(findings.violations.filter(v => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
    await page.locator("section#usage").screenshot({ path: info.outputPath(`providers-${width}-${scheme}.png`) });
  }
  expect(errors).toEqual([]);
});

test("ChatGPT renders a supplied five-hour zero reading and the engine links to its Accounts tab", async ({ page }) => {
  const accounts = providers();
  Object.assign(accounts[0].usage, { short_used_percent: 0, short_limit_seconds: 18000, short_resets_at: reset });
  await fixtures(page, accounts);
  await page.goto("/admin/dashboard");
  const row = engineRow(page, "codex");
  await expect(row.getByRole("meter", { name: "Codex 5-hour" })).toHaveAttribute("aria-valuenow", "0");
  await expect(row.getByRole("meter")).toHaveCount(2);
  // No weekly reset is known, so the next reset is the 5-hour one. With one account its name says nothing new.
  await expect(row.getByTestId("reset-account")).toHaveText("5-hour window");
  await row.getByRole("link", { name: "Codex", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/admin\/accounts\?engine=codex$/);
});

test("several accounts name the fullest one, and the whole row opens them", async ({ page }) => {
  await fixtures(page, [
    account(2, "codex", "Build", { weekly_used_percent: 20, weekly_limit_seconds: 604800, weekly_resets_at: reset }),
    account(3, "codex", "ChatGPT · Engineering", { weekly_used_percent: 95, weekly_limit_seconds: 604800 }),
    account(4, "codex", "Spare", { fetched_at: null }),
  ]);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/admin/dashboard");
    const row = engineRow(page, "codex");
    await expect(row.getByRole("meter", { name: "Codex Weekly" })).toHaveAttribute("aria-valuenow", "58");
    // The average alone would hide that one account is nearly full; the one not read is missing from it, never 0 %.
    await expect(row.getByTestId("usage-coverage").locator(":scope > span")).toHaveText(["average of 2 of 3", "highest 95% (ChatGPT · Engineering)"]);
    await expect(row.getByTestId("reset-account")).toHaveText("Build only");
    // The small print is part of the row: a click on it opens the accounts like a click beside it.
    await row.getByText("average of 2 of 3", { exact: true }).click({ force: true });
    await expect(page).toHaveURL(/\/admin\/accounts\?engine=codex$/);
  }
});

test("a Grok window without a reset does not invent a day count", async ({ page }) => {
  const accounts = providers();
  accounts[2].usage.current_window = { used_percent: 10, period: "weekly", starts_at: null, resets_at: null, shared: false };
  await fixtures(page, accounts);
  await page.goto("/admin/dashboard");
  const row = engineRow(page, "grok");
  await expect(row.getByRole("meter", { name: "Grok Weekly" })).toHaveAttribute("aria-valuenow", "10");
  await expect(row.getByTestId("engine-reset").getByLabel("No reset time known")).toBeVisible();
  await expect(row).not.toContainText("in 0");
});

test("a sub-day Grok reset stays in hours", async ({ page }) => {
  const accounts = providers();
  const soon = new Date(Date.now() + 3 * 3_600_000).toISOString();
  accounts[2].usage.current_window = { used_percent: 10, period: "weekly", starts_at: null, resets_at: soon, shared: true };
  await fixtures(page, accounts);
  await page.goto("/admin/dashboard");
  await expect(engineRow(page, "grok").locator(`time[datetime='${soon}']`)).toHaveText(/^in [23] h( \d+ min)?$/);
});

test("unknown, unavailable and login-required accounts never show zero quota", async ({ page }) => {
  const accounts = providers();
  accounts[0].usage = { ...account(2, "codex", "ChatGPT").usage, fetched_at: null };
  accounts[1].usage = { ...accounts[1].usage, supported: false, short_used_percent: null, weekly_used_percent: null };
  accounts[2].usage = { ...accounts[2].usage, fetched_at: null, checked_at: now, current_window: null };
  accounts[2].refresh_state = "login_required";
  delete accounts[0].plan; // older-server compatibility
  accounts[3].usage = { ...accounts[3].usage, windows: [], fetched_at: null, checked_at: null };
  await fixtures(page, accounts);
  await page.goto("/admin/dashboard");
  await expect(quota(page).getByTestId("engine-quota")).toHaveCount(4);
  await expect(quota(page).getByRole("meter")).toHaveCount(0);
  await expect(engineRow(page, "codex").getByTestId("engine-short").getByTestId("figure-value")).toHaveText("No reading yet");
  await expect(engineRow(page, "claude").getByTestId("engine-short").getByTestId("figure-value")).toHaveText("Quota not reported");
  // A login that needs a sign-in still counts as usable (the Accounts rule); it has no reading, never 0 %.
  await expect(engineRow(page, "grok").getByTestId("engine-short").getByTestId("figure-value")).toHaveText("No reading yet");
  await expect(engineRow(page, "grok").getByTestId("engine-logins")).toContainText("1 sign-in needs attention");
  await expect(engineRow(page, "kimi").getByTestId("engine-short").getByTestId("figure-value")).toHaveText("No reading yet");
  await expect(quota(page)).not.toContainText("0%");
});

test("loading shows a placeholder and an account error cannot silently switch to another source", async ({ page }) => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await fixtures(page, providers(), { wait, fail: true });
  await page.goto("/admin/dashboard");
  await expect(page.locator("section#usage").getByRole("status", { name: "Loading" })).toBeVisible();
  release();
  const usage = page.locator("section#usage");
  await expect(usage.getByText("Could not load provider accounts", { exact: false })).toBeVisible({ timeout: 20_000 });
  await expect(usage.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(usage.getByRole("meter")).toHaveCount(0);
  // The fleet strip shows "—" instead of counting 0 accounts, and leaves the failure to Usage by engine.
  await expect(page.getByTestId("fleet-problem-accounts")).toHaveCount(0);
  await expect(accountsFigure(page)).toHaveText(/^—/);
});

test("a today marker places each bar against its quota period and never guesses", async ({ page }, info) => {
  const accounts = providers();
  const day = 86400_000;
  Object.assign(accounts[0].usage, { weekly_resets_at: new Date(Date.now() + 3.5 * day).toISOString() });
  accounts[2].usage.current_window = { used_percent: 87, period: "weekly", starts_at: new Date(Date.now() - day).toISOString(), resets_at: new Date(Date.now() + 3 * day).toISOString(), shared: true };
  await fixtures(page, accounts);
  await page.goto("/admin/dashboard");
  const markerLeft = async (engine: Engine) =>
    parseFloat(await engineRow(page, engine).getByTestId("elapsed-marker").evaluate(node => (node as HTMLElement).style.left));
  expect(await markerLeft("codex")).toBeCloseTo(50, 0);
  expect(await markerLeft("grok")).toBeCloseTo(25, 0);
  await expect(engineRow(page, "codex").getByTestId("elapsed-marker")).toHaveAttribute("title", "50% of the period elapsed");
  await expect(engineRow(page, "codex").getByRole("meter")).toHaveAttribute("aria-valuetext", "15% used, 50% of the period elapsed");
  // Claude reports no reset time: its bars keep their plain reading and carry no marker.
  const claude = engineRow(page, "claude");
  await expect(claude.getByTestId("elapsed-marker")).toHaveCount(0);
  await expect(claude.getByRole("meter", { name: "Claude Weekly" })).toHaveAttribute("aria-valuetext", "24% used");
  const findings = await new AxeBuilder({ page }).include("section#usage").analyze();
  expect(findings.violations.filter(v => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.locator("section#usage").screenshot({ path: info.outputPath(`marker-${scheme}.png`) });
  }
});

test("a passed reset removes the marker instead of pinning it at the end", async ({ page }) => {
  const accounts = providers();
  Object.assign(accounts[0].usage, { weekly_resets_at: new Date(Date.now() - 60_000).toISOString() });
  await fixtures(page, accounts);
  await page.goto("/admin/dashboard");
  // The pool scores a window whose reset has passed as unknown (the Accounts rule): no bar, no pinned marker, never 0 %.
  await expect(engineRow(page, "codex").getByTestId("engine-short").getByTestId("figure-value")).toHaveText("Not read since its reset");
  await expect(engineRow(page, "codex").getByRole("meter")).toHaveCount(0);
  await expect(engineRow(page, "codex").getByTestId("elapsed-marker")).toHaveCount(0);
});


for (const engine of ENGINES) test(`disabled ${engine} is absent from every Overview section and the account count`, async ({ page }, info) => {
  if (engine === "grok") {
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.emulateMedia({ colorScheme: "light" });
  }
  const accounts = providers();
  const disabled = accounts.find(account => account.engine === engine)!;
  disabled.state = "paused"; // A retained suspended account must not inflate the operational warning count.
  await fixtures(page, accounts, { disabled: [engine] });
  await page.goto("/admin/dashboard");
  await expect(quota(page).getByTestId("engine-quota")).toHaveCount(3);
  await expect(engineRow(page, engine)).toHaveCount(0);
  await expect(accountsFigure(page)).toHaveText("3 of 3");
  await expect(page.getByRole("link", { name: "All accounts", exact: true })).toHaveAttribute("href", "/admin/accounts");
  // What hosts have installed is a fact of the Engines page; the Overview names no engine outside Usage.
  await expect(page.getByTestId("engine-installs")).toHaveCount(0);
  await expect(page.getByRole("main").getByText(ENGINE_META[engine].label, { exact: true })).toHaveCount(0);
  // The credential check names the service only (D-9): no engine lines to filter.
  await expect(page.getByRole("list", { name: "Credential check by engine" })).toHaveCount(0);
  if (engine === "grok") {
    await page.locator("section#fleet").screenshot({ path: info.outputPath("disabled-grok-fleet-390-light.png") });
    const a11y = await new AxeBuilder({ page }).include("section#fleet").include("section#usage").analyze();
    await info.attach("disabled-grok-a11y", { body: JSON.stringify(a11y, null, 2), contentType: "application/json" });
    expect(a11y.violations.filter(v => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
    await info.attach("disabled-grok-fleet-accessibility", { body: await page.locator("section#fleet").ariaSnapshot(), contentType: "text/plain" });
  }
});

test("late engine state filters retained Grok accounts and live re-enable restores every section", async ({ page }) => {
  let release!: () => void;
  const options = { disabled: ["grok"] as Engine[], engineWait: new Promise<void>(resolve => { release = resolve; }), updates: true };
  const emit = await fixtures(page, providers(), options);
  await page.goto("/admin/dashboard");
  // Loading engine state is unknown, so account data is preserved until the authoritative answer arrives.
  await expect(quota(page).getByTestId("engine-quota")).toHaveCount(4);
  release();
  await expect(quota(page).getByTestId("engine-quota")).toHaveCount(3);
  await expect(engineRow(page, "grok")).toHaveCount(0);
  for (const enabled of [true, false]) {
    options.disabled = enabled ? [] : ["grok"];
    await emit();
    await expect(quota(page).getByTestId("engine-quota")).toHaveCount(enabled ? 4 : 3);
    await expect(accountsFigure(page)).toHaveText(enabled ? "4 of 4" : "3 of 3");
  }
});

for (const engineFail of [false, true]) test(`unknown engine state (HTTP error: ${engineFail}) preserves accounts until confirmed refresh`, async ({ page }) => {
  const options = { unknownState: true, engineFail, disabled: ["grok"] as Engine[] };
  await fixtures(page, providers(), options);
  await page.goto("/admin/dashboard");
  await expect(quota(page).getByTestId("engine-quota")).toHaveCount(4);
  await expect(page.getByTestId("health-accounts")).toContainText("Stored accounts usable");
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled({ timeout: 20_000 });
  options.unknownState = false;
  options.engineFail = false;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(quota(page).getByTestId("engine-quota")).toHaveCount(3);
});

test("all engines disabled has one management path and no operational rows", async ({ page }, info) => {
  await fixtures(page, providers(), { disabled: [...ENGINES] });
  await page.goto("/admin/dashboard");
  // No figure, never 0: a word says there is nothing to count.
  await expect(page.getByTestId("health-accounts").getByTestId("state-word")).toHaveText("No accounts");
  await expect(accountsFigure(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "All engines are off" })).toHaveCount(1);
  const section = page.locator("section#usage");
  await expect(section.getByRole("heading", { name: "All engines are off" })).toBeVisible();
  await expect(page.getByRole("main").getByRole("table")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Run credential check|More for the .* credential check/ })).toHaveCount(0);
  await expect(section.getByRole("link", { name: "Configure engines", exact: true })).toHaveAttribute("href", "/admin/engines");
  await section.screenshot({ path: info.outputPath("all-disabled.png") });
  await info.attach("all-disabled-accessibility", { body: await section.ariaSnapshot(), contentType: "text/plain" });
});

test("the fleet strip asks only for what the operator may read", async ({ page }) => {
  const seen: string[] = [];
  await fixtures(page, providers(), { seen });
  await page.goto("/admin/dashboard");
  await expect(accountsFigure(page)).toHaveText("4 of 4");
  // No `hosts.read`, `agent_portal.read` or `admin.read`: those cells are absent and their lists are not requested (a 403 on a real server).
  for (const cell of ["health-hosts", "health-agents", "health-runner"]) await expect(page.getByTestId(cell)).toHaveCount(0);
  await expect(page.getByTestId("fleet-health").locator(":scope > div")).toHaveCount(1);
  expect(seen.filter((path) => path === "/admin/hosts" || path === "/admin/agent-sessions")).toEqual([]);
});

test("a runner that cannot verify is named by its consequence, coloured by what it is, and never shown as a figure", async ({ page }) => {
  // settings.manage: an operator who can fix the runner gets its colour and its Needs-you row (D-8).
  const capabilities = ["settings.read", "settings.manage", "auth.read_metadata", "admin.read"];
  const options: { capabilities: string[]; runner: unknown } = { capabilities, runner: { configured: false, ready: false, url: null, detail: "AUTH_RUNNER_URL is not set" } };
  await fixtures(page, providers(), options);
  // The credential check is one Fleet figure: its word, and under it the consequence while it cannot check.
  const cell = page.getByTestId("health-runner");

  // Not configured is how the installation is set up: a warning, in words, with the consequence. Needs you stays calm.
  await page.goto("/admin/dashboard");
  await expect(cell.getByTestId("state-word")).toHaveText("Not configured");
  await expect(cell.getByTestId("figure")).toHaveCount(0);
  await expect(cell.getByTestId("state-word")).toHaveClass(/text-warning/);
  await expect(cell).toContainText("Not configured");
  await expect(cell).toContainText("New credentials cannot be stored; credentials already checked keep serving. AUTH_RUNNER_URL is not set.");
  await expect(cell.locator(".text-destructive, .bg-destructive")).toHaveCount(0);
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", level: 2 }) })).not.toContainText("credential check");
  const needsRunner = page.getByRole("list", { name: "Needs you" }).getByRole("link", { name: /credential check/ });

  // Configured but unable to run is a failure, under one word in the figure; it blocks every new
  // credential until someone fixes the configuration, so Needs you names it once.
  options.runner = { configured: true, ready: false, url: "http://runner/verify", detail: "AUTH_RUNNER_SHARED_SECRET missing" };
  await page.reload();
  await expect(cell.getByTestId("state-word")).toHaveText("Unavailable");
  await expect(cell.getByTestId("state-word")).toHaveClass(/text-destructive/);
  await expect(cell).toContainText("Unavailable");
  await expect(cell).toContainText("AUTH_RUNNER_SHARED_SECRET missing");
  await expect(needsRunner).toHaveText("The credential check cannot run: new credentials cannot be stored");
  await expect(needsRunner).toHaveAttribute("data-tone", "danger");

  // No runner status is unknown: neither "Not configured" nor a count.
  options.runner = null;
  await page.reload();
  await expect(cell.getByTestId("state-word")).toHaveText("No status reported");
  await expect(cell).not.toContainText("Not configured");
  await expect(cell.getByTestId("runner-detail")).toHaveCount(0);

  // Ready: one plain word, no consequence line. An engine's failed check is not shown here and is no
  // Needs-you row of its own: it fails its account's sign-in, which Accounts shows and repairs (D-9).
  const checked = new Date(Date.now() - 15 * 60_000).toISOString();
  const ok = { state: "ok", last_check: checked, last_ok: checked };
  options.runner = { configured: true, ready: true, url: "http://runner/verify", detail: "configured", engines: {
    codex: ok, claude: ok, grok: ok, kimi: { state: "fail", last_check: checked, last_error: "Kimi credential of Work failed its check: token expired" },
  } };
  await page.reload();
  await expect(cell.getByTestId("state-word")).toHaveText("Ready");
  await expect(cell.getByTestId("figure")).toHaveCount(0);
  await expect(cell.getByTestId("runner-detail")).toHaveCount(0);
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", level: 2 }) })).not.toContainText("credential check");
  await expect(page.getByRole("list", { name: "Credential check by engine" })).toHaveCount(0);
  await expect(page.locator("section#fleet")).not.toContainText("token expired");
});

test("links from the former tabs land on their section", async ({ page }) => {
  await fixtures(page, providers(), { capabilities: ["settings.read", "auth.read_metadata", "admin.read"] });
  // The credential check is no section of its own any more: `#runner` is its Fleet figure.
  for (const [tab, id] of [["runner", "runner"], ["provider", "usage"]] as const) {
    await page.goto(`/admin/dashboard?tab=${tab}`);
    await expect(page).toHaveURL(new RegExp(`/admin/dashboard#${id}$`));
    await expect(page.locator(`#${id}`)).toBeInViewport();
  }
  // What hosts have installed moved to Engines, and old links follow it there.
  for (const old of ["/admin/dashboard?tab=engines", "/admin/dashboard#engines"]) {
    await page.goto(old);
    await expect(page).toHaveURL(/\/admin\/engines$/);
  }
});

test("warns while the server is close to a record limit and offers cleanup", async ({ page }) => {
  await fixtures(page, providers(), { setup: {
    checks: [{ id: "capacity", label: "Record limits", ok: false, critical: false, detail: "82 % used: 820000 of 1000000 rows" }],
    next_actions: [{ id: "server_cleanup", complete: false, label: "Turn on automatic deletion", href: "/admin/settings?group=retention" }],
  } });
  await page.goto("/admin/dashboard");
  const notice = page.getByRole("region", { name: "The server is running out of room for records" });
  await expect(notice).toContainText("82 % used: 820000 of 1000000 rows. Automatic cleanup of server history is off.");
  await expect(notice.getByRole("link", { name: "Turn on cleanup" })).toHaveAttribute("href", "/admin/settings?group=retention");
});
