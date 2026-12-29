/** Console and Iris Chat are one frame: the same sidebar, a switch at its head, and only what they hold changes. */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { CHAT_ID, STATUS, chatServer } from "./chat-fixtures";

const modes = (page: Page) => page.getByRole("navigation", { name: "Console or chat" }).filter({ visible: true });
const toChat = (page: Page) => modes(page).getByRole("link", { name: "Chat", exact: true });
const toConsole = (page: Page) => modes(page).getByRole("link", { name: "Console", exact: true });
const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });

test.beforeEach(async ({ page }) => { await installFixtures(page); await chatServer(page); });

/** Everything of the frame that must not move: the sidebar, what stands in its head and foot, and the panel. */
async function frame(page: Page) {
  const side = page.locator("aside.sidebar-surface");
  const parts = {
    side, name: side.getByRole("link", { name: "Iris", exact: true }), modes: modes(page),
    account: side.getByRole("button", { name: /Account menu for/ }), appearance: side.getByRole("button", { name: /^Appearance/ }), panel: page.locator("#main-content"),
  };
  const at: Record<string, number[]> = {};
  for (const [name, part] of Object.entries(parts)) {
    const box = (await part.boundingBox())!;
    at[name] = [box.x, box.y, box.width, box.height].map(Math.round);
  }
  return at;
}

for (const [name, width, folded] of [["open", 1440, false], ["folded", 1440, true], ["on a tablet", 900, false]] as const) {
  test(`the frame stands still while the mode changes, ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    if (folded) await page.addInitScript(() => localStorage.setItem("console:sidebar", "rail"));
    await page.goto("/admin/dashboard");
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    await expect(toConsole(page)).toHaveAttribute("aria-current", "true");
    const console = await frame(page);
    expect(console.side![2]).toBe(width === 1440 && !folded ? 256 : 60);
    await page.locator("aside.sidebar-surface").evaluate((node) => { (node as HTMLElement).dataset.same = "yes"; });
    await toChat(page).click();
    await expect(field(page)).toBeVisible();
    await expect(toChat(page)).toHaveAttribute("aria-current", "true");
    expect(await frame(page)).toEqual(console);
    // Not a second sidebar that looks the same: the very one.
    await expect(page.locator("aside.sidebar-surface")).toHaveAttribute("data-same", "yes");
    await toConsole(page).click();
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    expect(await frame(page)).toEqual(console);
  });
}

test("the switch leads back to where one was, filters included, and to the start of the open mode", async ({ page }) => {
  await page.goto("/admin/hosts?status=online");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await toChat(page).click();
  await expect(page).toHaveURL(/\/admin\/chat$/);
  await page.getByRole("navigation", { name: "Conversations" }).getByRole("link", { name: "Nightly backups with systemd" }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/chat/${CHAT_ID}$`));
  await toConsole(page).click();
  await expect(page).toHaveURL(/\/admin\/hosts\?status=online$/);
  await toChat(page).click();
  await expect(page).toHaveURL(new RegExp(`/admin/chat/${CHAT_ID}$`));
  await expect(page.getByRole("article", { name: "Answer" })).toBeVisible();
  await toChat(page).click();
  await expect(page).toHaveURL(/\/admin\/chat$/);
});

test("the keyboard switches from inside a draft and keeps it, but not past an open dialog", async ({ page }) => {
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await field(page).fill("Half a thought");
  await page.keyboard.press("Control+j");
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  await page.keyboard.press("Control+j");
  await expect(page).toHaveURL(new RegExp(`/admin/chat/${CHAT_ID}$`));
  await expect(field(page)).toHaveValue("Half a thought");
  await page.getByRole("button", { name: "Chat settings" }).click();
  await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
  await page.keyboard.press("Control+j");
  await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/admin/chat/${CHAT_ID}$`));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Reached with Tab and pressed with Enter, the switch keeps the focus.
  await toConsole(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(toConsole(page)).toBeFocused();
});

test("without the chat there is no switch, and the shortcut does nothing", async ({ page }) => {
  await page.route("**/admin/chat/status", (route) => route.fulfill({ json: { ...STATUS, enabled: false, available: false, reason: "disabled" } }));
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(modes(page)).toHaveCount(0);
  await page.keyboard.press("Control+j");
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  // The page itself stays reachable, and offers the way back.
  await page.goto("/admin/chat");
  await expect(page.getByRole("heading", { name: "Chat is off" })).toBeVisible();
  await toConsole(page).click();
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
});

test("folded in one mode is folded in the other, and the chat's list opens over the page", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const side = page.getByRole("complementary", { name: "Iris Chat" });
  await page.getByRole("searchbox", { name: "Search chats" }).fill("night");
  await side.getByRole("button", { name: "Collapse the sidebar" }).click();
  await expect.poll(async () => (await side.boundingBox())!.width).toBe(60);
  await side.getByRole("button", { name: "Conversations" }).click();
  const sheet = page.getByRole("dialog", { name: "Conversations" });
  await expect(sheet.getByRole("searchbox", { name: "Search chats" })).toHaveValue("night");
  await sheet.getByRole("link", { name: "Nightly backups with systemd" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(side.getByRole("link", { name: "New chat" })).toBeVisible();
  await toConsole(page).click();
  await expect.poll(async () => (await page.getByRole("complementary", { name: "Fleet workspace" }).boundingBox())!.width).toBe(60);
  await page.getByRole("button", { name: "Expand the sidebar" }).click();
  await toChat(page).click();
  await expect.poll(async () => (await side.boundingBox())!.width).toBe(256);
});

test("on a phone the switch stands in the menu and above the chat's list", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/hosts");
  await page.getByRole("button", { name: /^More: open navigation menu/ }).click();
  await toChat(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(field(page)).toBeVisible();
  await field(page).fill("Still here");
  await page.getByRole("button", { name: "All conversations" }).click();
  await expect(page.getByRole("heading", { name: "Iris Chat", level: 1 })).toBeVisible();
  await expect(page.getByRole("main")).toHaveCount(1);
  await page.getByRole("button", { name: "Close the list" }).click();
  await expect(field(page)).toHaveValue("Still here");
  await page.getByRole("button", { name: "All conversations" }).click();
  await toConsole(page).click();
  await expect(page).toHaveURL(/\/admin\/hosts$/);
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the frame has no axe violations, folded, open and on a phone (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const clean = async (what: string) => expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => `${what}: ${v.id} ${v.nodes[0]?.html}`)).toEqual([]);
    await page.setViewportSize({ width: 900, height: 900 });
    await page.goto(`/admin/chat/${CHAT_ID}`);
    await expect(page.getByRole("article", { name: "Answer" })).toBeVisible();
    await clean("rail");
    await page.getByRole("button", { name: "Conversations" }).click();
    await expect(page.getByRole("dialog", { name: "Conversations" })).toBeVisible();
    await clean("sheet");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "All conversations" }).click();
    await expect(page.getByRole("heading", { name: "Iris Chat", level: 1 })).toBeVisible();
    await clean("phone list");
    await toConsole(page).click();
    await page.getByRole("button", { name: /^More: open navigation menu/ }).click();
    await expect(modes(page)).toBeVisible();
    await clean("phone menu");
  });
}

test("fingers get 44 px on the switch", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await installFixtures(page);
  await chatServer(page);
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: "All conversations" }).click();
  for (const link of [toChat(page), toConsole(page)]) expect(Math.round((await link.boundingBox())!.height)).toBeGreaterThanOrEqual(44);
  await context.close();
});
