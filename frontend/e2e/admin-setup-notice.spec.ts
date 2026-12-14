import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

const actions = [
  { id: "auth_codex", complete: false, label: "Sign in to Codex", href: "/admin/setup?step=auth" },
  { id: "fleet_defaults", complete: false, label: "Save fleet model defaults", href: "/admin/setup?step=defaults" },
];

function status(wizard: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { setup_complete: true, critical_complete: true, owner_created: true, checks: [], hosts: { total: 1, synced: 1 }, next_actions: actions, warnings: [], wizard, ...extra };
}

test("the setup notice offers no Dismiss while fleet defaults are open", async ({ page }) => {
  await installFixtures(page, (path) => path === "/admin/setup/status" ? status({ completed_at: null, dismissed_at: null, last_step: "auth" }) : undefined);
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Resume setup" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to Codex" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
});

test("after a dismissal only the fleet defaults item stays, with its one-line reason", async ({ page }) => {
  await installFixtures(page, (path) => path === "/admin/setup/status" ? status({ completed_at: null, dismissed_at: "2026-12-01T00:00:00Z", last_step: "auth" }) : undefined);
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Save fleet defaults" })).toBeVisible();
  await expect(page.getByText("Skills, memory, projects and secrets stay off until this is saved.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to Codex" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
});

test("a non-critical check reads Warning with its fix, not Failing", async ({ page }) => {
  const checks = [
    { id: "database", label: "Database", ok: true, critical: true, detail: "reachable" },
    { id: "capacity", label: "Record limits", ok: false, critical: false, detail: "80 % used of rows in versions" },
  ];
  await installFixtures(page, (path) => path === "/admin/setup/status" ? status({ completed_at: null, dismissed_at: null, last_step: "infrastructure" }, { checks, critical_complete: true, setup_complete: true }) : undefined);
  await page.goto("/admin/setup?step=infrastructure");
  const row = page.getByRole("listitem").filter({ hasText: "Record limits" });
  await expect(row.getByText("Warning")).toBeVisible();
  await expect(row.getByText("Failing")).toHaveCount(0);
  await expect(row.getByText("Turn on automatic cleanup: Settings › Data retention")).toBeVisible();
  await expect(page.getByText("All required checks passed.")).toBeVisible();
});

test("a retired Settings anchor lands on the Routing tab section it named", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/settings?tab=availability");
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=routing#service-availability$/);
});

test("the host step points at an unsynced host instead of offering a second registration first", async ({ page }) => {
  await installFixtures(page, (path) => path === "/admin/setup/status"
    ? status({ completed_at: null, dismissed_at: null, last_step: "host", engines: ["codex"] }, { hosts: { total: 1, synced: 0 }, next_actions: [] })
    : undefined);
  await page.goto("/admin/setup?step=host");
  await expect(page.getByText("A host is registered but has not synced yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open Hosts" })).toBeVisible();
});
