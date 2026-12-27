import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test("unknown project coordination state cannot be changed", async ({ page }) => {
  await page.route("**/admin/projects/state", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "State temporarily unavailable" }) }));
  await page.goto("/admin/projects");
  await expect(page.getByText("Could not load the project coordination state: State temporarily unavailable", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry coordination state" })).toBeVisible();
  // The switch sits in the project settings and stays out of reach until its state is known.
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Project settings" });
  await expect(settings.getByRole("switch", { name: "Enable project coordination", exact: true })).toBeDisabled();
  await expect(settings.getByRole("button", { name: "Retry coordination state" })).toBeVisible();
});

test("a delayed card create keeps its title and sends one request", async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  await page.route("**/admin/board/op/participate/board_card_create", async route => {
    sent.push(String((route.request().postDataJSON() as Record<string, unknown>).request_id));
    await gate;
    await route.fallback();
  });
  await page.goto("/admin/projects/fleet-console/board");
  await page.getByRole("button", { name: "New card", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New card" });
  const title = dialog.getByLabel("Title");
  await title.fill("First card");
  await dialog.getByRole("button", { name: "Create card", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Creating…" })).toBeDisabled();
  await expect(title).toHaveValue("First card");
  release();
  await expect(page).toHaveURL(/card=6/);
  expect(sent).toHaveLength(1);
});

test("reset without a token explains recovery before password entry", async ({ page }) => {
  await page.goto("/admin/password/reset?token=%20");
  await expect(page.getByText("This reset link is missing its token.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("New password", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Request a new link" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to sign in" })).toBeVisible();
});

test("retrying a failed background setup check preserves a project draft", async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let recovered = false;
  await page.route("**/admin/setup/status", async route => {
    if (recovered) return route.fallback();
    await gate;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "Probe failed" }) });
  });
  await page.goto("/admin/projects/fleet-console/board");
  const title = page.getByRole("textbox", { name: "Search cards", exact: true });
  await title.fill("Retained while setup is unreachable");
  release();
  await expect(page.getByText("Setup status unavailable:", { exact: false })).toBeVisible();
  await expect(title).toHaveValue("Retained while setup is unreachable");
  recovered = true;
  const checked = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/admin/setup/status" && response.status() === 200);
  await page.getByRole("button", { name: "Retry setup check" }).click();
  await checked;
  await expect(page.getByRole("button", { name: "Retry setup check" })).toHaveCount(0);
  await expect(title).toHaveValue("Retained while setup is unreachable");
});

test("failed transfer audit is not presented as empty history", async ({ page }) => {
  let attempts = 0;
  let recovered = false;
  await page.route("**/admin/transfers/*/events", route => {
    attempts += 1;
    return route.fulfill({ status: recovered ? 200 : 503, contentType: "application/json", body: JSON.stringify(recovered ? { events: [] } : { message: "Audit unavailable" }) });
  });
  await page.route("**/admin/transfers", route => {
    if (!route.request().headers().accept?.includes("application/json")) return route.continue();
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ transfers: [{ id: "audit-fixture", name: "build-linux-amd64.tar.gz", status: "live", size_bytes: 1024, download_count: 0, expires_at: "2026-12-01T00:00:00Z", uploaded_by: "Fixture agent", mime_type: "application/gzip" }] }) });
  });
  await page.goto("/admin/transfers");
  await page.getByRole("button", { name: "build-linux-amd64.tar.gz", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry audit trail", exact: true })).toBeVisible();
  await expect(page.getByText("Nothing recorded yet.", { exact: true })).toHaveCount(0);
  const failedAttempts = attempts;
  recovered = true;
  await page.getByRole("button", { name: "Retry audit trail", exact: true }).click();
  await expect(page.getByText("Nothing recorded yet.", { exact: true })).toBeVisible();
  expect(attempts).toBe(failedAttempts + 1);
});
