import { expect, test } from "@playwright/test";
import { LEAVE, answerDraft, fixture, installFixtures } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

// The step rail ticks a step only when its outcome exists; Fleet defaults asks for no Codex model on a fleet without Codex
// and stores its Codex default whatever way it is left; a step that holds typed text asks before it goes.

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
  await expect(rail.getByRole("button", { name: /^Accounts.*\(skipped\)/ })).toBeVisible();
  await expect(rail.getByRole("button", { name: /^Fleet defaults.*\(skipped\)/ })).toBeVisible();
  // Real state ticks: the owner exists and the engines are answered.
  await expect(rail.getByRole("button", { name: /^Owner.*\(done\)/ })).toBeVisible();
  await expect(rail.getByRole("button", { name: /^Engines.*\(done\)/ })).toBeVisible();
  // Steps with no outcome on the server and never opened carry no mark at all.
  await expect(rail.getByRole("button", { name: "Agent rules", exact: true })).toBeVisible();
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

test("Fleet defaults has no Skip: its button and Back both store the Codex default", async ({ page }) => {
  const saved: string[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/setup/status") return status(["claude"]);
    if (path.startsWith("/admin/model-defaults/") && body) saved.push(path.split("/").at(-1)!);
    return undefined;
  });
  await page.goto("/admin/setup?step=defaults");
  await expect(page.getByText("Claude model", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Skip", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Add your accounts" })).toBeVisible();
  expect(saved).toEqual(["codex", "claude"]);
  await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: /^Fleet defaults/ }).click();
  await page.getByRole("button", { name: "Save and continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should every agent know?" })).toBeVisible();
  expect(saved).toEqual(["codex", "claude", "codex", "claude"]);
});

test("a server that refuses the model defaults does not hold the operator on that step", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["codex"]) : undefined));
  await page.route("**/admin/model-defaults/codex", (route) => route.request().method() === "POST" ? route.fulfill({ status: 500, json: { status: "error", message: "The config is locked" } }) : route.fallback());
  await page.goto("/admin/setup?step=defaults");
  await page.getByRole("button", { name: "Save and continue", exact: true }).click();
  await expect(page.locator("main").getByRole("alert").filter({ hasText: "The config is locked" }).first()).toBeVisible();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should every agent know?" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: /^Fleet defaults.*\(skipped\)/ })).toBeVisible();
});

test("Back, Skip and the step list ask before they drop what was typed in a step", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/setup/status" ? status(["codex"]) : undefined));
  await page.goto("/admin/setup?step=policy");
  const rules = page.getByLabel("Custom instructions (optional)");
  const before = await rules.inputValue();
  await rules.fill("Never deploy on a Friday.");
  for (const leave of [
    page.getByRole("button", { name: "Back", exact: true }),
    page.getByRole("button", { name: "Skip", exact: true }),
    page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: /^Engines/ }),
  ]) {
    await leave.click();
    await answerDraft(page, LEAVE, "Keep editing");
    await expect(rules).toHaveValue("Never deploy on a Friday.");
  }
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await answerDraft(page, LEAVE, "Discard");
  await expect(page.getByRole("heading", { name: "Which models should agents use?" })).toBeVisible();
  // What was dropped is dropped, and an untouched step lets go without a question.
  await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: /^Agent rules/ }).click();
  await expect(rules).toHaveValue(before);
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should agents share?" })).toBeVisible();
});

test("rules written by hand get a way to them instead of a field that would drop the text", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/setup/status") return status(["codex"]);
    if (path === "/admin/agents") return { ...fixture(path), builder_state: null };
    return undefined;
  });
  await page.goto("/admin/setup?step=policy");
  const main = page.locator("main");
  await expect(main.getByText("The rules of this fleet are written by hand.")).toBeVisible();
  await expect(main.getByRole("link", { name: "Library › Agent rules" })).toBeVisible();
  await expect(main.getByRole("textbox")).toHaveCount(0);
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
    await expect(page.getByRole("switch", { name: "Messaging" })).toBeVisible();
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
  await expect(rail.getByRole("button", { name: "Agent rules", exact: true })).toHaveAttribute("aria-current", "step");
  await page.keyboard.press("Escape");
  await expect(rail).toBeHidden();
  await expect(unfold).toBeFocused();
  await unfold.click();
  await rail.getByRole("button", { name: "Modules", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should agents share?" })).toBeFocused();
  await expect(rail).toBeHidden();
  await expect(page.getByRole("button", { name: "Step 7 of 9: all steps" })).toBeVisible();
});

test("the last step follows the install, offers the command that starts an agent and ends in its conversation", async ({ page }) => {
  let synced = false;
  let arrived = false;
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const host = () => ({ ...detail.host, fqdn: "first.example.test", engines: "codex,claude", engines_list: ["codex", "claude"], last_refresh: synced ? new Date().toISOString() : null, claude_last_refresh: null, grok_last_refresh: null, kimi_last_refresh: null });
  await installFixtures(page, (path) => {
    if (path === "/admin/setup/status") return { ...status(["codex", "claude"]), credentials: { codex: "verified", claude: "none", grok: "none", kimi: "none" }, canonical_auth: { codex: true, claude: false, grok: false, kimi: false } };
    if (path === "/admin/hosts/register") return { host: host(), installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (path === "/admin/hosts/1/detail") return { ...detail, host: host() };
    if (path === "/admin/agent-sessions") return arrived ? undefined : { ...fixture(path), sessions: [] };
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
  await expect(main.getByRole("button", { name: "Open the console", exact: true })).toBeVisible();
  // The first agent takes the place of the command that starts one.
  arrived = true;
  await emit("agent_portal.sessions.changed");
  await expect(main.getByRole("heading", { name: "crisp-otter is there" })).toBeVisible();
  await expect(main.getByText("cdx", { exact: true })).toHaveCount(0);
  await main.getByRole("button", { name: "Open the conversation", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/agents\?session=11111111-1111-4111-8111-111111111111/);
});

test("without an agent the last step opens the console", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const host = { ...detail.host, fqdn: "first.example.test", engines: "codex", engines_list: ["codex"], last_refresh: new Date().toISOString() };
  await installFixtures(page, (path) => {
    if (path === "/admin/setup/status") return status(["codex"]);
    if (path === "/admin/hosts/register") return { host, installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (path === "/admin/hosts/1/detail") return { ...detail, host };
    // An agent of another host is not the first one here.
    if (path === "/admin/agent-sessions") { const all = fixture(path) as { sessions: Record<string, unknown>[] }; return { ...all, sessions: all.sessions.map((row) => ({ ...row, host_id: 2 })) }; }
    return undefined;
  });
  await page.goto("/admin/setup?step=host");
  const main = page.locator("main");
  await main.getByLabel("Hostname (FQDN)").fill("first.example.test");
  await main.getByRole("button", { name: "Add host", exact: true }).click();
  await expect(main.getByRole("heading", { name: "first.example.test is ready" })).toBeVisible();
  await main.getByRole("button", { name: "Open the console", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
});
