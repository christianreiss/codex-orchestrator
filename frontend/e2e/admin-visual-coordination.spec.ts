import { expect, test } from "@playwright/test";
import { fixture, installFixtures } from "./admin-fixtures";
import { settled } from "./settled";

for (const width of [320, 1440]) {
  test(`chat file pickers have visible focus and touch targets at ${width}px`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: true, reducedMotion: "reduce" });
    const page = await context.newPage();
    await installFixtures(page, (path) => {
      if (path !== "/admin/agent-sessions") return undefined;
      const data = structuredClone(fixture(path));
      const sessions = data.sessions as Record<string, unknown>[];
      const now = new Date().toISOString();
      data.generated_at = now;
      Object.assign(sessions[0], { presence: "listening", relay_ready: true, relay_enabled: true, relay_heartbeat_at: now });
      return data;
    });
    await page.goto("/admin/agents?session=11111111-1111-4111-8111-111111111111");
    const picker = page.getByRole("button", { name: "Add attachments" });
    for (const name of ["Attach files", "Photo"]) {
      const input = page.getByLabel(name, { exact: true });
      await picker.click();
      await settled(page.locator("[data-popover-content]"));
      await page.getByRole("button", { name: "Record audio" }).focus();
      const label = input.locator("..");
      await expect(input).toBeEnabled();
      const bounds = await label.boundingBox();
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      const unfocusedShadow = await label.evaluate((element) => getComputedStyle(element).boxShadow);
      await input.focus();
      await expect(input).toBeFocused();
      const focusedShadow = await label.evaluate((element) => getComputedStyle(element).boxShadow);
      expect(focusedShadow).not.toBe(unfocusedShadow);
      expect(focusedShadow).not.toBe("none");
      const chooser = page.waitForEvent("filechooser");
      await input.press("Enter");
      await (await chooser).setFiles([]);
      await expect(picker).toHaveAttribute("aria-expanded", "false");
    }
    await context.close();
  });
}

for (const width of [320, 1440]) {
  test(`message filters explain their current values before opening at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    // The log with its text holds a delivery too: over an empty one there is no filter to look at.
    await installFixtures(page, (path) => (path === "/admin/agent-messaging/messages/read" ? fixture("/admin/agent-messaging/messages") : undefined));
    await page.goto("/admin/agent-messaging");
    // One button says how many filters are set; the menu behind it shows their values.
    const filter = page.getByRole("button", { name: /^Filter/ });
    const menu = page.locator("[data-popover-content]");
    const close = async () => { await page.keyboard.press("Escape"); await expect(menu).toHaveCount(0); };
    const show = (section: string) => page.getByRole("navigation", { name: "Messaging sections" }).getByRole("link", { name: section }).click();
    await expect(filter).toHaveAccessibleName("Filter");
    await filter.click();
    await expect(menu.getByRole("radio", { name: "All", exact: true })).toBeChecked();
    await menu.getByRole("radio", { name: "Open", exact: true }).click();
    await close();
    await expect(filter).toHaveAccessibleName("Filter, 1 set");
    await show("Deliveries");
    await expect(filter).toHaveAccessibleName("Filter");
    await filter.click();
    const delivery = menu.getByRole("combobox", { name: "State", exact: true });
    await expect(delivery).toHaveText("Any state");
    await delivery.click();
    await page.getByRole("option", { name: "Queued", exact: true }).click();
    await expect(delivery).toHaveText("Queued");
    await close();
    await expect(page).toHaveURL(/message_status=queued/);
    await page.reload();
    await expect(filter).toHaveAccessibleName("Filter, 1 set");
    await filter.click();
    await expect(delivery).toHaveText("Queued");
    await close();
    await show("Conversations");
    await filter.click();
    await expect(menu.getByRole("radio", { name: "Open", exact: true })).toBeChecked();
    await close();
    await show("Addresses");
    await expect(filter).toHaveCount(0);
    await show("Groups");
    await expect(page).toHaveURL(/view=groups/);
  });

  test(`board holder and due date keep their label at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installFixtures(page);
    // The board view, also on a phone, so the tiles are measured rather than the list.
    await page.goto("/admin/projects/fleet-console/board?view=board&lane=coding");
    const held = page.locator('[data-lane="coding"] [data-card="2"]');
    await held.scrollIntoViewIfNeeded();
    // A lease names its holder and role; a disconnected holder's lease says when it ends, in plain words.
    await expect(held.getByText(/^Vivien · code · Hold ends /)).toBeVisible();

    await page.goto("/admin/projects/fleet-console/board?view=board&lane=questions");
    const due = page.locator('[data-lane="questions"] [data-card="3"]').getByText(/^Due /);
    const dueSpacing = await due.evaluate((element) => {
      const label = document.createRange();
      label.setStart(element.firstChild!, 0);
      label.setEnd(element.firstChild!, 3);
      const labelBounds = label.getBoundingClientRect();
      const dateBounds = element.querySelector("time")!.getClientRects()[0];
      return { sameLine: Math.abs(labelBounds.top - dateBounds.top) < 1, gap: dateBounds.left - labelBounds.right };
    });
    expect(dueSpacing.sameLine).toBe(true);
    expect(dueSpacing.gap).toBeGreaterThan(1);
  });
}
