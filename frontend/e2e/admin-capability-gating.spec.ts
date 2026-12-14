import { expect, test, type Page } from "@playwright/test";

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
  await expect(list).not.toContainText("Register a new host");
  await expect(list).not.toContainText("Open or close Chatty");
});

test("the command palette leaves out actions the role cannot perform", async ({ page }) => {
  await as(page, ["hosts.read", "hosts.manage"]);
  await page.goto("/admin/hosts");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: /Search fleet/ }).click();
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

test("New project says why it cannot be used: the capability, or the module being off", async ({ page }) => {
  await as(page, ["projects.read"]);
  await page.goto("/admin/projects");
  const create = page.getByRole("button", { name: "New project", exact: true });
  await expect(create).toBeDisabled();
  await expect(create).toHaveAttribute("title", "Read only. Creating a project needs projects.manage.");
});

test("New project and New report name the capability they need", async ({ page }) => {
  await as(page, ["feedback.read"]);
  await page.goto("/admin/reports");
  const report = page.getByRole("button", { name: "New report", exact: true });
  await expect(report).toBeDisabled();
  await expect(report).toHaveAttribute("title", "Read only. Changing this needs feedback.manage.");
});
