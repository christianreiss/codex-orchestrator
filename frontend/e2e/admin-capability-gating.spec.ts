import { expect, test, type Page } from "@playwright/test";
import { fixture, installFixtures } from "./admin-fixtures";

// Actions a role cannot perform are not offered, or are disabled with the capability named. Mocked admin routes.
const stamp = new Date().toISOString();

async function as(page: Page, capabilities: string[]) {
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const path = new URL(request.url()).pathname;
    let data: unknown = {};
    if (path === "/admin/auth/status") data = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["fleet_operator"], capabilities: ["admin.read", ...capabilities] };
    else if (path === "/admin/setup/status") data = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: stamp } };
    else if (path === "/admin/ws/info") data = { enabled: false };
    else if (path === "/admin/hosts") data = { hosts: [] };
    else if (path === "/admin/projects/state") data = { enabled: true };
    else if (path === "/admin/projects") data = { projects: [] };
    else if (path === "/admin/feedback/state") data = { enabled: true };
    // The key lists are arrays; an object here crashes the keys table whenever it renders before the assertions finish.
    else if (/^\/admin\/(openai|claude|grok|kimi)\/keys$/.test(path)) data = [];
    await route.fulfill({ json: { status: "ok", data } });
  });
}

test("Hosts offers Add host only to a role that can register, Quick VM to one that can manage", async ({ page }) => {
  await as(page, ["hosts.read", "hosts.manage"]);
  await page.goto("/admin/hosts");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add host", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Quick VM", exact: true })).toBeVisible();
  // A link that would open the registration sheet does not.
  await page.goto("/admin/hosts?dialog=new-host");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a role that may register hosts sees Add host and the sheet opens from its link", async ({ page }) => {
  await as(page, ["hosts.read", "hosts.manage", "hosts.security_transition"]);
  await page.goto("/admin/hosts?dialog=new-host");
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("the N shortcut and its line in the shortcut list follow the capability", async ({ page }) => {
  await as(page, ["hosts.read"]);
  await page.goto("/admin/hosts");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await page.keyboard.press("n");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(/\/admin\/hosts$/);
  await page.keyboard.press("?");
  const list = page.getByRole("dialog");
  await expect(list).toBeVisible();
  await expect(list).toContainText("Search");
  await expect(list).not.toContainText("Add host");
  await expect(list).not.toContainText("Ask Chatty");
});

test("the command palette leaves out actions the role cannot perform", async ({ page }) => {
  await as(page, ["hosts.read", "hosts.manage"]);
  await page.goto("/admin/hosts");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await page.getByRole("complementary", { name: "Fleet workspace" }).getByRole("button", { name: /^Search/ }).click();
  const palette = page.getByRole("dialog");
  await page.getByPlaceholder("Search fleet or run a command…").fill("host");
  await expect(palette.getByRole("option", { name: /Quick VM/ })).toBeVisible();
  await expect(palette.getByRole("option", { name: /^Add host/ })).toHaveCount(0);
  for (const query of ["project", "key", "sign in"]) {
    await page.getByPlaceholder("Search fleet or run a command…").fill(query);
    await expect(palette.getByRole("option", { name: /^(New project|New API key|Sign in)/ })).toHaveCount(0);
  }
});

test("a link that would create an API key or a project opens nothing without the capability", async ({ page }) => {
  await as(page, ["keys.read", "projects.read", "auth.read_metadata"]);
  await page.goto("/admin/api-keys?dialog=new");
  await expect(page.getByRole("heading", { name: "API keys", level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Read only. Creating a key needs keys.manage.")).toBeVisible();
  await page.goto("/admin/projects?dialog=new");
  await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Creating a project needs projects.manage.", { exact: true })).toBeVisible();
});

// A button nobody here can press is not shown; one line at the top names the capability instead.
for (const [path, heading, create, capability] of [
  ["/admin/projects", "Projects", "New project", "projects.manage"],
  ["/admin/projects/fleet-console/documents", "Documents", "New document", "projects.manage"],
  ["/admin/projects/fleet-console/reports", "Reports", "New report", "projects.manage"],
  ["/admin/projects/fleet-console/changelog", "Changelog", "New entry", "projects.manage"],
  ["/admin/reports", "Feedback", "New report", "feedback.manage"],
  ["/admin/secrets", "Secrets", "New secret", "secrets.manage"],
] as const) test(`${path} without ${capability}: the page reads, says what a change needs and offers none`, async ({ page }) => {
  const capabilities = ["admin.read", "settings.read", "projects.read", "feedback.read", "secrets.read"];
  await installFixtures(page, (url) => (url === "/admin/auth/status" ? { ...fixture(url), roles: ["fleet_operator"], capabilities } : undefined));
  await page.goto(path);
  await expect(page.getByRole("heading", { name: heading, exact: true })).toBeAttached();
  await expect(page.getByText(`Read only. Changes need ${capability}.`)).toBeVisible();
  await expect(page.getByRole("button", { name: create, exact: true })).toHaveCount(0);
});
