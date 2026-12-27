import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

/**
 * Settings regions that used to write their own loading and error lines now
 * use the shared StateBlock (DESIGN.md INT-7): a held answer shows a named
 * loading region, a 403 says "No access" without Retry, and any other failure
 * names the resource and offers Retry.
 */
const regions = [
  { name: "Server history", id: "retention", path: "/admin/server-retention", loading: "Loading server retention", failure: "Could not load server retention" },
  { name: "Agent sessions on the hosts", id: "session-housekeeping", path: "/admin/session-housekeeping", loading: "Loading session housekeeping rules", failure: "Could not load session housekeeping rules" },
] as const;

/** Fixtures first: a route registered later wins, so each test's override goes on top. */
async function openRetention(page: Page, override: (page: Page) => Promise<void>) {
  await installFixtures(page);
  await override(page);
  await page.goto("/admin/settings?group=retention");
}

/** The group with its heading: that stays, whatever became of its rows. */
async function region(page: Page, { id, name }: (typeof regions)[number]) {
  const group = page.locator(`#${id}`);
  await expect(group.getByRole("heading", { name, exact: true })).toBeVisible();
  return group;
}

for (const r of regions) {
  test(`${r.name}: a held answer shows a named loading region`, async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await openRetention(page, (p) => p.route(`**${r.path}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await held;
      return route.fallback();
    }));
    const loading = (await region(page, r)).getByRole("status", { name: r.loading });
    await expect(loading).toBeVisible();
    release();
    await expect(loading).toHaveCount(0);
  });

  test(`${r.name}: a 403 says No access, without Retry`, async ({ page }) => {
    await openRetention(page, (p) => p.route(`**${r.path}`, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 403, json: { status: "error", message: "Forbidden", required_capability: "settings.read" } })
        : route.fallback(),
    ));
    const scope = await region(page, r);
    await expect(scope.getByRole("heading", { name: "No access", exact: true })).toBeVisible();
    await expect(scope.getByText("You need the settings.read capability.", { exact: false })).toBeVisible();
    await expect(scope.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  });

  test(`${r.name}: a failure names the resource and Retry reloads it`, async ({ page }) => {
    let fail = true;
    await openRetention(page, (p) => p.route(`**${r.path}`, (route) =>
      route.request().method() === "GET" && fail
        ? route.fulfill({ status: 500, json: { status: "error", message: "Database unavailable" } })
        : route.fallback(),
    ));
    const scope = await region(page, r);
    const alert = scope.getByRole("alert").filter({ hasText: r.failure });
    await expect(alert).toContainText("Database unavailable");
    fail = false;
    await alert.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(alert).toHaveCount(0);
  });
}

test("a failed auto-compact load names what failed and retries in place", async ({ page }) => {
  await installFixtures(page);
  let fail = true;
  await page.route("**/admin/claude-auto-compact", (route) => {
    if (route.request().method() !== "GET" || !fail) return route.fallback();
    return route.fulfill({ status: 500, json: { status: "error", message: "boom" } });
  });
  // #claude-client opens the Claude tab and its advanced settings, where auto-compact lives.
  await page.goto("/admin/engines?engine=claude#claude-client");
  const section = page.locator("#claude-auto-compact");
  await expect(section.getByRole("alert")).toContainText("Could not load the auto-compact setting.");
  fail = false;
  await section.getByRole("button", { name: "Retry auto-compact" }).click();
  await expect(section.getByRole("alert")).toHaveCount(0);
});
