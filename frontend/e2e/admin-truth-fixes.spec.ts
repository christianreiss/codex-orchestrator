import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

/**
 * Phase 6 truth fixes (console): what the Hosts list, the Overview and the account scopes say must be
 * what is true. A host that was never installed is not a failure (FR-06), a credential check always
 * carries its age (FR-07), unavailable data is "not available" and never 0 (FR-08), a 403 reads
 * "No access" once and offers no Retry (FR-09), the reflowed scope row keeps its label (FR-43).
 */
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

function host(id: number, fqdn: string, extra: Record<string, unknown>) {
  const stamp = iso(0);
  return {
    id, fqdn, status: "active", authed: true, auth_outdated: false, engines: "codex", engines_list: ["codex"],
    canonical_digest: "0123456789abcdef", secure: true, vip: false, allow_roaming_ips: false, insecure_enabled_until: null,
    ip4: `192.0.2.${id}`, ip6: null, created_at: stamp, updated_at: stamp, last_refresh: stamp, client_version: "1.0.0",
    engine_readiness: { codex: { state: "ready", reasons: [], cli_version: "1.0.0", cli_target: "1.0.0", wrapper_version: "1", wrapper_target: "1" } },
    ...extra,
  };
}

const hosts = () => [
  host(1, "online.example.test", { presence: "online", presence_heartbeat_at: iso(0), presence_observed_at: iso(0), presence_fresh_seconds: 45, last_contact_at: iso(0) }),
  host(2, "gone.example.test", { presence: "offline", last_contact_at: iso(3 * 3_600_000) }),
  host(3, "fresh.example.test", { presence: "offline", last_contact_at: null, authed: false, canonical_digest: null }),
];

async function hostsPage(page: Page, serve: (route: import("@playwright/test").Route) => Promise<void> | void) {
  await installFixtures(page);
  await page.route("**/admin/hosts", (route) => (route.request().resourceType() === "document" ? route.fallback() : serve(route)));
  await page.goto("/admin/hosts");
}

test("Hosts: a never-contacted host is Not installed yet and does not count as needing attention", async ({ page }) => {
  await hostsPage(page, (route) => route.fulfill({ json: { status: "ok", data: { hosts: hosts() } } }));
  const row = (name: string) => page.getByRole("row", { name: new RegExp(name) });
  await expect(row("fresh.example.test")).toContainText("Not installed yet");
  await expect(row("fresh.example.test")).not.toContainText("Offline");
  await expect(row("gone.example.test")).toContainText("Offline");
  // Said once: the status pill and Last contact carry it, not a third "Offline, last contact" line (FR-31).
  await expect(row("gone.example.test")).not.toContainText("Offline, last contact");
  await expect(row("gone.example.test")).toContainText("3 hours ago");
  // C1: Online is the normal state and Offline resolves itself: plain words, no pill, no warning or danger tone.
  await expect(row("online.example.test").locator('[data-tone="plain"]')).toHaveText("Online");
  await expect(row("gone.example.test").locator('[data-tone="muted"]')).toHaveText("Offline");
  await expect(page.locator("tbody").locator(".bg-success-muted, .bg-destructive-muted")).toHaveCount(0);
  // Grouped by state, no group of its own for what needs the operator: the never-contacted host sits
  // at the top of Offline with its install command; the seen-and-gone host follows as plain Offline.
  const groups = await page.locator("tbody tr[data-group]").evaluateAll((rows) => rows.map((row) => row.textContent?.replace(/\s+/g, " ").trim()));
  expect(groups).toEqual(["Offline 2", "Online 1"]);
  const order = await page.locator("tbody tr[data-host-id]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-host-id")));
  expect(order).toEqual(["3", "2", "1"]);
  const chips = page.getByRole("group", { name: "Show hosts" });
  // Offline means seen before and gone now (D-24). The never-installed host needs an operator (its
  // install command) and is found by the Needs you filter; the seen-and-gone host repairs itself.
  await expect(chips.getByRole("button", { name: /^All/ })).toContainText("3");
  await expect(chips.getByRole("button", { name: /^Offline/ })).toContainText("1");
  await expect(chips.getByRole("button", { name: /^Needs you/ })).toContainText("1");
  await chips.getByRole("button", { name: /^Offline/ }).click();
  await expect(row("gone.example.test")).toBeVisible();
  await expect(row("fresh.example.test")).toHaveCount(0);
  await chips.getByRole("button", { name: /^Needs you/ }).click();
  await expect(row("fresh.example.test")).toBeVisible();
  await expect(row("gone.example.test")).toHaveCount(0);
  await chips.getByRole("button", { name: /^All/ }).click();
  // Its one action stands beside the words; what it does is its tooltip.
  await expect(row("fresh.example.test").getByRole("button", { name: "Show install command: fresh.example.test" })).toHaveAttribute("title", "Gets a fresh install command to run on the host.");
});

test("Hosts: a host that ran before contact times were kept is Offline, last contact Unknown, not Not installed yet", async ({ page }) => {
  const list = [host(4, "legacy.example.test", { presence: "offline", last_contact_at: null, installed: true, ip4: "192.0.2.7" })];
  await hostsPage(page, (route) => route.fulfill({ json: { status: "ok", data: { hosts: list } } }));
  const row = page.getByRole("row", { name: /legacy\.example\.test/ });
  await expect(row).toContainText("Offline");
  await expect(row).toContainText("Unknown");
  await expect(row).not.toContainText("Not installed yet");
  await expect(row).not.toContainText("Never");
  // The bound address is not part of the name: it lives on the host page.
  await expect(row).not.toContainText("192.0.2.7");
  await expect(page.getByRole("columnheader", { name: /Needs attention/ })).toHaveCount(0);
});

test("Hosts: an offline host, an open window and a version-drifted host are not counted and show no call to action", async ({ page }) => {
  const drift = { codex: { state: "attention", reasons: ["cli_outdated", "wrapper_outdated"], cli_version: "1.0.0", cli_target: "1.1.0", wrapper_version: "1", wrapper_target: "2" } };
  const list = [
    host(1, "online.example.test", { presence: "online", presence_heartbeat_at: iso(0), presence_observed_at: iso(0), presence_fresh_seconds: 45, last_contact_at: iso(0) }),
    host(2, "gone.example.test", { presence: "offline", last_contact_at: iso(3 * 3_600_000) }),
    host(3, "window.example.test", { presence: "online", presence_heartbeat_at: iso(0), presence_observed_at: iso(0), presence_fresh_seconds: 45, last_contact_at: iso(0), secure: false, insecure_enabled_until: new Date(Date.now() + 20 * 60_000).toISOString() }),
    host(4, "drift.example.test", { presence: "online", presence_heartbeat_at: iso(0), presence_observed_at: iso(0), presence_fresh_seconds: 45, last_contact_at: iso(0), engine_readiness: drift, auth_outdated: true }),
  ];
  await hostsPage(page, (route) => route.fulfill({ json: { status: "ok", data: { hosts: list } } }));
  const row = (name: string) => page.getByRole("row", { name: new RegExp(name) });
  const chips = page.getByRole("group", { name: "Show hosts" });
  await expect(chips.getByRole("button", { name: /^All/ })).toContainText("4");
  await expect(chips.getByRole("button", { name: /^Needs you/ })).toContainText("0");
  await expect(chips.getByRole("button", { name: /^Offline/ })).toContainText("1");
  // Calm: the lead is not drawn (2026-12-16); the sentence opens with its first fact.
  await expect(page.getByTestId("verdict-lead")).toHaveCount(0);
  await expect(page.getByTestId("verdict")).not.toContainText("Nothing needs you");
  for (const name of ["gone", "window", "drift"]) {
    await expect(row(`${name}.example.test`)).not.toContainText("Offline, last contact");
    await expect(row(`${name}.example.test`)).not.toContainText("Access is open");
    await expect(row(`${name}.example.test`).getByRole("button", { name: /^(Review request|Show install command)/ })).toHaveCount(0);
  }
  // Version drift reads as the plain engine logo; the detail stays in the label and title.
  const engine = row("drift.example.test").getByRole("img", { name: /^Codex:/ });
  await expect(engine).toHaveText("");
  await expect(engine).toHaveAttribute("title", /CLI not at target version/);
  await expect(engine).not.toHaveClass(/border|bg-/);
  const ink = (name: string) => row(name).getByRole("img", { name: /^Codex:/ }).evaluate((element) => getComputedStyle(element).color);
  expect(await ink("drift.example.test")).toBe(await ink("online.example.test"));
});

test("Hosts at 390 px: open access is muted words with its end time on a line of its own, and an offline hostname keeps one line (C-6, C-13)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const until = new Date(Date.now() + 5 * 3_600_000).toISOString();
  const list = [host(5, "build-07.example.org", { presence: "offline", last_contact_at: iso(3 * 3_600_000), secure: false, insecure_enabled_until: until })];
  await hostsPage(page, (route) => route.fulfill({ json: { status: "ok", data: { hosts: list } } }));
  const card = page.locator('[data-host-id="5"]');
  await expect(card).toContainText("Offline");
  const open = card.getByTestId("host-open-access");
  // The contract's words with the end time (access.open, as on Android); the countdown is the title (C-13).
  await expect(open).toHaveText(/^Open access until \S/);
  await expect(open).not.toContainText(/\d+h \d+m|·/);
  await expect(open.locator("[data-plain]")).toHaveAttribute("title", /closes by itself in \d+h \d+m/);
  // No pill: no border, no fill, the muted ink.
  const words = open.locator("[data-plain]");
  expect(await words.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("0px");
  await expect(words).toHaveClass(/text-muted-foreground/);
  await expect(words).not.toHaveClass(/border|bg-muted/);
  // The hostname is one line (one line box is about 20-24 px; two would be 40 or more).
  const name = card.getByRole("link", { name: "build-07.example.org" });
  expect((await name.boundingBox())!.height).toBeLessThan(34);
});

test("Hosts: a failed load counts nothing: no filter above it, and one that is set says Not available, never 0", async ({ page }) => {
  await hostsPage(page, (route) => route.fulfill({ status: 500, json: { status: "error", message: "Database unavailable" } }));
  await expect(page.getByText("Could not load hosts", { exact: false })).toBeVisible();
  // One cause, said once: the alert names it, no amber verdict sentence repeats it (P1-9).
  await expect(page.getByTestId("verdict-lead")).toHaveCount(0);
  await expect(page.getByText("Could not check hosts")).toHaveCount(0);
  const chips = page.getByRole("group", { name: "Show hosts" });
  await expect(chips).toHaveCount(0);
  // A view from the address stays, so it can be taken back.
  await page.goto("/admin/hosts?q=forge");
  await expect(page.getByText("Could not load hosts", { exact: false })).toBeVisible();
  for (const name of [/^All/, /^Online/, /^Offline/, /^Needs you/]) {
    const chip = chips.getByRole("button", { name });
    await expect(chip.getByRole("img", { name: "Not available" })).toBeVisible();
    await expect(chip).not.toContainText("0");
  }
});

const runnerOf = (engines: Record<string, unknown>) => ({ runner: { configured: true, ready: true, detail: "configured", engines } });
async function overview(page: Page, runner: unknown, extra: (path: string) => unknown = () => undefined) {
  await installFixtures(page, (path) => (path === "/admin/runner" ? (runner as Record<string, unknown>) : (extra(path) as Record<string, unknown> | undefined)));
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
}

test("Credential check on the Overview says only whether the check runs; engine results are on Accounts (D-9)", async ({ page }) => {
  await overview(page, runnerOf({
    codex: { state: "ok", last_check: iso(15 * 60_000), last_ok: iso(15 * 60_000) },
    grok: { state: "fail", last_fail: iso(12 * 60_000), last_error: "Grok credential failed its check" },
    kimi: { state: "idle" },
  }));
  // The credential check is one Fleet figure (2026-12-16): its word links to Accounts, where each engine's result is.
  const section = page.getByTestId("health-runner");
  await expect(section.getByTestId("state-word")).toHaveText("Ready");
  await expect(section.getByTestId("state-word")).toHaveAttribute("href", "/admin/accounts");
  // No engine lines, no verdicts and no failure text here: an engine's failed check is its account's sign-in problem.
  await expect(page.getByRole("list", { name: "Credential check by engine" })).toHaveCount(0);
  await expect(section).not.toContainText("Grok credential failed its check");
  await expect(section).not.toContainText("Not checked yet");
  // A word, never a figure such as "0 of 4" (the root of C-1).
  await expect(section.getByTestId("figure")).toHaveCount(0);
  // A ready runner is nothing to do; an engine's failure is not a Needs-you row of its own.
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", level: 2 }) })).not.toContainText("credential check");
});

test("Overview: an account's sign-in problem is not called a login verification failure", async ({ page }) => {
  const account = { id: 1, engine: "codex", label: "ChatGPT", state: "enabled", verification_state: "failed", verification_reason: null, verification_checked_at: iso(0), generation: 1, sessions: [], login_health: "rejected", refresh_state: "login_required",
    usage: { supported: true, stale: false, fetched_at: iso(0), short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null } };
  await overview(page, runnerOf({ codex: { state: "ok", last_check: iso(60_000) } }), (path) => (path === "/admin/accounts" ? { accounts: [account] } : undefined));
  await expect(page.getByRole("list", { name: "Needs you" })).toContainText("1 account sign-in needs attention");
  await expect(page.getByTestId("verdict")).not.toContainText(/login/i);
  await expect(page.getByTestId("engine-logins").first()).toContainText("1 sign-in needs attention");
  await expect(page.getByTestId("engine-quota").first()).not.toContainText(/verification/i);
});

test("Overview: a 403 reads No access once per cell, with no Retry and no link to a page that is closed", async ({ page }) => {
  await installFixtures(page);
  const deny = (route: import("@playwright/test").Route) =>
    route.request().resourceType() === "document" ? route.fallback() : route.fulfill({ status: 403, json: { status: "error", message: "Forbidden", required_capability: "settings.read" } });
  // One read of the page still answers: with every one refused it would say so once, in place of the sections.
  for (const path of ["**/admin/hosts", "**/admin/accounts", "**/admin/agent-sessions", "**/admin/runner", "**/admin/accounts/pace*"]) await page.route(path, deny);
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  const band = page.getByTestId("fleet-health");
  for (const id of ["health-hosts", "health-agents", "health-accounts", "health-runner"]) {
    const cell = band.getByTestId(id);
    await expect(cell.getByText("No access", { exact: true })).toBeVisible();
    await expect(cell.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(cell).not.toContainText("Could not load");
    // A terminal state, not a skeleton that waits for a retry.
    await expect(cell.getByRole("status", { name: "Loading" })).toHaveCount(0);
  }
  const usage = page.locator("section#usage");
  await expect(usage.getByRole("heading", { name: "No access", exact: true })).toHaveCount(1);
  await expect(usage.getByRole("link", { name: "All accounts" })).toHaveCount(0);
  // Needs you names the refused reads as no access and offers no Retry for them.
  const needs = page.getByTestId("needs-you-denied");
  await expect(needs).toContainText("No access to");
  await expect(needs).toContainText("waiting agents");
  await expect(page.getByText(/Could not check .*waiting agents/)).toHaveCount(0);
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
});

test("Accounts: on a phone a pending switch reads in words, and a host without one says nothing of it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const at = iso(10 * 60_000);
  const quiet = { pausable: true, blocked_by: [], round: null, last: null, retry_at: null };
  const scope = { host_id: 1, host_fqdn: "quiet.test", scope_id: "scope-1", account_id: 1, account_label: "Claude Alpha", binding_generation: 3, sessions: 2, bound_at: at,
    bound_reason: "policy", previous_account_id: null, account_switch: null, pause: quiet, attention: null, last_withdrawal: null };
  await installFixtures(page, (path) => {
    if (path === "/admin/accounts/scopes") return [scope, { ...scope, host_id: 2, host_fqdn: "moving.test", scope_id: "scope-2",
      account_switch: { account_id: 2, account_label: "Claude Beta", binding_generation: 3, reason: "admin", requested_at: at } }] as unknown as Record<string, unknown>;
    if (path === "/admin/accounts") return { accounts: [{ id: 1, engine: "claude", label: "Claude Alpha", state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: at, generation: 1, sessions: [],
      usage: { supported: true, stale: false, fetched_at: at, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null } }] };
    return undefined;
  });
  await page.goto("/admin/accounts?engine=claude");
  const row = (host: string) => page.getByTestId("scope").filter({ hasText: host });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(row("moving.test")).toContainText(/To Claude Beta, requested by an admin .+ ago, not applied yet/);
    await expect(row("moving.test").getByTestId("scope-switch")).toBeVisible();
    await expect(row("quiet.test")).toBeVisible();
    await expect(row("quiet.test").getByTestId("scope-switch")).toHaveCount(0);
    await expect(row("quiet.test")).not.toContainText(/switch/i);
  }
});

async function setupAt(page: Page, step: string) {
  await installFixtures(page, (path) => {
    if (path === "/admin/setup/status") return {
      setup_complete: true, critical_complete: true, owner_created: true, checks: [], next_actions: [],
      canonical_auth: { codex: false, claude: false, grok: false, kimi: false }, default_engines: ["codex"],
      wizard: { engines: ["codex"], last_step: step, completed_at: null, dismissed_at: null },
    };
    return undefined;
  });
  await page.goto(`/admin/setup?step=${step}`);
}

test("Setup credentials: one description, a visible-label hint, plain badge and a subscription default", async ({ page }) => {
  await setupAt(page, "auth");
  const main = page.locator("main");
  await expect(main.getByRole("heading", { name: "Add your accounts", exact: true })).toBeVisible();
  // The step description and the intro say different things, not the same sentence twice.
  expect(await main.getByText("One per engine", { exact: false }).count()).toBe(1);
  // The hint names no button the user cannot see yet.
  await expect(main).not.toContainText("press Save and continue");
  // FR-24's wording; "Not added yet" also covered stored credentials that were pending or failed (SETUP-06).
  await expect(main.getByText("Not connected yet", { exact: true })).toBeVisible();
  await expect(main).not.toContainText("Not added yet");
  await expect(main).not.toContainText("Not seeded");
  await main.getByRole("tab", { name: "Upload", exact: true }).click();
  // Codex defaults to the subscription session, not an API key.
  await expect(main.getByRole("radio", { name: "ChatGPT session" })).toBeChecked();
  await expect(main.getByText("OpenAI API key", { exact: true })).toHaveCount(0);
  await main.getByRole("radio", { name: "API key" }).click();
  await expect(main.getByText("Stored as the fleet's Codex credential", { exact: false })).toBeVisible();
  await expect(main).not.toContainText("Stored as the host's canonical credential");
});

test("Setup host step says Optional once, and collaboration names Agents, not Active Clients", async ({ page }) => {
  await setupAt(page, "host");
  const main = page.locator("main");
  await expect(main.getByText("Optional", { exact: false })).toHaveCount(1);
  await setupAt(page, "collaboration");
  await expect(page.getByText("Active Clients")).toHaveCount(0);
  await expect(page.getByText("through Agents and the Android app", { exact: false })).toBeVisible();
});

test("Hosts: No credentials yet counts fleet-on engines only; search finds the installed and the pinned version (HOSTS-18)", async ({ page }) => {
  const online = { presence: "online", presence_heartbeat_at: iso(0), presence_observed_at: iso(0), presence_fresh_seconds: 45, last_contact_at: iso(0) };
  const list = [
    host(1, "ready.example.test", online),
    // Grok is switched off fleet-wide: its missing credential is suspended, not "no credentials yet".
    host(2, "grok-off.example.test", { ...online, engines: "codex,grok", engines_list: ["codex", "grok"], grok_canonical_digest: null }),
    host(3, "claude-missing.example.test", { ...online, engines: "codex,claude", engines_list: ["codex", "claude"], claude_canonical_digest: null }),
    host(4, "pinned.example.test", { ...online, client_version: "1.4.0", client_version_override: "1.3.0" }),
  ];
  await installFixtures(page, (path) => path === "/admin/engines/state"
    ? { engines: (["codex", "claude", "grok", "kimi"] as const).map((engine) => ({ engine, label: engine, enabled: engine !== "grok", updated_at: null, updated_by: null, assigned_hosts: 1 })) }
    : undefined);
  await page.route("**/admin/hosts", (route) => (route.request().resourceType() === "document" ? route.fallback() : route.fulfill({ json: { status: "ok", data: { hosts: list } } })));
  const row = (name: string) => page.getByRole("row", { name: new RegExp(name) });

  await page.goto("/admin/hosts?flag=unprovisioned");
  await expect(row("claude-missing.example.test")).toBeVisible();
  await expect(row("grok-off.example.test")).toHaveCount(0);
  await expect(row("ready.example.test")).toHaveCount(0);
  // The button says that something narrows the list, and the choice behind it is ticked.
  await page.getByRole("button", { name: /^Filter/ }).click();
  await expect(page.getByRole("group", { name: "Only hosts that are" }).getByRole("checkbox", { name: "No credentials yet" })).toBeChecked();
  await page.keyboard.press("Escape");

  for (const version of ["1.4.0", "1.3.0"]) {
    await page.goto(`/admin/hosts?q=${version}`);
    await expect(row("pinned.example.test")).toBeVisible();
    await expect(row("ready.example.test")).toHaveCount(0);
  }
});
