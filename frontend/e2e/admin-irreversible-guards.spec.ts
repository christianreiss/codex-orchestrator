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
  await page.goto("/admin/transfers#transfer-limits");
  const options = page.getByRole("dialog", { name: "Shared files options" });
  // Before the fix the section showed 0/0 ("unlimited") and a live save that posted them.
  await expect(options.getByText("Could not load the current limits", { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect(options.getByRole("button", { name: "Largest file", exact: true })).toHaveCount(0);
  await expect(options.getByText("No limit", { exact: true })).toHaveCount(0);
  await expect(options.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expect(options.getByRole("switch", { name: "Enable shared files" })).toBeDisabled();
  fail = false;
  await options.getByRole("button", { name: /Retry/ }).last().click();
  await options.getByRole("button", { name: "Largest file", exact: true }).click();
  await expect(options.getByRole("spinbutton", { name: "At most", exact: true })).toBeEnabled();
  await expect(options.getByText("0 means no limit.", { exact: true })).toBeVisible();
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
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete every other account…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete every other account?" });
  await expect(dialog).toContainText("Deletes 2 accounts, other owners included");
  await expect(dialog).toContainText("Only yours stays. This cannot be undone.");
  const confirm = dialog.getByRole("button", { name: "Delete 2 accounts", exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(/WIPE/).fill("WIPE");
  await confirm.click();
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
  await expect(page.getByRole("button", { name: "Add person" })).toBeVisible();
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(0);

  level = "owner";
  users = [people[0]];
  await page.reload();
  await expect(page.getByText("1 person can sign in")).toBeVisible();
  await page.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Delete every other account…", exact: true })).toBeDisabled();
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
  const history = page.getByRole("dialog", { name: "History & publishing" });
  await expect(history.getByText("Hosts are locked to #54.")).toBeVisible();
  await history.getByRole("button", { name: /^#54/ }).click();
  const dialog = page.getByRole("dialog", { name: "Version #54" });
  await expect(dialog).toContainText("stores it as the newest version, and hosts get the latest again.");
  await dialog.getByRole("button", { name: "Make current", exact: true }).click();
  await expect.poll(() => reverts).toEqual([{ version_id: 54 }]);
  // Before the fix the sheet kept "Locked", and its Apply button re-locked the fleet.
  if (!(await history.isVisible())) await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  await expect(history.getByText("Hosts get the latest version.")).toBeVisible();
  await expect(history.getByText(/locked/i)).toHaveCount(0);
});
