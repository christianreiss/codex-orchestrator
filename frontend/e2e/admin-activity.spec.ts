import { test, expect } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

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
  // The end of the list says how much there is and how far back it goes: the whole log, not the newest rows.
  await expect(page.getByText(/^120 changes since .*2026$/)).toBeVisible();
  await expect(page.getByText("Page 1 of 3")).toBeVisible();
  expect(urls[0]).toBe("?limit=50&offset=0");

  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 3")).toBeVisible();
  expect(urls).toContain("?limit=50&offset=50");

  await page.getByPlaceholder("Search changes").fill("ancient");
  await expect(page.getByRole("search").getByText("1 change", { exact: true })).toBeVisible();
  // A change is a sentence; opened, it still names the action it was recorded as.
  await page.getByRole("button", { name: /^Skill/ }).click();
  await expect(page.getByText("admin.skill.update", { exact: true })).toBeVisible();
  expect(urls.at(-1)).toBe("?limit=50&offset=0&q=ancient");

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("radio", { name: "Last 7 days" }).click();
  await expect.poll(() => urls.at(-1)).toContain("window=7d");
  await expect(page.getByRole("button", { name: "Filter, 1 set" })).toBeVisible();
});

test("new changes arrive at the top, and wait while somebody reads", async ({ page }) => {
  await installFixtures(page);
  const emit = await installOwnerUpdates(page);
  const entry = (id: number, fqdn: string) => ({ id, host_id: null, action: "host.created", details: JSON.stringify({ fqdn }), created_at: new Date().toISOString() });
  let logs = [entry(1, "first.example.test")];
  await page.route("**/admin/logs?*", (route) => route.fulfill({ json: { status: "ok", data: { logs, total: logs.length, action_groups: [], oldest_at: "2026-01-02T00:00:00.000Z" } } }));
  const change = async (id: number, fqdn: string) => { logs = [entry(id, fqdn), ...logs]; await emit("host.updated", { host_id: 1 }); };

  await page.goto("/admin/activity");
  const rows = page.locator("[data-entry]");
  await expect(rows).toHaveCount(1);
  // Nobody reads yet: the new change simply takes its place.
  await change(2, "second.example.test");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("second.example.test");

  // Somebody reads an entry: nothing moves until they ask for it.
  const reading = page.getByRole("button", { name: /first\.example\.test/ });
  await reading.click();
  await expect(reading).toHaveAttribute("aria-expanded", "true");
  await change(3, "third.example.test");
  const arrived = page.getByRole("button", { name: "1 new change", exact: true });
  await expect(arrived).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(reading).toHaveAttribute("aria-expanded", "true");
  await arrived.click();
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText("third.example.test");
  await expect(arrived).toHaveCount(0);
});

test("an empty log has nothing to search or to filter, and a search without a match keeps its field", async ({ page }) => {
  await installFixtures(page);
  let log: unknown[] = [];
  await page.route("**/admin/logs?*", (route) => {
    const found = new URL(route.request().url()).searchParams.get("q") ? [] : log;
    return route.fulfill({ json: { status: "ok", data: { logs: found, total: found.length, action_groups: [], oldest_at: null } } });
  });
  const search = page.getByPlaceholder("Search changes");
  await page.goto("/admin/activity");
  await expect(page.getByText("No changes yet", { exact: true })).toBeVisible();
  await expect(search).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Filter", exact: true })).toHaveCount(0);

  log = [{ id: 1, host_id: null, action: "host.pruned", details: "{}", created_at: "2026-10-01T00:00:00.000Z" }];
  await page.reload();
  await search.fill("nowhere");
  await expect(page.getByText("Nothing matches “nowhere”", { exact: true })).toBeVisible();
  await expect(search).toHaveValue("nowhere");
  await search.fill("");
  await expect(page.locator("[data-entry]")).toHaveCount(1);
  await expect(search).toBeVisible();
});

test("the fleet changelog names the card, picks projects from a list and never draws a fix as an error", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/project-changelog");
  await expect(page.getByRole("link", { name: "#12 Pin the runner base" })).toBeVisible();
  // The days say the order; a search says that it is sorted differently.
  await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
  await page.getByPlaceholder("Search changelog").fill("base");
  await expect(page.getByRole("heading", { name: "Best matches first", level: 2 })).toBeVisible();
  await page.getByPlaceholder("Search changelog").fill("");
  await expect(page.getByRole("combobox", { name: "Project" })).toBeVisible();
  await expect(page.getByPlaceholder("Project slug")).toHaveCount(0);
  const fix = page.getByText("Fix", { exact: true }).first();
  await expect(fix).toBeVisible();
  await expect(fix).not.toHaveClass(/destructive/);
});
