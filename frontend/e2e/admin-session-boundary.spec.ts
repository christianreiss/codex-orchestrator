import { expect, test, type Route } from "@playwright/test";
import { fixture, installFixtures, user } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

test("account changes give search a fresh snapshot while older requests finish", async ({ page }) => {
  let actor: "first" | "second" | null = "first";
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") return {
      ...fixture(path), authenticated: actor !== null, enforced: true,
      user: actor ? { ...user, id: actor === "first" ? 1 : 2, name: actor } : null,
    };
    if (path === "/admin/auth/logout") { actor = null; return {}; }
    if (path === "/admin/auth/login/method") return { methods: ["password"] };
    if (path === "/admin/auth/login") { actor = "second"; return {}; }
    return undefined;
  });

  let firstRead: Route | undefined;
  await page.route("**/admin/users", async (route) => {
    if (actor === "first") { firstRead = route; return; }
    return route.fulfill({ json: { users: [{ id: 2, username: "second-search-user" }] } });
  });
  await page.goto("/admin/dashboard");
  await page.getByRole("button", { name: "Account menu for first" }).waitFor();
  await page.keyboard.press("Control+k");
  await expect.poll(() => Boolean(firstRead)).toBe(true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Account menu for first" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByLabel("Username").fill("second");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Password", { exact: true }).fill("fixture");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Account menu for second" }).waitFor();

  const received = page.waitForResponse(response => response.url().endsWith("/admin/users"));
  await firstRead!.fulfill({ json: { users: [{ id: 1, username: "first-search-user" }] } });
  await received;
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("option", { name: "second-search-user" })).toBeVisible();
  await expect(page.getByRole("option", { name: "first-search-user" })).toHaveCount(0);
});

test("a role change updates controls in an open console", async ({ page }) => {
  let canManage = true;
  await installFixtures(page, path => path === "/admin/auth/status" ? {
    ...fixture(path), capabilities: canManage ? ["admin.read", "users.read", "users.manage"] : ["admin.read", "users.read"],
  } : undefined);
  const publish = await installOwnerUpdates(page);
  await page.goto("/admin/people");
  const create = page.getByRole("button", { name: /add (?:person|user)/i });
  await expect(create).toBeEnabled();
  canManage = false;
  await publish("user.updated", { user: { id: user.id } });
  await expect(create).toHaveCount(0);
});

test("the People page asks for an owner when no active account is one, and an admin can choose it", async ({ page }) => {
  const person = (id: number, access_level: string) => ({ id, name: `Person ${id}`, username: `person-${id}`, email: `person-${id}@example.test`, access_level, active: true });
  const users = [person(1, "admin"), person(2, "admin")];
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") return { ...fixture(path), user: { ...user, access_level: "admin", roles: ["admin"] }, roles: ["admin"] };
  });
  await page.route("**/admin/users", route => route.fulfill({ json: { users } }));
  await page.route("**/admin/users/2", route => {
    Object.assign(users[1], route.request().postDataJSON());
    return route.fulfill({ json: { user: users[1] } });
  });
  await page.goto("/admin/people");
  const notice = page.getByRole("status").filter({ hasText: "No active account is the owner" });
  await expect(notice).toContainText("choose the role Owner");
  await page.getByRole("row", { name: /Person 2/ }).getByRole("button").last().click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByLabel("Role").click();
  await page.getByRole("option", { name: "Owner" }).click();
  await page.getByRole("button", { name: /save/i }).click();
  await expect.poll(() => users[1].access_level).toBe("owner");
  await expect(notice).toHaveCount(0);
});

test("an admin cannot change an owner's row or grant Owner while an owner is active", async ({ page }) => {
  const person = (id: number, access_level: string) => ({ id, name: `Person ${id}`, username: `person-${id}`, email: `person-${id}@example.test`, access_level, active: true });
  const users = [person(1, "admin"), person(2, "owner"), person(3, "viewer")];
  let level = "admin";
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") return { ...fixture(path), user: { ...user, access_level: level, roles: [level] }, roles: [level] };
  });
  await page.route("**/admin/users", route => route.fulfill({ json: { users } }));
  await page.goto("/admin/people");
  const ownerRow = page.getByRole("row", { name: /Person 2/ });
  await expect(ownerRow).toContainText("Owner only");
  await expect(ownerRow.getByText(": only an owner can change an owner")).toBeAttached();
  await expect(ownerRow.getByRole("button", { name: /Actions for/ })).toHaveCount(0);
  await expect(ownerRow.getByRole("switch")).toBeDisabled();
  // Other rows keep their controls, and their role picker leaves Owner out.
  const viewerRow = page.getByRole("row", { name: /Person 3/ });
  await expect(viewerRow.getByRole("switch")).toBeEnabled();
  await viewerRow.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByLabel("Role").click();
  await expect(page.getByRole("option", { name: "Admin" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Owner" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  // A deep link to the owner does not open the editor.
  await page.goto("/admin/people?user=2");
  await expect(page.getByText("Only an owner can change an owner", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Edit user" })).toHaveCount(0);

  // An owner gets the full row, the deep link and the Owner role.
  level = "owner";
  await page.goto("/admin/people?user=2");
  await expect(page.getByRole("dialog", { name: "Edit user" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Edit user" })).toHaveCount(0);
  await expect(ownerRow).not.toContainText("Owner only");
  await expect(ownerRow.getByRole("switch")).toBeEnabled();
  await ownerRow.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByLabel("Role").click();
  await expect(page.getByRole("option", { name: "Owner" })).toBeVisible();
});

test("a failed sign-out keeps the operator in place with a retry, and a lost acknowledgement reconciles the session", async ({ page }) => {
  let signedIn = true;
  await installFixtures(page, path => path === "/admin/auth/status" ? {
    ...fixture(path), authenticated: signedIn, enforced: true, user: signedIn ? user : null,
  } : undefined);
  let attempts = 0;
  await page.route("**/admin/auth/logout", route => {
    if (++attempts === 2) signedIn = false;
    return route.abort("failed");
  });
  await page.goto("/admin/dashboard");
  const account = page.getByRole("button", { name: /Account menu for/ });
  await account.click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByText("Could not confirm sign-out")).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  await account.click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByLabel("Username")).toBeVisible();
  expect(attempts).toBe(2);
});
