import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

/** Access pages state facts neutrally: a role, a trust level or a module that is off by choice is not a fault (operator rule C1). */
const STATUS_HUES = /\b(?:bg|text|border)-(?:destructive|warning)/;

test("roles are plain words, never a status", async ({ page }) => {
  const person = (id: number, level: string) => ({ id, name: `Person ${id}`, username: `p${id}`, email: `p${id}@example.org`, access_level: level, active: true, created_at: "2026-10-01T00:00:00Z", last_login_at: null });
  await installFixtures(page, (path) => path === "/admin/users" ? { users: [person(1, "owner"), person(2, "admin"), person(3, "fleet_operator"), person(4, "trusted_user"), person(5, "viewer")] } : undefined);
  await page.goto("/admin/people");
  for (const label of ["Owner", "Admin", "Fleet operator", "Trusted user", "Viewer"]) {
    const cell = page.getByRole("cell", { name: label, exact: true });
    await expect(cell).toBeVisible();
    expect(await cell.evaluate((el) => [el, ...el.querySelectorAll("*")].map((node) => node.getAttribute("class")).join(" "))).not.toMatch(STATUS_HUES);
  }
});

test("secrets: loading and empty states are plain, and a store switched off is a neutral note", async ({ page }) => {
  let state: { enabled: boolean; count: number; updated_at: string | null } = { enabled: true, count: 0, updated_at: null };
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await installFixtures(page, (path) => path === "/admin/secrets/state" ? state : path === "/admin/secrets" ? { secrets: [] } : undefined);
  await page.route("**/admin/secrets/state", async (route) => { if (route.request().method() === "GET") await held; await route.fallback(); });
  await page.goto("/admin/secrets");
  const options = page.getByRole("button", { name: "Secrets options", exact: true });
  await options.click();
  const store = page.getByRole("switch", { name: "Fleet secrets store" });
  await expect(page.getByText("Checking the store…")).toBeVisible();
  await expect(store).toBeDisabled();
  await expect(page.getByText(/could not (be )?load/i)).toHaveCount(0);
  await expect(page.getByText("The store is off")).toHaveCount(0);
  release();
  await expect(store).toBeChecked();
  await expect(store).toBeEnabled();
  await expect(page.getByText("No secrets yet", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("make it useful", { exact: false })).toHaveCount(0);
  state = { enabled: false, count: 0, updated_at: null };
  await page.reload();
  const note = page.getByRole("status").filter({ hasText: "The store is off" });
  await expect(note).toBeVisible();
  expect(await note.evaluate((el) => [el, ...el.querySelectorAll("*")].map((node) => node.getAttribute("class")).join(" "))).not.toMatch(STATUS_HUES);
});

test("a secret of several lines is stored as it was pasted, and its field shows dots", async ({ page }) => {
  const saved: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/secrets/state") return { enabled: true, count: 0, updated_at: null };
    if (path !== "/admin/secrets") return undefined;
    if (!body) return { secrets: [] };
    saved.push(body);
    return { secret: { id: 1, slug: "deploy-key", name: "Deploy key", description: null, source_host_id: null, source_engine: null, tags: [], created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", last_rotated_at: null, deleted_at: null } };
  });
  await page.goto("/admin/secrets");
  await page.getByRole("button", { name: "New secret", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Name", { exact: true }).fill("Deploy key");
  const value = sheet.getByLabel("Value", { exact: true });
  await value.fill("first line\nsecond line\n");
  await expect(value).toHaveCSS("-webkit-text-security", "disc");
  await sheet.getByRole("button", { name: "Create secret", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect(saved).toEqual([{ slug: "deploy-key", name: "Deploy key", description: null, tags: [], value: "first line\nsecond line\n" }]);
});

test("saving an external client sends only what was changed, on top of what others changed meanwhile", async ({ page }) => {
  let client = { id: "a", name: "bot-a", description: "Reads the news", trust: "trusted", enabled: true, key_prefix: "ka", project_repository_key: null, address: null, last_poll_at: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" };
  const patches: unknown[] = [];
  await installFixtures(page, (path) => path === "/admin/external-clients" ? { clients: [client] } : undefined);
  const changed = await installOwnerUpdates(page);
  await page.route("**/admin/external-clients/a", (route) => {
    const patch = route.request().postDataJSON() as Partial<typeof client>;
    patches.push(patch);
    client = { ...client, ...patch };
    return route.fulfill({ json: { status: "ok", data: { client } } });
  });
  await page.goto("/admin/external-clients");
  await page.getByRole("button", { name: "bot-a", exact: true }).click();
  const sheet = page.getByRole("dialog");
  const name = sheet.getByLabel("Name", { exact: true });
  await name.fill("bot-b");
  client = { ...client, description: "Reads the weather" };
  await changed("external_client.updated");
  await expect(sheet.getByLabel("Description", { exact: true })).toHaveValue("Reads the weather");
  await expect(name).toHaveValue("bot-b");
  await sheet.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect(patches).toEqual([{ name: "bot-b" }]);
});

test("external clients: trust is neutral, and listening follows the clock", async ({ page }) => {
  const now = Date.now();
  const client = (id: string, trust: string, last: string | null) => ({ id, name: `bot-${id}`, description: "", trust, enabled: true, key_prefix: `k${id}`, project_repository_key: null, address: null, last_poll_at: last, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
  await page.clock.install({ time: now });
  await installFixtures(page, (path) => path === "/admin/external-clients" ? { clients: [client("a", "operator", new Date(now - 30_000).toISOString()), client("b", "trusted", null), client("c", "untrusted", new Date(now - 30_000).toISOString())] } : undefined);
  await page.goto("/admin/external-clients");
  const rowOf = (name: string) => page.getByRole("row").filter({ hasText: name });
  for (const trust of ["Operator", "Trusted"]) {
    const cell = page.getByRole("cell", { name: trust, exact: true });
    await expect(cell).toBeVisible();
    expect(await cell.evaluate((el) => [el, ...el.querySelectorAll("*")].map((node) => node.getAttribute("class")).join(" "))).not.toMatch(STATUS_HUES);
  }
  await expect(rowOf("bot-a")).toContainText("Listening");
  await expect(rowOf("bot-b")).toContainText("Never connected");
  // The poll stopped 30 s ago; two minutes later nothing else refetched, yet the row no longer claims it is listening.
  await page.clock.fastForward(120_000);
  await expect(rowOf("bot-a")).toContainText("Last seen");
  await expect(rowOf("bot-a")).not.toContainText("Listening");
});

test("People says in one line what each role may do and offers every permission", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/people");
  await page.getByRole("button", { name: "Roles", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "What each role may do" });
  await expect(sheet.getByText("Reads the console. Changes nothing except their own sign-in.")).toBeVisible();
  await sheet.getByRole("button", { name: "Every permission" }).click();
  const table = sheet.getByRole("table", { name: "Capabilities each role holds" });
  const manage = table.getByRole("row", { name: /Change host settings and install commands/ });
  await expect(manage.getByRole("cell").nth(1)).toHaveText("Yes");
  await expect(manage.getByRole("cell").nth(2)).toHaveText("No");
});

test("People: an empty list says so once in operator words, without the owner banner (C-11)", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/users" ? { users: [] } : undefined));
  await page.goto("/admin/people");
  await expect(page.getByText("No people listed")).toBeVisible();
  await expect(page.getByText("The server sent an empty list", { exact: false })).toBeVisible();
  await expect(page.getByText("unreachable", { exact: false })).toHaveCount(0);
  await expect(page.getByText("No active account is the owner", { exact: false })).toHaveCount(0);
});

test("People: a list without an active owner still names it once (C-11)", async ({ page }) => {
  const person = { id: 2, name: "Grace", username: "grace", email: "grace@example.org", access_level: "admin", active: true, created_at: "2026-10-01T00:00:00Z", last_login_at: null };
  await installFixtures(page, (path) => (path === "/admin/users" ? { users: [person] } : undefined));
  await page.goto("/admin/people");
  await expect(page.getByText("No active account is the owner", { exact: false })).toHaveCount(1);
});

test("People: a link to one person waits for the list instead of calling them unknown", async ({ page }) => {
  const person = { id: 2, name: "Grace", username: "grace", email: "grace@example.org", access_level: "admin", active: true, created_at: "2026-10-01T00:00:00Z", last_login_at: null };
  let failing = true;
  await installFixtures(page, (path) => (path === "/admin/users" ? { users: [person] } : undefined));
  await page.route("**/admin/users", (route) => failing ? route.fulfill({ status: 503, json: { status: "error", message: "The database did not answer in time." } }) : route.fallback());
  await page.goto("/admin/people?user=2");
  const failure = page.getByRole("alert").filter({ hasText: "Could not load people" });
  await expect(failure).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("User not found")).toHaveCount(0);
  failing = false;
  await failure.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("dialog", { name: "Grace", exact: true })).toBeVisible();
});
