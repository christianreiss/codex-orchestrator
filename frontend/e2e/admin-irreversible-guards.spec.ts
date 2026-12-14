import { expect, test } from "@playwright/test";
import { fixture, installFixtures, user } from "./admin-fixtures";

// Controls whose effect cannot be taken back say so, and never act on values
// the console has not loaded: transfer limits, the account wipe and the
// agent-rules serve mode.

test("transfer limits wait for the server's values and never offer to save placeholders", async ({ page }) => {
  let fail = true;
  await installFixtures(page);
  await page.route("**/admin/transfers/state", (route) =>
    fail
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", error: { message: "database unavailable" } }) })
      : route.fallback());
  await page.goto("/admin/transfers");
  // Before the fix the section showed 0/0 ("unlimited") and a live "Save limits" that posted them.
  await expect(page.getByText("Could not load the current limits", { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Save limits", exact: true })).toHaveCount(0);
  fail = false;
  await page.getByRole("button", { name: /Retry/ }).last().click();
  await expect(page.getByRole("button", { name: "Save limits", exact: true })).toBeEnabled();
  await expect(page.getByText("0 means unlimited. Applies to every upload.", { exact: true })).toBeVisible();
});

const people = [
  { id: 1, username: "operator", name: "Console Operator", email: "operator@example.org", access_level: "owner", role: "owner", active: 1 },
  { id: 2, username: "second-owner", name: "Second Owner", email: "owner2@example.org", access_level: "owner", role: "owner", active: 1 },
  { id: 3, username: "helper", name: "Helper", email: "helper@example.org", access_level: "admin", role: "admin", active: 1 },
];

test("an owner deletes every other account with the count named, and the toast reports what went", async ({ page }) => {
  const wipes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/users") return { users: people };
    if (path === "/admin/users/wipe") { wipes.push(body); return { removed: 2 }; }
  });
  await page.goto("/admin/people");
  const zone = page.locator("#danger-zone");
  await zone.getByRole("button", { name: "Show" }).click();
  await expect(zone).toContainText("Permanently delete every other admin account (yours stays), other owners included");
  await expect(zone).toContainText("2 accounts would go.");
  await zone.getByRole("button", { name: "Delete every other admin account…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete every other admin account?" });
  await dialog.getByLabel(/Type WIPE to confirm/).fill("WIPE");
  await dialog.getByRole("button", { name: "Delete 2 accounts", exact: true }).click();
  await expect(page.getByText("2 accounts removed", { exact: true })).toBeVisible();
  expect(wipes).toEqual([{ confirm: "WIPE" }]);
});

test("the wipe is offered to owners only, and not when the caller is the only account", async ({ page }) => {
  let users = people;
  let level = "admin";
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") return { ...fixture(path), user: { ...user, access_level: level, roles: [level] } };
    if (path === "/admin/users") return { users };
  });
  await page.goto("/admin/people");
  await expect(page.getByRole("heading", { name: "People", level: 1 })).toBeVisible();
  await expect(page.locator("#danger-zone")).toHaveCount(0);

  level = "owner";
  users = [people[0]];
  await page.reload();
  const zone = page.locator("#danger-zone");
  await zone.getByRole("button", { name: "Show" }).click();
  await expect(zone).toContainText("0 accounts would go.");
  await expect(zone.getByRole("button", { name: "Delete every other admin account…", exact: true })).toBeDisabled();
});

test("Make current says it switches serving to Latest, and the History sheet follows the server", async ({ page }) => {
  let mode: "locked" | "latest" = "locked";
  const reverts: unknown[] = [];
  const versions = () => [
    { id: 55, updated_at: "2026-08-02T08:00:00Z", size_bytes: 84, sha256: "a".repeat(64), is_latest: true, is_served: mode === "latest" },
    { id: 54, updated_at: "2026-08-01T08:00:00Z", size_bytes: 80, sha256: "b".repeat(64), is_latest: false, is_served: mode === "locked" },
  ];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/agents") return { ...fixture(path), mode, served_id: mode === "locked" ? 54 : 56, active_id: mode === "locked" ? 55 : 56, versions: versions() };
    if (path === "/admin/agents/versions/54") return { ...versions()[1], content: "## Older rules\n" };
    if (path === "/admin/agents/revert") {
      reverts.push(body);
      mode = "latest";
      return { ...fixture("/admin/agents"), mode, served_id: 56, active_id: 56, versions: versions() };
    }
  });
  await page.goto("/admin/library/agent-rules");
  await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  const serve = page.getByRole("combobox", { name: "Serve mode" });
  await expect(serve).toHaveText("Locked at version");
  await page.getByRole("dialog").getByRole("button", { name: /^#54/ }).click();
  const dialog = page.getByRole("dialog").filter({ hasText: "Read-only preview." });
  await expect(dialog).toContainText("serving switches from Locked to Latest.");
  await dialog.getByRole("button", { name: "Make current", exact: true }).click();
  await expect.poll(() => reverts).toEqual([{ version_id: 54 }]);
  // Before the fix the sheet kept "Locked", and Apply re-locked the fleet.
  await expect(serve).toHaveText("Latest");
});
