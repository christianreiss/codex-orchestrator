import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { fixture, installFixtures } from "./admin-fixtures";

/** The console's frame: where you are, what is true for the whole console, and how it behaves on small screens and with large text. */

const LONG = "a-long-project-name-that-must-remain-readable-on-touch-and-keyboard";
async function shell(page: import("@playwright/test").Page) {
  await installFixtures(page, (path) => {
    if (path === "/admin/feedback/summary") return { open: 1234, in_progress: 0, blocked: 12 };
    if (path === "/admin/hosts/insecure") return { hosts: [], fleet_window: { open: true, until: new Date(Date.now() + 600000).toISOString() } };
    if (path === "/admin/theme") return { theme: "auto" };
    if (path.startsWith(`/admin/projects/${LONG}`)) return fixture(path.replace(LONG, "fleet-console"));
    return undefined;
  });
}

for (const width of [320, 390, 768, 1440]) for (const theme of ["light", "dark"] as const) {
  test(`shell ${width} ${theme}: the place is readable and the console's states stand in the navigation`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await shell(page);
    await page.goto(`/admin/projects/${LONG}/board`);
    const header = page.getByRole("main").locator("header.page-header");
    await expect(header.getByRole("heading", { level: 1 })).toBeVisible();
    // From md the trail stands before the name; a phone has one step back instead.
    if (width >= 768) {
      const crumbs = header.getByRole("navigation", { name: "Breadcrumb" });
      await expect(crumbs.getByRole("link", { name: "Projects", exact: true })).toBeVisible();
      for (const li of await crumbs.locator("li").all()) expect(await li.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1);
    } else {
      await expect(header.getByRole("navigation", { name: "Breadcrumb" })).toBeHidden();
      await expect(header.getByRole("link", { name: /^Back to / })).toBeVisible();
    }
    // Open access for all hosts is said once: at the foot of the sidebar, or in the line above the phone's tabs.
    const open = page.getByTestId("shell-fleet-access").filter({ visible: true });
    await expect(open).toHaveCount(1);
    await expect(open).toHaveAttribute("title", /^Open access for all hosts until /);
    // What waits for the operator's decision is counted at Feedback; reports nobody took yet are not a call to action.
    if (width < 768) await page.getByRole("button", { name: /^More: open navigation menu/ }).click();
    const feedback = page.getByRole("link", { name: /^Feedback/ }).filter({ visible: true });
    await expect(feedback).toContainText("12 reports need a decision");
    await expect(feedback).not.toContainText("1234");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const result = await new AxeBuilder({ page }).include(width < 768 ? '[role="dialog"]' : "aside").analyze();
    expect(result.violations).toEqual([]);
    await page.screenshot({ path: info.outputPath(`shell-${width}-${theme}.png`), fullPage: true });
  });
}

test("the narrow sidebar explains its icons on keyboard focus, and its labels reflow at 200% text", async ({ page }, info) => {
  await page.setViewportSize({ width: 800, height: 1000 });
  await shell(page);
  await page.goto("/admin/dashboard");
  const nav = page.getByRole("navigation", { name: "Primary navigation", exact: true });
  const agents = nav.getByRole("link", { name: "Agents", exact: true });
  await nav.getByRole("link", { name: "Overview", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(agents).toBeFocused();
  await expect(page.getByRole("tooltip").filter({ hasText: "Agents" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("rail-keyboard-tooltip.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  for (const link of await nav.getByRole("link").all()) {
    await link.scrollIntoViewIfNeeded();
    expect(await link.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.screenshot({ path: info.outputPath("sidebar-text-200-percent.png"), fullPage: true });
});

test("the appearance is one visible button, and choosing closes its menu", async ({ page }) => {
  await shell(page);
  await page.goto("/admin/dashboard");
  const aside = page.getByRole("complementary", { name: "Fleet workspace" });
  const appearance = aside.getByRole("button", { name: /^Appearance: / });
  await expect(appearance).toHaveAccessibleName("Appearance: System");
  await appearance.click();
  await expect(page.getByRole("menuitemradio", { name: "System", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(appearance).toBeFocused();
  await appearance.click();
  await page.getByRole("menuitemradio", { name: "Dark", exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(appearance).toHaveAccessibleName("Appearance: Dark");
  await expect(page.locator("html")).toHaveClass(/dark/);
});

test("the sidebar's rows share one height, and what is normal takes no room", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await shell(page);
  await page.goto("/admin/activity");
  const aside = page.getByRole("complementary", { name: "Fleet workspace" });
  // This fixture switches live updates off: the one connection state that needs a reload says so.
  const paused = aside.getByTestId("shell-connection");
  await expect(paused).toHaveText("Updates paused Reload");
  await expect(paused).toHaveClass(/text-warning/);
  const rows = [paused, aside.getByTestId("shell-fleet-access"), aside.getByRole("link", { name: "Overview", exact: true }), aside.getByRole("link", { name: "Hosts", exact: true })];
  const heights = new Set<number>();
  for (const row of rows) heights.add(Math.round((await row.boundingBox())!.height));
  expect(heights.size).toBe(1);
  // Everything of the person signed in is behind one button; the manual and the appearance stay in view.
  await expect(aside.getByRole("link", { name: "Manual", exact: true })).toBeVisible();
  await aside.getByRole("button", { name: /Account menu for/ }).click();
  const menu = page.getByRole("menu");
  for (const name of ["My account", "Password & passkeys", "Companion devices", "Manual", "Keyboard shortcuts", "Sign out"]) {
    await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
  }
  await menu.getByRole("menuitem", { name: "Keyboard shortcuts", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Keyboard shortcuts");
});

test("the list of pages fits without scrolling, below the switch to the chat", async ({ page }) => {
  await shell(page);
  await page.goto("/admin/activity");
  const nav = page.getByRole("navigation", { name: "Primary navigation", exact: true });
  await expect(nav.getByRole("link", { name: "Hosts", exact: true })).toBeVisible();
  // Two status lines stand below the list in this fixture; without them it fits a lower window too.
  for (const height of [1000, 910, 860]) {
    await page.setViewportSize({ width: 1440, height });
    await expect.poll(() => nav.evaluate((el) => el.scrollHeight - el.clientHeight), { message: `${height} px` }).toBeLessThanOrEqual(0);
    // WCAG 2.5.8: a target is at least 24 px high.
    expect((await nav.getByRole("link").first().boundingBox())!.height).toBeGreaterThanOrEqual(24);
  }
});

test("the highlight stays on the current page's row while the window gets lower and higher", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await shell(page);
  await page.goto("/admin/settings");
  const nav = page.getByRole("navigation", { name: "Primary navigation", exact: true });
  await expect(nav.locator("[aria-current]")).toHaveCount(1);
  const distance = () => nav.evaluate((host) => {
    const row = host.querySelector("[aria-current]")!.getBoundingClientRect();
    const mark = host.querySelector(":scope > span[aria-hidden]")!.getBoundingClientRect();
    return Math.max(Math.abs(row.top - mark.top), Math.abs(row.height - mark.height));
  });
  // Lower windows get lower rows and headings (app.css).
  for (const height of [960, 860, 800, 960]) {
    await page.setViewportSize({ width: 1440, height });
    await expect.poll(distance, `${height}px high`).toBeLessThanOrEqual(1);
  }
});

test("a live connection that never settles is named after the grace period, as information", async ({ page }) => {
  await shell(page);
  // Nothing listens on the discard port, so the client keeps failing and retrying.
  await page.route("**/admin/ws/info", (route) => route.fulfill({ json: { enabled: true, url: "ws://127.0.0.1:9/never" } }));
  await page.goto("/admin/dashboard");
  const aside = page.getByRole("complementary", { name: "Fleet workspace" });
  await expect(aside.getByRole("status")).not.toHaveText("Live updates connected");
  const state = aside.getByTestId("shell-connection");
  await expect(state).toHaveText(/^(Connecting|Reconnecting)$/);
  // It repairs itself, so it is information, not a warning or failure (C1, OVERVIEW-17).
  await expect(state).not.toHaveClass(/destructive|warning/);
});

test("a phone's header stays one compact line, and Skip to content shows its focus", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await installFixtures(page);
  await page.goto("/admin/dashboard");
  const header = page.getByRole("main").locator("header.page-header");
  expect((await header.boundingBox())!.height).toBeLessThanOrEqual(60);
  await page.getByRole("link", { name: "Skip to content" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toBeFocused();
  expect(await page.locator("main").evaluate((n) => getComputedStyle(n).boxShadow)).not.toBe("none");
});

test("a draft survives the way from a settings group over the index and back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await shell(page);
  await page.goto("/admin/settings?group=retention");
  const marker = await page.getByRole("main").locator(".page").first().evaluateHandle((element) => element.closest("main")!.querySelector(".page")!.parentElement);
  await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/settings$/);
  // The page stays mounted: the element that holds it is still the same one.
  expect(await marker.evaluate((element) => !!element && element.isConnected)).toBe(true);
});
