import { expect, test } from "@playwright/test";
import { fixture, installFixtures } from "./admin-fixtures";

const longHost = "production-cluster-long-name-123456789012345678901234567890.region-with-long-name.example.test";

for (const width of [320, 390, 1440]) {
  test(`host filters and account engine tabs retain their labels and touch areas at ${width}px`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: true });
    const page = await context.newPage();
    await installFixtures(page);
    // Phones keep the host views as rows behind the one Filter button.
    const hosts = width < 640 ? (["/admin/hosts", "radiogroup", "Show hosts", "label"] as const) : (["/admin/hosts", "group", "Show hosts", "button"] as const);
    for (const [path, role, name, item] of [hosts, ["/admin/accounts", "tablist", "Engines", "[role=tab]"] as const]) {
      await page.goto(path);
      if (role === "radiogroup") await page.getByRole("button", { name: "Filter", exact: true }).click();
      const group = page.getByRole(role, { name, exact: true });
      await expect(group).toBeVisible();
      await expect.poll(() => group.evaluate((element, item) => {
        const boundary = element.getBoundingClientRect();
        const controls = [...element.querySelectorAll(item)];
        return controls.length > 1 && controls.every((button) => {
          const area = button.getBoundingClientRect();
          return area.height >= 44 && area.width >= 44 &&
            area.top >= boundary.top - 1 && area.bottom <= boundary.bottom + 1 &&
            area.left >= Math.min(boundary.left, 0) - 1 && area.right <= Math.max(boundary.right, window.innerWidth) + 1 &&
            button.scrollWidth <= button.clientWidth + 1;
        });
      }, item)).toBe(true);
    }
    await context.close();
  });
}

test("a filtered hosts list offers a complete reset without losing sort or unrelated URL state", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/hosts?q=nonexistent-fixture&status=online&flag=vip&filter=secure&sort=attention&dir=desc&context=keep");
  await expect(page.getByText("Nothing matches “nonexistent-fixture”", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Search hosts", exact: true })).toHaveValue("");
  await expect(page.getByRole("link", { name: "console.example.test", exact: true })).toBeVisible();
  await expect.poll(() => {
    const url = new URL(page.url());
    return ["q", "status", "flag", "filter"].some((key) => url.searchParams.has(key));
  }).toBe(false);
  const url = new URL(page.url());
  expect(url.searchParams.get("sort")).toBe("attention");
  expect(url.searchParams.get("dir")).toBe("desc");
  expect(url.searchParams.get("context")).toBe("keep");
});

test("long host identities remain visually readable on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await installFixtures(page, (path) => {
    if (path !== "/admin/hosts") return undefined;
    const data = fixture(path) as { hosts: Array<{ fqdn: string }> };
    return { ...data, hosts: data.hosts.map((host) => ({ ...host, fqdn: longHost })) };
  });
  await page.goto("/admin/hosts");
  const identity = page.getByRole("link", { name: longHost, exact: true }).filter({ visible: true });
  await expect(identity).toBeVisible();
  expect(await identity.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  expect((await identity.boundingBox())!.height).toBeGreaterThan(44);
});

test("account totals distinguish unavailable data from a confirmed empty pool", async ({ page }) => {
  await installFixtures(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/admin/accounts", async (route) => {
    if (!route.request().headers().accept?.includes("application/json")) return route.continue();
    await gate;
    return route.fulfill({ status: 503, json: { status: "error", message: "Account backend unavailable" } });
  });
  const summary = page.getByTestId("account-summary");
  const empty = page.getByText(/^No .+ accounts$/);
  await page.goto("/admin/accounts");
  // The list's loading state comes first; the policy and scopes sections below may still be loading too.
  await expect(page.getByRole("status", { name: "Loading", exact: true }).first()).toBeVisible();
  await expect(summary).toHaveCount(0);
  release();
  await expect(page.getByText("Could not load accounts: Account backend unavailable", { exact: true })).toBeVisible();
  await expect(summary).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await page.unroute("**/admin/accounts");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  // A confirmed empty pool is said once, by the table; there is nothing to sum up above it.
  await expect(empty).toBeVisible();
  await expect(page.getByText(/Account backend unavailable/)).toHaveCount(0);
  await expect(summary).toHaveCount(0);
});

test("failed account refresh retains and labels the last successful counts", async ({ page }) => {
  await installFixtures(page, (path) => path === "/admin/accounts" ? { accounts: ["Retained account", "Second login"].map((label, index) => ({
    id: index + 1, engine: "codex", label, state: "enabled", verification_state: "verified",
    verification_checked_at: "2026-10-27T10:00:00Z", generation: 1, refresh_state: "idle", usage: { supported: false }, sessions: [],
  })) } : path === "/admin/accounts/1/verify" ? { verification_state: "verified" } : undefined);
  await page.goto("/admin/accounts");
  await expect(page.getByRole("row", { name: /Retained account/ })).toBeVisible();
  const tab = page.getByRole("tab", { name: /^Codex/ });
  await expect(tab).toContainText("2");
  await page.route("**/admin/accounts", (route) => {
    if (!route.request().headers().accept?.includes("application/json")) return route.continue();
    return route.fulfill({ status: 503, json: { status: "error", message: "Account refresh unavailable" } });
  });
  await page.getByRole("button", { name: "Actions for Retained account", exact: true }).click();
  await page.getByRole("menuitem", { name: "Verify", exact: true }).click();
  await expect(page.getByText("Showing the last successful load.", { exact: true })).toBeVisible();
  // The failure is said once, above the accounts it left standing.
  await expect(page.getByText(/Account refresh unavailable/)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Retry accounts" })).toBeVisible();
  await expect(tab).toContainText("2");
  await expect(page.getByRole("row", { name: /Retained account|Second login/ })).toHaveCount(2);
});
