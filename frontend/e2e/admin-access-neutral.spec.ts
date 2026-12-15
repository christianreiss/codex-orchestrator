import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

/** Access pages state facts neutrally: a role, a trust level or a module that is off by choice is not a fault (operator rule C1). */
const STATUS_HUES = /\b(?:bg|text|border)-(?:destructive|warning)/;

test("roles are neutral badges", async ({ page }) => {
  const person = (id: number, level: string) => ({ id, name: `Person ${id}`, username: `p${id}`, email: `p${id}@example.org`, access_level: level, active: true, created_at: "2026-10-01T00:00:00Z", last_login_at: null });
  await installFixtures(page, (path) => path === "/admin/users" ? { users: [person(1, "owner"), person(2, "admin"), person(3, "fleet_operator"), person(4, "trusted_user"), person(5, "viewer")] } : undefined);
  await page.goto("/admin/people");
  for (const label of ["Admin", "Fleet Operator", "Trusted User", "Viewer"]) {
    const badge = page.getByRole("cell").getByText(label, { exact: true }).locator("visible=true").first();
    await expect(badge).toBeVisible();
    expect(await badge.getAttribute("class")).not.toMatch(STATUS_HUES);
  }
});

test("secrets: loading and empty states are plain, and a store switched off is a neutral note", async ({ page }) => {
  let state: { enabled: boolean; count: number; updated_at: string | null } = { enabled: true, count: 0, updated_at: null };
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await installFixtures(page, (path) => path === "/admin/secrets/state" ? state : path === "/admin/secrets" ? { secrets: [] } : undefined);
  await page.route("**/admin/secrets/state", async (route) => { if (route.request().method() === "GET") await held; await route.fallback(); });
  await page.goto("/admin/secrets");
  await expect(page.getByText("Checking store…")).toBeVisible();
  await expect(page.getByText("Store state unavailable")).toHaveCount(0);
  release();
  await expect(page.getByText("Secrets store", { exact: true })).toBeVisible();
  await expect(page.getByText("No secrets yet", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("make it useful", { exact: false })).toHaveCount(0);
  state = { enabled: false, count: 0, updated_at: null };
  await page.reload();
  const note = page.getByRole("status").filter({ hasText: "The store is off" });
  await expect(note).toBeVisible();
  expect(await note.getAttribute("class")).not.toMatch(STATUS_HUES);
});

test("external clients: trust is neutral, and listening follows the clock", async ({ page }) => {
  const now = Date.now();
  const client = (id: string, trust: string, last: string | null) => ({ id, name: `bot-${id}`, description: "", trust, enabled: true, key_prefix: `k${id}`, project_repository_key: null, address: null, last_poll_at: last, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
  await page.clock.install({ time: now });
  await installFixtures(page, (path) => path === "/admin/external-clients" ? { clients: [client("a", "operator", new Date(now - 30_000).toISOString()), client("b", "trusted", null), client("c", "untrusted", new Date(now - 30_000).toISOString())] } : undefined);
  await page.goto("/admin/external-clients");
  const rowOf = (name: string) => page.getByRole("row").filter({ hasText: name });
  for (const trust of ["operator", "trusted"]) expect(await page.getByRole("cell").getByText(trust, { exact: true }).first().getAttribute("class")).not.toMatch(STATUS_HUES);
  await expect(rowOf("bot-a")).toContainText("listening");
  await expect(rowOf("bot-b")).toContainText("never connected");
  // The poll stopped 30 s ago; two minutes later nothing else refetched, yet the badge no longer claims it is listening.
  await page.clock.fastForward(120_000);
  await expect(rowOf("bot-a")).toContainText("not listening");
  await expect(rowOf("bot-a")).not.toContainText(/(?<!not )listening/);
});

test("People says in one line what each role may do and offers the matrix", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/people");
  const section = page.locator("#roles");
  await expect(section.getByText("Reads the console. Changes nothing except their own sign-in.")).toBeVisible();
  await section.getByText("Show the full table").click();
  const table = section.getByRole("table", { name: "Capabilities each role holds" });
  const manage = table.getByRole("row", { name: /Change host settings and install commands/ });
  await expect(manage.getByRole("cell").nth(1)).toHaveText("Yes");
  await expect(manage.getByRole("cell").nth(2)).toHaveText("—No");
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
