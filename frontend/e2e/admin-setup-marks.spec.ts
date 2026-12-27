import { expect, test } from "@playwright/test";
import { fixture, installFixtures } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

// The step rail ticks a step only when its outcome exists, and Fleet defaults asks for no Codex model on a fleet without Codex.

const status = (engines: string[]) => ({
  setup_complete: true, critical_complete: true, owner_created: true,
  checks: [{ id: "runner", label: "Authentication runner", ok: true, critical: true, detail: "Runner reachable" }],
  configured_engines: engines, default_engines: engines,
  canonical_auth: { codex: false, claude: false, grok: false, kimi: false },
  credentials: { codex: "none", claude: "none", grok: "none", kimi: "none" },
  hosts: { total: 0, synced: 0 }, public_base_url: "https://console.example.test", warnings: [],
  next_actions: [{ id: "fleet_defaults", complete: false, label: "Save fleet model defaults", href: "/admin/setup?step=defaults" }],
  wizard: { completed_at: null, dismissed_at: null, last_step: "host", engines },
});

test("a deep link to the last step does not tick what was never done", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["claude"]) : undefined));
  await page.goto("/admin/setup?step=host");
  const rail = page.getByRole("navigation", { name: "Setup steps" });
  await expect(rail.getByRole("button", { name: /^Credentials.*\(skipped\)/ })).toBeVisible();
  await expect(rail.getByRole("button", { name: /^Fleet defaults.*\(skipped\)/ })).toBeVisible();
  // Real state ticks: the owner exists and the engines are answered.
  await expect(rail.getByRole("button", { name: /^Owner.*\(done\)/ })).toBeVisible();
  await expect(rail.getByRole("button", { name: /^Engines.*\(done\)/ })).toBeVisible();
  // Steps with no outcome on the server and never opened carry no mark at all.
  await expect(rail.getByRole("button", { name: "Agent policy", exact: true })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Modules", exact: true })).toBeVisible();
});

test("Fleet defaults shows no Codex pickers when Codex is not an engine", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["claude"]) : undefined));
  await page.goto("/admin/setup?step=defaults");
  await expect(page.getByText("Claude model", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Codex model", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Codex is not one of your engines/)).toBeVisible();
});

test("Fleet defaults asks for the Codex model when Codex is an engine", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["codex"]) : undefined));
  await page.goto("/admin/setup?step=defaults");
  await expect(page.getByText("Codex model", { exact: true })).toBeVisible({ timeout: 15_000 });
});

for (const slow of ["agent-portal", "agent-messaging"]) {
  test(`a step that waits for two answers appears when ${slow} comes last`, async ({ page }) => {
    await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["claude"]) : undefined));
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    await page.route(`**/admin/${slow}/state`, async (route) => { await held; await route.fallback(); });
    const other = page.waitForResponse((answer) => /\/admin\/agent-(portal|messaging)\/state$/.test(answer.url()));
    await page.goto("/admin/setup?step=collaboration");
    await other;
    await expect(page.getByRole("status", { name: "Loading the switches" })).toBeVisible();
    release();
    await expect(page.getByRole("switch", { name: "Agent sessions" })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Agent Messaging" })).toBeVisible();
  });
}

test("the owner form keeps each problem at its field and proposes the username", async ({ page }) => {
  const claims: unknown[] = [];
  let claimed = false;
  await installFixtures(page, (path, body) => {
    if (path === "/admin/auth/status") return claimed ? undefined : { authenticated: false, enforced: true, user: null, capabilities: [] };
    if (path === "/admin/setup/owner") { claims.push(body); claimed = true; return {}; }
    if (path === "/admin/setup/status") return { ...status(["codex"]), owner_created: claimed, setup_complete: claimed, wizard: { completed_at: null, dismissed_at: null, last_step: null, engines: null } };
    return undefined;
  });
  await page.goto("/admin/setup?step=owner");
  const name = page.getByLabel("Full name", { exact: true });
  const username = page.getByLabel("Username", { exact: true });
  await expect(name).toBeFocused();
  await name.fill("Zoë Night");
  await expect(username).toHaveValue("zoe.night");
  await username.fill("zoe");
  await name.fill("Zoë Knight");
  await expect(username).toHaveValue("zoe");
  await page.getByLabel("Password", { exact: true }).fill("a-long-Demo-passphrase");
  await page.getByLabel("Confirm password", { exact: true }).fill("something else");
  await page.getByRole("button", { name: "Create owner", exact: true }).click();
  const email = page.getByLabel("Email", { exact: true });
  await expect(email).toBeFocused();
  await expect(email).toHaveAccessibleDescription("Enter a valid email address.");
  await expect(page.getByLabel("Confirm password", { exact: true })).toHaveAccessibleDescription("Passwords do not match");
  expect(claims).toEqual([]);
  await page.getByLabel("Confirm password", { exact: true }).fill("a-long-Demo-passphrase");
  await email.fill("zoe@example.test");
  await email.press("Enter");
  await expect(page.getByRole("heading", { name: "Which engines will this fleet run?" })).toBeFocused();
  expect(claims).toEqual([{ name: "Zoë Knight", username: "zoe", email: "zoe@example.test", password: "a-long-Demo-passphrase" }]);
});

test("a folded sign-in keeps what was pasted, and the button says it will be saved", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["codex", "claude"]) : undefined));
  await page.goto("/admin/setup?step=auth");
  const codex = page.getByTestId("setup-auth-codex");
  const claude = page.getByTestId("setup-auth-claude");
  await expect(codex.getByRole("button", { name: "Codex", exact: true })).toHaveAttribute("aria-expanded", "true");
  await codex.getByRole("tab", { name: "Upload", exact: true }).click();
  await codex.getByLabel("ChatGPT session auth JSON").fill('{"tokens":{}}');
  await expect(page.getByRole("button", { name: "Save and continue", exact: true })).toBeVisible();
  await claude.getByRole("button", { name: "Claude", exact: true }).click();
  await expect(codex.getByLabel("ChatGPT session auth JSON")).toBeHidden();
  await expect(claude.getByRole("tablist")).toBeVisible();
  await codex.getByRole("button", { name: "Codex", exact: true }).click();
  await expect(codex.getByLabel("ChatGPT session auth JSON")).toHaveValue('{"tokens":{}}');
});

test("on a phone the steps are one line that unfolds, and Escape folds them again", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["codex"]) : undefined));
  await page.goto("/admin/setup?step=policy");
  const unfold = page.getByRole("button", { name: "Step 6 of 9: all steps" });
  const rail = page.getByRole("navigation", { name: "Setup steps" });
  await expect(rail).toBeHidden();
  await unfold.click();
  await expect(rail.getByRole("button", { name: "Agent policy", exact: true })).toHaveAttribute("aria-current", "step");
  await page.keyboard.press("Escape");
  await expect(rail).toBeHidden();
  await expect(unfold).toBeFocused();
  await unfold.click();
  await rail.getByRole("button", { name: "Modules", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should agents share?" })).toBeFocused();
  await expect(rail).toBeHidden();
  await expect(page.getByRole("button", { name: "Step 7 of 9: all steps" })).toBeVisible();
});

test("the last step follows the install and ends with the command that starts an agent", async ({ page }) => {
  let synced = false;
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const host = () => ({ ...detail.host, fqdn: "first.example.test", engines: "codex,claude", engines_list: ["codex", "claude"], last_refresh: synced ? new Date().toISOString() : null, claude_last_refresh: null, grok_last_refresh: null, kimi_last_refresh: null });
  await installFixtures(page, (path) => {
    if (path === "/admin/setup/status") return { ...status(["codex", "claude"]), credentials: { codex: "verified", claude: "none", grok: "none", kimi: "none" }, canonical_auth: { codex: true, claude: false, grok: false, kimi: false } };
    if (path === "/admin/hosts/register") return { host: host(), installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (path === "/admin/hosts/1/detail") return { ...detail, host: host() };
    return undefined;
  });
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/setup?step=host");
  const main = page.locator("main");
  await expect(main.getByLabel("Hostname (FQDN)")).toBeFocused();
  await expect(main.getByRole("button", { name: "Finish", exact: true })).toBeVisible();
  await page.keyboard.type("first.example.test");
  await page.keyboard.press("Enter");
  // The command comes first; the title takes the focus because the form above the pressed button is gone.
  await expect(main.getByRole("heading", { name: "Bring your host online" })).toBeFocused();
  await expect(main.getByText("printf 'fake installer'", { exact: false }).first()).toBeVisible();
  await expect(main.getByRole("list", { name: "Install progress" })).toBeVisible();
  synced = true;
  await emit("host.updated", { id: 1 });
  await expect(main.getByRole("heading", { name: "first.example.test is ready" })).toBeVisible();
  await expect(main.getByRole("listitem").filter({ hasText: "Codex" })).toContainText("cdx");
  // An engine without a sign-in is not offered as if it would start.
  await expect(main.getByRole("listitem").filter({ hasText: "Claude" })).toContainText("Needs a sign-in first");
  await main.getByRole("button", { name: "Open the console", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
});
