import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { BROWSER_STATE, BROWSER_TASKS, installFixtures } from "./admin-fixtures";

/** Enough of an RFB 3.8 server for noVNC to connect: no security, a small grey screen. */
async function screens(page: Page): Promise<{ urls: string[]; input: number[]; last: () => WebSocketRoute }> {
  const seen = { urls: [] as string[], input: [] as number[], sockets: [] as WebSocketRoute[] };
  await page.routeWebSocket(/\/admin\/browser\/display/, (ws) => {
    seen.urls.push(new URL(ws.url()).search);
    seen.sockets.push(ws);
    let step = 0;
    ws.onMessage((message) => {
      const data = Buffer.from(message as Buffer);
      if (step === 0) { step = 1; return ws.send(Buffer.from([1, 1])); }
      if (step === 1) { step = 2; return ws.send(Buffer.from([0, 0, 0, 0])); }
      if (step === 2) {
        step = 3;
        const init = Buffer.alloc(24 + 4);
        init.writeUInt16BE(160, 0);
        init.writeUInt16BE(100, 2);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0]).copy(init, 4);
        init.writeUInt32BE(4, 20);
        init.write("test", 24);
        return ws.send(init);
      }
      // Key (4), pointer (5) and clipboard (6) messages are what an operator sends.
      if ([4, 5, 6].includes(data[0]!)) seen.input.push(data[0]!);
    });
    ws.send(Buffer.from("RFB 003.008\n"));
  });
  // noVNC checks its socket's methods on the prototype itself; Playwright's stand-in only inherits them.
  await page.addInitScript(() => {
    const own = WebSocket.prototype;
    for (let from = Object.getPrototypeOf(own); from && from !== EventTarget.prototype && from !== Object.prototype; from = Object.getPrototypeOf(from))
      for (const [name, property] of Object.entries(Object.getOwnPropertyDescriptors(from)))
        if (!Object.hasOwn(own, name)) Object.defineProperty(own, name, property);
  });
  return { ...seen, last: () => seen.sockets.at(-1)! };
}
const on = (page: Page) => expect(page.getByTestId("browser-screen")).toHaveAttribute("data-phase", "on");

test("the page shows who works in the browser and its screen, and passes axe", async ({ page }, testInfo) => {
  const view = await screens(page);
  await installFixtures(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/browser");
  await expect(page.getByRole("heading", { name: "Browser", level: 1, exact: true })).toBeVisible();
  await expect(page.getByTestId("verdict").filter({ visible: true })).toContainText("1 agent working in it");
  await on(page);
  expect(view.urls).toEqual(["?mode=view"]);
  const rows = page.getByTestId("browser-task");
  await expect(rows).toHaveText([/Download the December invoice.*Working.*Annika on atlas.*billing\.example\.com/s, /Order status.*Open.*Kai on lab.*last step unconfirmed/s, /Opening hours.*Closed/s]);
  // A row brings its page onto the screen and into the address.
  await page.getByRole("button", { name: "Order status", exact: true }).click();
  await expect(page).toHaveURL(/task=b0000000-0000-4000-8000-000000000002/);
  await expect.poll(() => view.urls.at(-1)).toBe("?mode=view&task=b0000000-0000-4000-8000-000000000002");
  await page.screenshot({ path: testInfo.outputPath("browser.png"), fullPage: true });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("the screen fills the page beside the tasks, and the whole monitor on request", async ({ page }) => {
  await screens(page);
  await installFixtures(page);
  for (const [width, height] of [[1440, 900], [1920, 1080]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/admin/browser");
    await on(page);
    const box = (await page.getByTestId("browser-screen").boundingBox())!;
    expect(box.height).toBeGreaterThan(height * 0.85);
    expect(box.width).toBeGreaterThan(width * 0.55);
    // Screen and tasks are both in view: nothing on this page scrolls.
    await expect(page.getByTestId("browser-task").last()).toBeInViewport({ ratio: 1 });
    expect(await page.locator("main").evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  }
  await page.getByRole("button", { name: "Full screen", exact: true }).click();
  const stage = page.getByTestId("browser-stage");
  await expect(stage.getByRole("button", { name: "Leave full screen" })).toBeVisible();
  await expect(stage.getByRole("button", { name: "Take over" })).toBeVisible();
  await expect.poll(async () => (await page.getByTestId("browser-screen").boundingBox())!.width).toBeGreaterThan(1900);
  await stage.getByRole("button", { name: "Leave full screen" }).click();
  await expect(stage.getByRole("button", { name: "Leave full screen" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Full screen", exact: true })).toBeVisible();
});

test("the screen moves into its own window, follows the list there, and comes back", async ({ page, context }, testInfo) => {
  await screens(page);
  await installFixtures(page);
  await page.goto("/admin/browser?task=b0000000-0000-4000-8000-000000000001");
  await on(page);
  const opening = context.waitForEvent("page");
  await page.getByRole("button", { name: "Open in its own window" }).click();
  const own = await opening;
  await own.waitForURL("**/admin/browser/window?task=b0000000-0000-4000-8000-000000000001");
  await expect(page.getByRole("heading", { name: "The screen is in its own window" })).toBeVisible();
  await expect(page.getByTestId("browser-screen")).toHaveCount(0);
  // The list goes on choosing what that window shows.
  const heard = own.evaluate(() => new Promise((resolve) => addEventListener("message", (event) => resolve(event.data), { once: true })));
  await page.getByRole("button", { name: "Order status", exact: true }).click();
  expect(await heard).toEqual({ browserTask: "b0000000-0000-4000-8000-000000000002" });
  await page.screenshot({ path: testInfo.outputPath("detached.png") });
  await own.close();
  await on(page);
});

test("the window of its own shows only the screen, its task and the controls, and passes axe", async ({ page }, testInfo) => {
  const view = await screens(page);
  await installFixtures(page);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/admin/browser/window?task=b0000000-0000-4000-8000-000000000001");
  await on(page);
  await expect(page.getByRole("heading", { name: "Browser", level: 1 })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Task on this screen" })).toHaveText("Download the December invoice");
  await expect(page.getByRole("navigation")).toHaveCount(0);
  expect((await page.getByTestId("browser-screen").boundingBox())!.height).toBeGreaterThan(780);
  await page.getByRole("combobox", { name: "Task on this screen" }).click();
  await page.getByRole("option", { name: "Order status" }).click();
  await expect.poll(() => view.urls.at(-1)).toBe("?mode=view&task=b0000000-0000-4000-8000-000000000002");
  await page.screenshot({ path: testInfo.outputPath("window.png") });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("taking over locks the agent's tab, sends keys only then, and gives it back", async ({ page }) => {
  const view = await screens(page);
  const calls: string[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/browser/takeovers") { calls.push(`take ${JSON.stringify(body)}`); return { id: "take-1", tab_id: 12, state: "active", release_reason: null, expires_at: "2026-12-20T13:00:00.000Z" }; }
    if (path === "/admin/browser/takeovers/take-1/release") { calls.push("release"); return { id: "take-1", tab_id: 12, state: "released", release_reason: "done", expires_at: "2026-12-20T13:00:00.000Z" }; }
    return undefined;
  });
  await page.goto("/admin/browser?task=b0000000-0000-4000-8000-000000000002");
  await on(page);
  await page.getByTestId("browser-screen").click();
  await page.keyboard.type("a");
  expect(view.input).toEqual([]);

  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText("You control the tab of Kai on lab. The agent waits.")).toBeVisible();
  await expect.poll(() => view.urls.at(-1)).toBe("?mode=control&takeover=take-1");
  await on(page);
  // The screen has the focus at once, and none of its keys is a shortcut of the console.
  await expect(page.getByTestId("browser-screen").locator("canvas")).toBeFocused();
  await page.keyboard.type("Hallo gh c / ?");
  await expect.poll(() => view.input.filter((type) => type === 4).length).toBeGreaterThan(20);
  await expect(page).toHaveURL(/\/admin\/browser\?task=/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The screen takes every key, so there is one that leaves it.
  await page.keyboard.press("Shift+Escape");
  await expect(page.getByRole("button", { name: "Give back" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Take over" })).toBeVisible();
  expect(calls).toEqual(['take {"tab_id":12}', "release"]);
  await expect.poll(() => view.urls.at(-1)).toContain("mode=view");
});

test("a takeover that ends on the server goes back to watching, leaving the page gives it back", async ({ page }) => {
  const view = await screens(page);
  let released = 0;
  await installFixtures(page, (path) => {
    if (path === "/admin/browser/takeovers") return { id: "take-2", tab_id: 11, state: "active", release_reason: null, expires_at: "2026-12-20T13:00:00.000Z" };
    if (path.endsWith("/release")) { released += 1; return { id: "take-2", tab_id: 11, state: "released", release_reason: "done", expires_at: "2026-12-20T13:00:00.000Z" }; }
    return undefined;
  });
  await page.goto("/admin/browser?task=b0000000-0000-4000-8000-000000000001");
  await on(page);
  await page.getByRole("button", { name: "Take over" }).click();
  await expect.poll(() => view.urls.at(-1)).toContain("takeover=take-2");
  await on(page);
  await view.last().close({ code: 4002, reason: "released" });
  await expect(page.getByRole("button", { name: "Take over" })).toBeVisible();
  // The end of the screen may also have been a broken line, so the tab is given back for certain.
  await expect.poll(() => released).toBe(1);
  await on(page);
  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByRole("button", { name: "Give back" })).toBeVisible();
  await page.getByRole("link", { name: "Hosts", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await expect.poll(() => released).toBe(2);
});

test("an installation shows its command and only the steps the server saw", async ({ page }) => {
  await screens(page);
  let state: Record<string, unknown> = { ...BROWSER_STATE, enabled: false, reachable: false, reason: "not_installed", running: 0 };
  await installFixtures(page, (path) => (path === "/admin/browser/state" ? state : path === "/admin/browser/tasks" ? { tasks: [], other_tabs: [] } : undefined));
  await page.goto("/admin/browser");
  await expect(page.getByTestId("verdict")).toContainText("Not installed yet");
  await expect(page.getByText("bin/install.sh browser on")).toBeVisible();
  const steps = page.getByRole("list", { name: "Browser installation" }).getByRole("listitem");
  await expect(steps.nth(0)).toHaveAttribute("aria-current", "step");
  await expect(page.getByTestId("browser-screen")).toHaveCount(0);
  // Somebody who runs one already does not need that command.
  await page.getByRole("button", { name: "Enter address and token" }).click();
  await expect(page.getByRole("dialog", { name: "Where the browser runs" }).getByLabel("Address")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  state = { ...state, reason: "not_running" };
  await page.reload();
  await expect(steps.nth(1)).toHaveAttribute("aria-current", "step");
  state = { ...state, reachable: true, reason: null };
  await page.reload();
  await expect(page.getByText("Agents do not see the browser yet")).toBeVisible();
  await expect(page.getByRole("button", { name: "Turn it on" })).toBeVisible();
  await expect(page.getByText("No agent has used the browser yet")).toBeVisible();
});

test("a browser of its own asks for address and token at the field, and never shows the stored token", async ({ page }) => {
  await screens(page);
  const sent: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/browser/state") return undefined;
    if (body) sent.push(body);
    return { ...BROWSER_STATE, reachable: false, reason: "token", source: "remote", remote_url: "https://browser.example.org", remote_token_set: true };
  });
  await page.goto("/admin/browser");
  await expect(page.getByRole("heading", { name: "It refused the token" })).toBeVisible();
  await page.getByRole("button", { name: "Check address and token" }).click();
  const sheet = page.getByRole("dialog", { name: "Where the browser runs" });
  await expect(sheet.getByLabel("Token")).toHaveValue("");
  await sheet.getByLabel("Address").fill("https://other.example.org");
  await sheet.getByRole("button", { name: "Save changes" }).click();
  await expect(sheet.getByText("Enter the token of this browser.")).toBeVisible();
  expect(sent).toEqual([]);
  await sheet.getByLabel("Token").fill("a-new-token-with-more-than-32-characters");
  await sheet.getByRole("button", { name: "Save changes" }).click();
  await expect(sheet).toBeHidden();
  expect(sent).toEqual([{ source: "remote", remote_url: "https://other.example.org", remote_token: "a-new-token-with-more-than-32-characters" }]);
});

test("a phone keeps everything in reach at 390 px without scrolling sideways", async ({ page }, testInfo) => {
  await screens(page);
  await installFixtures(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/browser");
  await on(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("browser-phone.png"), fullPage: true });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  expect(BROWSER_TASKS.tasks).toHaveLength(3);
});
