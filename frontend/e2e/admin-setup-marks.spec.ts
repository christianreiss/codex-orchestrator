import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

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
