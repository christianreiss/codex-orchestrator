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
  // C1: Online is the normal state, plain words; Offline resolves itself, a muted pill without a warning or danger tone.
  await expect(row("online.example.test").locator('[data-tone="plain"]')).toHaveText("Online");
  await expect(row("gone.example.test").locator('[data-tone="muted"]')).toHaveText("Offline");
  await expect(page.locator("tbody").locator(".bg-success-muted, .bg-destructive-muted")).toHaveCount(0);
  // Grouped by state: the never-contacted host needs its install command; the seen-and-gone host is plain Offline.
  const groups = await page.locator("tbody tr[data-group]").evaluateAll((rows) => rows.map((row) => row.textContent?.replace(/\s+/g, " ").trim()));
  expect(groups).toEqual(["Needs attention 1", "Offline 1", "Online 1"]);
  const chips = page.getByRole("group", { name: "Show hosts" });
  // Offline means seen before and gone now (D-24). The never-installed host needs an operator (its
  // install command) and is found under Needs attention; the seen-and-gone host repairs itself.
  await expect(chips.getByRole("button", { name: /^All hosts/ })).toContainText("3");
  await expect(chips.getByRole("button", { name: /^Offline/ })).toContainText("1");
  await expect(chips.getByRole("button", { name: /^Needs attention/ })).toContainText("1");
  await chips.getByRole("button", { name: /^Offline/ }).click();
  await expect(row("gone.example.test")).toBeVisible();
  await expect(row("fresh.example.test")).toHaveCount(0);
  await chips.getByRole("button", { name: /^Needs attention/ }).click();
  await expect(row("fresh.example.test")).toBeVisible();
  await expect(row("gone.example.test")).toHaveCount(0);
  await chips.getByRole("button", { name: /^All hosts/ }).click();
  await expect(row("fresh.example.test")).toContainText("Run the install command on the machine");
  await expect(row("fresh.example.test").getByRole("button", { name: /^Show install command/ })).toBeVisible();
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
  await expect(chips.getByRole("button", { name: /^All hosts/ })).toContainText("4");
  await expect(chips.getByRole("button", { name: /^Needs attention/ })).toContainText("0");
  await expect(chips.getByRole("button", { name: /^Offline/ })).toContainText("1");
  await expect(page.getByTestId("verdict-lead")).toHaveText("Nothing needs attention");
  for (const name of ["gone", "window", "drift"]) {
    await expect(row(`${name}.example.test`)).not.toContainText("Offline, last contact");
    await expect(row(`${name}.example.test`)).not.toContainText("Access is open");
    await expect(row(`${name}.example.test`).getByRole("button", { name: /^(Review request|Show install command)/ })).toHaveCount(0);
  }
  // Version drift reads as a plain engine name; the detail stays in the label and title.
  const engine = row("drift.example.test").getByRole("img", { name: /^Codex:/ });
  await expect(engine).toHaveText("Codex");
  await expect(engine).toHaveAttribute("title", /CLI not at target version/);
  await expect(engine).not.toHaveClass(/border|bg-/);
  await expect(engine.locator("span")).toHaveCount(0);
});

test("Hosts at 390 px: open access is muted words on a line of its own, and an offline hostname keeps one line (C-6)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const until = new Date(Date.now() + 5 * 3_600_000).toISOString();
  const list = [host(5, "build-07.example.org", { presence: "offline", last_contact_at: iso(3 * 3_600_000), secure: false, insecure_enabled_until: until })];
  await hostsPage(page, (route) => route.fulfill({ json: { status: "ok", data: { hosts: list } } }));
  const card = page.locator('li[data-host-id="5"]');
  await expect(card).toContainText("Offline");
  const open = card.getByTestId("host-open-access");
  await expect(open).toContainText(/Open access · \d+h \d+m/);
  // No pill: no border, no fill, the muted ink.
  const words = open.locator("[data-plain]");
  expect(await words.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("0px");
  await expect(words).toHaveClass(/text-muted-foreground/);
  await expect(words).not.toHaveClass(/border|bg-muted/);
  // The hostname is one line (one line box is about 20-24 px; two would be 40 or more).
  const name = card.getByRole("link", { name: "build-07.example.org" });
  expect((await name.boundingBox())!.height).toBeLessThan(34);
});

test("Hosts: a failed load shows Not available in the filter chips, never 0", async ({ page }) => {
  await hostsPage(page, (route) => route.fulfill({ status: 500, json: { status: "error", message: "Database unavailable" } }));
  await expect(page.getByText("Could not load hosts", { exact: false })).toBeVisible();
  // One cause, said once: the alert names it, no amber verdict sentence repeats it (P1-9).
  await expect(page.getByTestId("verdict-lead")).toHaveCount(0);
  await expect(page.getByText("Could not check hosts")).toHaveCount(0);
  const chips = page.getByRole("group", { name: "Show hosts" });
  for (const name of [/^All hosts/, /^Online/, /^Offline/, /^Needs attention/]) {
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

test("Credential check: a verdict always carries its age, and nothing reads OK beside Never checked", async ({ page }) => {
  const checked = iso(15 * 60_000);
  await overview(page, runnerOf({
    codex: { state: "ok", last_check: checked, last_ok: checked },
    claude: { state: "ok" },
    grok: { state: "fail", last_fail: iso(12 * 60_000), last_error: "Grok credential failed its check" },
    kimi: { state: "idle" },
  }));
  const lines = page.getByRole("list", { name: "Credential check by engine" }).getByRole("listitem");
  await expect(page.getByRole("heading", { name: "Credential check", level: 2 })).toBeVisible();
  await expect(lines.filter({ hasText: "Codex" })).toContainText("OK");
  await expect(lines.filter({ hasText: "Codex" })).toContainText("Checked 15 min ago");
  await expect(lines.filter({ hasText: "Claude" })).toContainText("Not checked yet");
  await expect(lines.filter({ hasText: "Claude" })).not.toContainText("OK");
  await expect(lines.filter({ hasText: "Grok" })).toContainText("Failed");
  await expect(lines.filter({ hasText: "Grok" })).toContainText("Checked 12 min ago");
  await expect(lines.filter({ hasText: "Kimi Code" })).toContainText("Not checked yet");
  await expect(page.locator("section#runner")).not.toContainText("Never checked");
  await expect(page.locator("main")).not.toContainText(/login verification/i);
  // The fleet strip agrees with the lines: one of the two checked engines passes, the two never
  // checked are named, and the newest check is dated (C-1).
  const cell = page.getByTestId("health-runner");
  await expect(cell.getByTestId("figure")).toHaveText("1 of 2");
  await expect(cell).toContainText("checked engines pass the credential check · 2 not checked yet");
  await expect(cell.getByTestId("since")).toContainText("checked 15 min ago");
  await expect(cell).not.toContainText("No check recorded");
});

test("Credential check strip says not checked yet when nothing was checked", async ({ page }) => {
  await overview(page, runnerOf({ codex: { state: "idle" }, claude: { state: "idle" }, grok: { state: "idle" }, kimi: { state: "idle" } }));
  const cell = page.getByTestId("health-runner");
  // No verdict, no figure: the state in words, said once (never "0 of 0" or "0 of 4").
  await expect(cell.getByTestId("state-word")).toHaveText("Not checked yet");
  await expect(cell.getByTestId("figure")).toHaveCount(0);
  await expect(cell.getByTestId("since")).toHaveCount(0);
  await expect(cell).not.toContainText("No check recorded");
});

test("Credential check strip never calls a verdict without a time not checked", async ({ page }) => {
  await overview(page, runnerOf({ codex: { state: "fail" }, claude: { state: "idle" }, grok: { state: "idle" }, kimi: { state: "idle" } }));
  const cell = page.getByTestId("health-runner");
  // One failed and three never checked: only the checked engine is counted (C-1).
  await expect(cell.getByTestId("figure")).toHaveText("0 of 1");
  await expect(cell).toContainText("checked engine passes the credential check · 3 not checked yet");
  await expect(cell.getByTestId("since")).toHaveText(" · time not recorded");
});

test("Overview: an account's sign-in problem is not called a login verification failure", async ({ page }) => {
  const account = { id: 1, engine: "codex", label: "ChatGPT", state: "enabled", verification_state: "failed", verification_reason: null, verification_checked_at: iso(0), generation: 1, sessions: [], login_health: "rejected", refresh_state: "login_required",
    usage: { supported: true, stale: false, fetched_at: iso(0), short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null } };
  await overview(page, runnerOf({ codex: { state: "ok", last_check: iso(60_000) } }), (path) => (path === "/admin/accounts" ? { accounts: [account] } : undefined));
  await expect(page.getByRole("list", { name: "Needs you" })).toContainText("1 account sign-in needs attention");
  await expect(page.getByTestId("verdict")).not.toContainText(/login/i);
  await expect(page.getByTestId("engine-logins").first()).toContainText("1 sign-in needs attention");
  await expect(page.getByRole("columnheader", { name: "Sign-in" })).toBeVisible();
});

test("Overview: a 403 reads No access once per cell, with no Retry and no link to a page that is closed", async ({ page }) => {
  await installFixtures(page);
  const deny = (route: import("@playwright/test").Route) =>
    route.request().resourceType() === "document" ? route.fallback() : route.fulfill({ status: 403, json: { status: "error", message: "Forbidden", required_capability: "settings.read" } });
  for (const path of ["**/admin/hosts", "**/admin/accounts", "**/admin/agent-sessions", "**/admin/overview", "**/admin/runner", "**/admin/accounts/pace*"]) await page.route(path, deny);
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
  await expect(usage.getByRole("link", { name: "Open Accounts" })).toHaveCount(0);
  await expect(page.locator("section#engines")).not.toContainText("Engine coverage is unavailable");
  // Needs you names the refused reads as no access and offers no Retry for them.
  const needs = page.getByTestId("needs-you-denied");
  await expect(needs).toContainText("No access to");
  await expect(needs).toContainText("waiting agents");
  await expect(page.getByText(/Could not check .*waiting agents/)).toHaveCount(0);
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
});

test("Accounts: the reflowed scope row keeps the Pending switch label", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const at = iso(10 * 60_000);
  const quiet = { pausable: true, blocked_by: [], round: null, last: null, retry_at: null };
  const scope = { host_id: 1, host_fqdn: "quiet.test", scope_id: "scope-1", account_id: 1, account_label: "Claude Alpha", binding_generation: 3, sessions: 2, bound_at: at,
    bound_reason: "policy", previous_account_id: null, account_switch: null, pause: quiet, attention: null, last_withdrawal: null };
  await installFixtures(page, (path) => {
    if (path === "/admin/accounts/scopes") return [scope] as unknown as Record<string, unknown>;
    if (path === "/admin/accounts") return { accounts: [{ id: 1, engine: "claude", label: "Claude Alpha", state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: at, generation: 1, sessions: [],
      usage: { supported: true, stale: false, fetched_at: at, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null } }] };
    return undefined;
  });
  await page.goto("/admin/accounts?engine=claude");
  const row = page.getByRole("row", { name: /quiet\.test/ });
  await expect(row.getByTestId("scope-switch-label")).toBeVisible();
  await expect(row).toContainText("Pending switch: None");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(row.getByTestId("scope-switch-label")).toBeHidden();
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
  await expect(main.getByRole("heading", { name: "Provider credentials", exact: true })).toBeVisible();
  // The step description and the intro say different things, not the same sentence twice.
  expect(await main.getByText("One credential per engine", { exact: false }).count()).toBe(1);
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
  await page.getByRole("button", { name: /^More filters/ }).first().click();
  await expect(page.getByRole("menu").getByText("No credentials yet", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  for (const version of ["1.4.0", "1.3.0"]) {
    await page.goto(`/admin/hosts?q=${version}`);
    await expect(row("pinned.example.test")).toBeVisible();
    await expect(row("ready.example.test")).toHaveCount(0);
  }
});
