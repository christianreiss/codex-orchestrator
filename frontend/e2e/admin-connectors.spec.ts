import { installOwnerUpdates } from "./owner-stream";
import { chooseOption } from "./select-option";
import AxeBuilder from "@axe-core/playwright";
import { writeFile } from "node:fs/promises";
import { test, expect, type Page } from "@playwright/test";
import { answerDraft, installFixtures, LEAVE } from "./admin-fixtures";
const empty = {
  categories: {},
  hosts: [],
  projects: [],
  tools: [],
  sensitive: [],
  global: false,
};
/** What a connection may be given in the consent tests: one host, read only. */
const oneHost = { ...empty, categories: { hosts: "ro" }, hosts: [1] };
async function fixture(page: Page, enabled = false, ceiling: Record<string, unknown> = empty) {
  await installFixtures(page);
  let policy = {
    enabled,
    providers: { chatgpt: enabled, claude: enabled, grok: enabled, kimi: enabled },
    ceiling,
  };
  await page.route("**/admin/connectors/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (data: unknown) =>
      route.fulfill({ json: { status: "ok", data } });
    if (path === "/admin/connectors/config") {
      if (route.request().method() === "PUT")
        policy = route.request().postDataJSON();
      return json({
        policy,
        can_manage: true,
        issuer: "https://fleet.example",
        mcp_url: "https://fleet.example/connectors/mcp",
        ready: true,
        hosts: [{ id: 1, name: "host01.example" }],
        projects: ["alpha"],
        catalog: [],
      });
    }
    if (path === "/admin/connectors/connections")
      return json({ connections: [] });
    if (path.startsWith("/admin/connectors/consent/"))
      return json({
        client: { name: "Claude", provider: "claude" },
        csrf: "token",
      });
    if (path === "/admin/connectors/preview")
      return json({ scope: empty, operations: [] });
    return json({});
  });
}
const allow = (page: Page) => page.getByRole("button", { name: "Allow access", exact: true });
const hostsAccess = (page: Page) => page.getByRole("combobox", { name: "Hosts access", exact: true });

for (const colorScheme of ["light", "dark"] as const) test(`default-off page turns on, lets an app connect and shows how, down to a phone (${colorScheme})`, async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme });
  await page.addInitScript((theme) => localStorage.setItem("mode-watcher-mode", theme), colorScheme);
  await fixture(page);
  await page.goto("/admin/connectors");
  await expect(
    page.getByRole("heading", { name: "Connectors", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Connectors are off", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Turn connectors on" }).click();
  await expect(page.getByText("Connectors are off", { exact: true })).toHaveCount(0);
  const toast = page.locator('[data-sonner-toast][data-type="success"]');
  await expect(toast).toContainText("Chat apps can connect");
  await expect(page.locator("[data-sonner-toaster]")).toHaveAttribute("data-sonner-theme", colorScheme);
  await expect(toast).toHaveCSS("opacity", "1");
  console.log("Connector success toast", colorScheme, await toast.evaluate((element) => ({
    foreground: getComputedStyle(element).color,
    background: getComputedStyle(element).backgroundColor,
  })));
  // A fresh server allows nothing, and the page says so before anybody connects an app for nothing.
  await expect(page.getByRole("heading", { name: "Apps may do nothing yet" })).toBeVisible();
  const connect = page.locator("#connect");
  await connect.getByRole("link", { name: "ChatGPT" }).click();
  await page.getByRole("checkbox", { name: "ChatGPT" }).check();
  await page.locator("#connector-apps").getByRole("button", { name: "Save", exact: true }).click();
  await connect.getByRole("button", { name: "ChatGPT" }).click();
  await expect(
    page.getByText("https://fleet.example/connectors/mcp", { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("connectors-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({
    path: testInfo.outputPath("connectors-desktop.png"),
    fullPage: true,
  });
  const a11y = await new AxeBuilder({ page }).analyze();
  await writeFile(testInfo.outputPath("connectors-a11y.json"), JSON.stringify(a11y));
  expect(a11y.violations).toEqual([]);
});

test("consent requires an effective permission review", async ({ page }) => {
  await fixture(page, true, oneHost);
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  await page.route("**/admin/connectors/preview", async (route) => {
    await hold;
    await route.fulfill({ json: { status: "ok", data: { scope: empty, operations: [] } } });
  });
  await page.goto("/admin/connectors?request=example");
  await expect(page.getByText("Working out what this gives it…")).toBeVisible();
  await expect(allow(page)).toBeDisabled();
  release();
  // The server's answer is in, and it says that this choice gives the app nothing.
  await expect(page.getByText("Pick something it may do first.")).toBeVisible();
  await expect(allow(page)).toBeDisabled();
});

test("a late preview never authorizes permissions the user removed", async ({
  page,
}) => {
  await fixture(page, true, oneHost);
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let held = 0;
  await page.route("**/admin/connectors/preview", async (route) => {
    const scope = route.request().postDataJSON();
    if (!scope.categories.hosts) return route.fulfill({ json: { status: "ok", data: { scope, operations: [] } } });
    held++;
    await hold;
    await route.fulfill({
      json: { status: "ok", data: { scope, operations: ["hosts_list"] } },
    });
  });
  await page.goto("/admin/connectors?request=example");
  await expect.poll(() => held).toBe(1);
  await chooseOption(hostsAccess(page), "No access");
  await expect(page.getByText("Pick something it may do first.")).toBeVisible();
  const answered = page.waitForResponse("**/admin/connectors/preview");
  release();
  await answered;
  await expect(page.getByText("Claude gets", { exact: false })).toHaveCount(0);
  await expect(allow(page)).toBeDisabled();
  await page.screenshot({
    path: test.info().outputPath("connectors-consent.png"),
    fullPage: true,
  });
});

test("manual client IDs stay associated with their original provider and callback", async ({
  page,
}) => {
  await fixture(page, true);
  await page.route("**/admin/connectors/clients", (route) =>
    route.fulfill({
      json: { status: "ok", data: { client_id: "example-client" } },
    }),
  );
  await page.goto("/admin/connectors");
  const connect = page.locator("#connect");
  await connect.getByRole("button", { name: "ChatGPT", exact: true }).click();
  await connect.getByRole("button", { name: "Set up OAuth by hand" }).click();
  await page
    .getByLabel("Callback URL", { exact: true })
    .fill("https://client.example/callback");
  await page
    .getByRole("button", { name: "Create client ID", exact: true })
    .click();
  await expect(page.getByText("example-client", { exact: true })).toBeVisible();
  await page
    .getByLabel("Callback URL", { exact: true })
    .fill("https://client.example/other");
  await expect(page.getByText("example-client", { exact: true })).toHaveCount(
    0,
  );
  // Another app starts without the ID that was made for ChatGPT.
  await page.getByLabel("Callback URL", { exact: true }).fill("https://client.example/callback");
  await expect(page.getByText("example-client", { exact: true })).toBeVisible();
  await connect.getByRole("button", { name: "Claude", exact: true }).click();
  await connect.getByRole("button", { name: "Set up OAuth by hand" }).click();
  await expect(page.getByLabel("Callback URL", { exact: true })).toHaveCount(1);
  await expect(page.getByText("example-client", { exact: true })).toHaveCount(0);
});

test("policy saving protects the submitted draft and keeps failures beside controls", async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  await page.route("**/admin/connectors/config", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await hold;
    return route.fulfill({
      status: 503,
      json: { status: "error", message: "Storage unavailable" },
    });
  });
  await page.goto("/admin/connectors");
  const row = page.locator("#connector-apps");
  await row.getByRole("button", { name: "Apps that may connect" }).click();
  const claude = row.getByRole("checkbox", { name: "Claude" });
  await claude.check();
  await row.getByRole("button", { name: "Save", exact: true }).click();
  await expect(claude).toBeDisabled();
  await expect(row.getByRole("button", { name: "Undo changes" })).toBeDisabled();
  release();
  await expect(row.getByRole("alert")).toContainText("Storage unavailable");
  await expect(claude).toBeChecked();
  await expect(claude).toBeEnabled();
  // The switch that did not take effect says so as well, and stays off.
  await page.getByRole("button", { name: "Turn connectors on" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not turn connectors on: Storage unavailable" })).toBeVisible();
  await expect(page.getByText("Connectors are off", { exact: true })).toBeVisible();
});

test("authorization freezes the reviewed selection until failure or redirect", async ({
  page,
}) => {
  await fixture(page, true, oneHost);
  await page.route("**/admin/connectors/preview", (route) => route.fulfill({ json: { status: "ok", data: { scope: route.request().postDataJSON(), operations: ["hosts_list"] } } }));
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  await page.route("**/admin/connectors/consent/example", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await hold;
    await route.fulfill({
      status: 503,
      json: { status: "error", message: "Try again" },
    });
  });
  await page.goto("/admin/connectors?request=example");
  await expect(page.getByText("Claude gets 1 tool.")).toBeVisible();
  await allow(page).click();
  await expect(hostsAccess(page)).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: "host01.example" })).toBeDisabled();
  await expect(allow(page)).toBeDisabled();
  await expect(page.getByText("Connecting Claude…", { exact: true })).toBeVisible();
  release();
  await expect(
    page.getByRole("alert").filter({ hasText: "Could not connect it: Try again" }),
  ).toBeVisible();
  await expect(hostsAccess(page)).toBeEnabled();
});

test("an allowed app stays connected on the page although its request is gone by then", async ({ page }) => {
  await fixture(page, true, oneHost);
  const emit = await installOwnerUpdates(page);
  await page.route("**/admin/connectors/preview", (route) => route.fulfill({ json: { status: "ok", data: { scope: route.request().postDataJSON(), operations: ["hosts_list"] } } }));
  // The app's own page takes its time; until it is there, this one stays on screen.
  await page.route("https://claude.example/**", (route) => route.fulfill({ status: 204 }));
  let answered = false;
  let refused = 0;
  await page.route("**/admin/connectors/consent/example", (route) => {
    if (route.request().method() === "POST") {
      answered = true;
      return route.fulfill({ json: { status: "ok", data: { redirect: "https://claude.example/callback" } } });
    }
    if (!answered) return route.fallback();
    refused += 1;
    return route.fulfill({ status: 404, json: { status: "error", message: "This request has expired" } });
  });
  await page.goto("/admin/connectors?request=example");
  await allow(page).click();
  const connected = page.getByText("Claude is connected", { exact: true });
  await expect(connected).toBeVisible();
  await emit("connector.changed");
  // It is asked for twice before it counts as failed.
  await expect.poll(() => refused, { timeout: 15_000 }).toBeGreaterThan(1);
  await expect(page.getByText("Could not load this request")).toHaveCount(0);
  await expect(connected).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to Claude" })).toHaveAttribute("href", "https://claude.example/callback");
});

test("navigation preserves an unsaved policy when discard is declined", async ({
  page,
}) => {
  await fixture(page);
  await page.goto("/admin/connectors");
  await page.getByRole("button", { name: "Apps that may connect" }).click();
  await page.getByRole("checkbox", { name: "Claude" }).check();
  await page
    .getByRole("link", { name: "Overview", exact: true })
    .first()
    .click();
  await answerDraft(page, LEAVE, "Keep editing");
  await expect(page).toHaveURL(/connectors$/);
  await expect(page.getByRole("checkbox", { name: "Claude" })).toBeChecked();
  // Closing the row keeps the change as well, and says that nobody saved it.
  await page.getByRole("button", { name: "Apps that may connect" }).click();
  await expect(page.locator("#connector-apps").getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Apps that may connect" }).click();
  await expect(page.getByRole("checkbox", { name: "Claude" })).toBeChecked();
});

test("a failed revocation and a failed copy stay beside what failed", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } });
  });
  await fixture(page, true);
  const connection = (id: string, provider: string) => ({ id, provider, userId: 1, createdAt: "2026-12-01T00:00:00Z", last_call_at: null, scope: empty, operations: [] });
  await page.route("**/admin/connectors/connections", (route) =>
    route.fulfill({ json: { status: "ok", data: { connections: [connection("first-grant", "chatgpt"), connection("second-grant", "claude")] } } }));
  await page.route("**/admin/connectors/connections/second-grant", (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({ status: 503, json: { status: "error", message: "Grant store unavailable" } })
      : route.fallback());
  await page.goto("/admin/connectors");
  const rows = page.locator("section").filter({ has: page.getByRole("heading", { name: "Connected apps" }) }).locator("[data-row]");
  const claude = rows.filter({ has: page.getByRole("button", { name: "Claude", exact: true }) });
  await claude.getByRole("button", { name: "Disconnect Claude" }).click();
  await page.getByRole("dialog", { name: "Disconnect Claude?" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(claude.getByRole("alert")).toContainText("Could not disconnect Claude: Grant store unavailable");
  await expect(rows.filter({ has: page.getByRole("button", { name: "ChatGPT", exact: true }) }).getByRole("alert")).toHaveCount(0);

  const connect = page.locator("#connect");
  await connect.getByRole("button", { name: "ChatGPT", exact: true }).click();
  const serverUrl = connect.getByText("Server URL", { exact: true }).locator("..");
  await connect.getByRole("button", { name: "Copy Server URL" }).click();
  await expect(serverUrl.locator("..").getByRole("alert")).toContainText("Copy failed");
  await expect(connect.getByRole("alert")).toHaveCount(1);
});

test("Retry stays in place and disabled while a failed connections refresh is retried", async ({ page }) => {
  await fixture(page, true);
  const emit = await installOwnerUpdates(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // First load answers, then a refresh fails (through the query's own retry); the operator's Retry is held.
  let phase: "ok" | "failing" | "held" = "ok";
  await page.route("**/admin/connectors/connections", async (route) => {
    if (phase === "failing") return route.fulfill({ status: 503, json: { status: "error", message: "Grant store unavailable" } });
    if (phase === "held") await held;
    return route.fulfill({ json: { status: "ok", data: { connections: [] } } });
  });
  await page.goto("/admin/connectors");
  await expect(page.getByText("No chat app is connected yet", { exact: true })).toBeVisible();
  await expect(page.getByRole("status", { name: "Loading connected apps" })).toHaveCount(0);
  phase = "failing";
  await emit("connector.changed");
  const retry = page.getByRole("button", { name: "Retry connections" });
  await expect(retry).toBeVisible({ timeout: 15_000 });
  phase = "held";
  await retry.click();
  // While the retry runs the button stays, inert, and keeps keyboard focus.
  await expect(retry).toBeDisabled();
  await expect(retry).toBeFocused();
  release();
  await expect(retry).toHaveCount(0);
});
