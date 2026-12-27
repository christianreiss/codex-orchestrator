import { expect, test } from "@playwright/test";
import { manualManifest } from "./manual-manifest";
import { installFixtures } from "./admin-fixtures";

const setupSteps = ["infrastructure", "owner", "engines", "auth", "defaults", "policy", "modules", "collaboration", "host"];

for (const colorScheme of ["light", "dark"] as const) {
  test(`account sections, their controls and the theme choice remain reachable at 320px in ${colorScheme}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, colorScheme });
    const page = await context.newPage();
    await installFixtures(page, path => path === "/admin/theme" ? { theme: colorScheme } : undefined);
    const heading = (id: string, name: string) => page.locator(`#${id}`).getByRole("heading", { name, exact: true });
    // The address of a section opens the page at it, on every phone width.
    await page.goto("/admin/account#devices");
    await page.evaluate(() => document.fonts.ready);
    await expect(heading("devices", "Companion devices")).toBeInViewport();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 568 });
      for (const [id, name] of [["security", "Passkeys"], ["appearance", "Appearance"], ["devices", "Companion devices"]] as const) {
        await page.goto(`/admin/account#${id}`);
        await expect(heading(id, name)).toBeInViewport();
      }
    }
    await page.setViewportSize({ width: 320, height: 568 });
    // Every option of the theme is a target of its own with its whole name in it.
    const options = page.getByRole("radiogroup", { name: "Theme" }).locator("label");
    await expect(options).toHaveCount(3);
    let previousRight = 0;
    for (const option of await options.all()) {
      const bounds = await option.evaluate(element => {
        const control = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        return { left: control.left, right: control.right, height: control.height, fits: text.left >= control.left - 1 && text.right <= control.right + 1 };
      });
      expect(bounds.fits, "the name fits its own option").toBe(true);
      expect(bounds.left, "options do not overlap").toBeGreaterThanOrEqual(previousRight);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      previousRight = bounds.right;
    }
    for (const name of ["Add passkey", "Remove Operator laptop", "Pair companion device"]) {
      const box = (await page.getByRole("button", { name, exact: true }).boundingBox())!;
      expect(box.height, name).toBeGreaterThanOrEqual(44);
      expect(box.width, name).toBeGreaterThanOrEqual(44);
    }
    // Arrow keys choose, as in every group of radios.
    const [current, next] = colorScheme === "light" ? ["Light", "Dark"] : ["Dark", "System"];
    await page.getByRole("radio", { name: current, exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: next, exact: true })).toBeFocused();
    await expect(page.getByRole("radio", { name: next, exact: true })).toBeChecked();
    expect(await page.locator("main").evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2);
    await context.close();
  });
}

test("completed setup steps stay inside their local rail at phone widths", async ({ browser }) => {
  test.setTimeout(60_000);
  for (const width of [320, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    await installFixtures(page, path => path === "/admin/setup/status" ? {
      setup_complete: true, critical_complete: true, owner_created: true,
      checks: [{ id: "runner", label: "Authentication runner", ok: true, critical: true, detail: "Runner reachable" }],
      configured_engines: ["codex", "claude", "grok", "kimi"], default_engines: ["codex", "claude", "grok", "kimi"],
      canonical_auth: { codex: false, claude: false, grok: false, kimi: false }, hosts: { total: 0, synced: 0 },
      public_base_url: "https://console.example.test", warnings: [], next_actions: [],
      wizard: { completed_at: null, dismissed_at: null, last_step: "host", engines: ["codex", "claude", "grok", "kimi"] },
    } : undefined);
    for (const step of setupSteps) {
      await page.goto(`/admin/setup?step=${step}`);
      // On a phone the steps are one line with the progress; its button unfolds the rail.
      const unfold = page.getByRole("button", { name: /^Step \d of 9: all steps$/ });
      const rail = page.getByRole("navigation", { name: "Setup steps" });
      await expect(unfold).toHaveAttribute("aria-expanded", "false");
      await expect(rail).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${step} at ${width}px`).toBeLessThanOrEqual(2);
      await unfold.click();
      await expect(rail.locator('[aria-current="step"]')).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${step} at ${width}px, unfolded`).toBeLessThanOrEqual(2);
      expect(await rail.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2);
    }
    const lastStep = page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: "First host", exact: true });
    await lastStep.focus();
    // Firefox rounds scroll offsets to whole pixels while preserving fractional
    // layout bounds; allow at most one CSS pixel at the control's outer edge.
    await expect.poll(async () => lastStep.evaluate(element => {
      const control = element.getBoundingClientRect();
      const rail = element.closest("nav")!.getBoundingClientRect();
      return Math.max(rail.left - control.left, control.right - rail.right, rail.top - control.top, control.bottom - rail.bottom);
    })).toBeLessThanOrEqual(1);
    const labelInsideRail = await lastStep.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const label = range.getBoundingClientRect();
      const rail = element.closest("nav")!.getBoundingClientRect();
      return label.left >= rail.left && label.right <= rail.right && label.top >= rail.top && label.bottom <= rail.bottom;
    });
    expect(labelInsideRail).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(2);
    await context.close();
  }
});

test("a direct manual article precedes optional browsing on phones", async ({ page }) => {
  await installFixtures(page);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/admin/manual/accounts");
  const article = page.locator("article .md-prose");
  await expect(article).not.toBeEmpty();
  expect((await article.boundingBox())!.y).toBeLessThan(600);
  await expect(page.getByRole("link", { name: "Back to Manual", exact: true })).toHaveAttribute("href", "/admin/manual");
  const search = page.getByRole("searchbox", { name: "Search the manual" });
  const browse = page.getByRole("button", { name: "Browse manual", exact: true });
  await expect(search).toHaveCount(0);
  await browse.focus();
  await page.keyboard.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Manual", exact: true });
  await expect(search).toBeVisible();
  await expect(sheet.getByRole("link", { name: "Accounts", exact: true })).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(browse).toBeFocused();
  // Picking an article closes the list and shows it.
  await browse.click();
  await sheet.getByRole("link", { name: "Secrets", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Secrets", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(browse).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Manual navigation" }).getByRole("searchbox", { name: "Search the manual" })).toBeVisible();
});

test("the manual finds articles by name and by their text, keeps the search in the address and leads on to the next one", async ({ page }) => {
  await installFixtures(page);
  await page.route("**/admin/manual/search?*", (route) => route.fulfill({ json: { query: "lease", hits: [{ slug: "git-director", title: "Git merges", category: "Between agents", score: 2, snippet: "…until the **lease** runs out…" }] } }));
  await page.goto("/admin/manual?q=secrets");
  const search = page.getByRole("searchbox", { name: "Search the manual" });
  await expect(search).toHaveValue("secrets");
  await expect(page.getByRole("list", { name: "Articles found" }).getByRole("link", { name: "Secrets", exact: true })).toBeVisible();
  const mentioned = page.getByRole("region", { name: "Also mentioned in" });
  await expect(mentioned.getByRole("listitem").filter({ hasText: "Git merges" })).toContainText("until the lease runs out");

  await search.fill("lease");
  await expect(page).toHaveURL(/\/admin\/manual\?q=lease$/);
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/manual$/);
  await expect(page.getByRole("region", { name: "Start here" })).toBeVisible();

  // Enter opens the first article found.
  await search.fill("secrets");
  await search.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Secrets", exact: true })).toBeVisible();
  const { articles } = manualManifest();
  const next = articles[articles.findIndex((article) => article.slug === "secrets") + 1]!;
  await page.getByRole("navigation", { name: "Previous and next article" }).getByRole("link", { name: `Next ${next.title}` }).click();
  await expect(page.getByRole("heading", { level: 1, name: next.title, exact: true })).toBeVisible();
});
