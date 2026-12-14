import { test, expect } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

/**
 * The Activity page used to filter the newest 500 rows in the browser, so a
 * window or a search silently covered only part of the log. The server filters
 * and pages now; these specs fail if the page goes back to filtering locally.
 */
test("Activity asks the server for filters and says what it covers", async ({ page }) => {
  await installFixtures(page);
  const urls: string[] = [];
  await page.route("**/admin/logs?*", async (route) => {
    const url = new URL(route.request().url());
    urls.push(url.search);
    const old = url.searchParams.get("q") === "ancient";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        status: "ok",
        data: {
          logs: old
            ? [{ id: 1, host_id: null, action: "admin.skill.update", details: "{}", created_at: "2026-01-02T00:00:00.000Z" }]
            : [{ id: 2, host_id: null, action: "host.pruned", details: "{}", created_at: "2026-10-01T00:00:00.000Z" }],
          total: old ? 1 : 120,
          action_groups: [{ value: "host", count: 100 }, { value: "admin", count: 20 }],
          oldest_at: "2026-01-02T00:00:00.000Z",
        },
      }),
    });
  });

  await page.goto("/admin/activity");
  await expect(page.getByText("120 changes")).toBeVisible();
  await expect(page.getByText(/Searches the whole log, back to/)).toBeVisible();
  await expect(page.getByText("Page 1 of 3")).toBeVisible();
  expect(urls[0]).toBe("?limit=50&offset=0");

  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 3")).toBeVisible();
  expect(urls.at(-1)).toBe("?limit=50&offset=50");

  await page.getByPlaceholder("Search changes").fill("ancient");
  await expect(page.getByText("1 change", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("admin.skill.update").first()).toBeVisible();
  expect(urls.at(-1)).toBe("?limit=50&offset=0&q=ancient");

  await page.getByRole("combobox", { name: "Time window" }).click();
  await page.getByRole("option", { name: "Last 7 days" }).click();
  await expect.poll(() => urls.at(-1)).toContain("window=7d");
});

test("the fleet changelog names the card, picks projects from a list and never draws a fix as an error", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/project-changelog");
  await expect(page.getByRole("link", { name: "#12 Pin the runner base" })).toBeVisible();
  await expect(page.getByText("Newest first; a search sorts by relevance.")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Project" })).toBeVisible();
  await expect(page.getByPlaceholder("Project slug")).toHaveCount(0);
  const fix = page.getByText("fix", { exact: true }).first();
  await expect(fix).toBeVisible();
  await expect(fix).not.toHaveClass(/destructive/);
});
