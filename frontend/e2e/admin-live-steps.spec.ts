import { fixture, installFixtures } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/** LiveSteps (DESIGN.md, LIVE-1): work the console starts that runs elsewhere shows its steps live. */

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

async function addHost(page: Page, stamps: Record<string, string | null>) {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const host: Record<string, unknown> = {
    ...detail.host, id: 7, fqdn: "fresh.example.test",
    claude_last_refresh: null, grok_last_refresh: null, kimi_last_refresh: null,
    installer_used_at: null, last_cron_check: null, last_refresh: null, ...stamps,
  };
  await installFixtures(page, (path) => {
    if (path === "/admin/hosts/register") return { host, installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (path === "/admin/hosts/7/detail") return { host };
  });
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/hosts?dialog=new-host");
  await page.getByLabel("Hostname (FQDN)").fill("fresh.example.test");
  await page.getByRole("dialog", { name: "Add host" }).getByRole("button", { name: "Add host", exact: true }).click();
  return { host, emit, list: page.getByRole("list", { name: "Install progress" }) };
}

test("the install timeline marks the step it waits on and announces each step that lands", async ({ page }) => {
  const { host, emit, list } = await addHost(page, { installer_used_at: ago(4) });
  const steps = list.getByRole("listitem");
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText(/Installer download\s*\(done\)/);
  await expect(steps.nth(1)).toHaveAttribute("aria-current", "step");
  await expect(steps.nth(1)).toContainText(/Host agent install\s*\(in progress\)/);
  await expect(steps.nth(2)).toContainText(/First sync\s*\(pending\)/);
  await expect(steps.nth(2)).not.toHaveAttribute("aria-current", /.*/);
  // Silent on the first render: nothing moved yet.
  const live = page.locator('ol[aria-label="Install progress"] + p[aria-live="polite"]');
  await expect(live).toHaveText("");

  host.last_cron_check = ago(1);
  await emit("host.updated", { id: 7 });
  await expect(steps.nth(2)).toHaveAttribute("aria-current", "step");
  await expect(live).toHaveText("Host agent install: done. First sync: in progress.");
});

test("the active step spins, and stops spinning under reduced motion", async ({ page }) => {
  const spin = async () => page.getByRole("list", { name: "Install progress" }).locator('[aria-current="step"] svg').evaluate((el) => getComputedStyle(el).animationName);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await addHost(page, {});
  expect(await spin()).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await spin()).toBe("none");
});

test("a host that is installed again starts from the first step, and its old times never count", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const host: Record<string, unknown> = { ...detail.host, id: 7, fqdn: "again.example.test", presence: "offline", last_contact_at: ago(600), last_cron_check: ago(600), last_refresh: ago(601), installer_used_at: ago(620), installer_expires_at: ago(600) };
  let lifetime = 30;
  await installFixtures(page, (path) => {
    if (path === "/admin/hosts/7/detail") return { host };
    if (path !== "/admin/hosts/7/installer") return undefined;
    host.installer_used_at = null;
    host.installer_expires_at = ago(-lifetime);
    return { installer: { token: "t", mode: "single", label: "Codex installer", url: "https://orchestrator.example.test/install/t", command: `printf 'again ${lifetime}'`, expires_at: host.installer_expires_at } };
  });
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/hosts/7");
  await page.getByRole("button", { name: "More host actions" }).click();
  await page.getByRole("menuitem", { name: "Reinstall…" }).click();
  const dialog = page.getByRole("dialog", { name: "Install command" });
  const steps = dialog.getByRole("list", { name: "Install progress" }).getByRole("listitem");
  await expect(steps).toContainText([/Installer download\s*\(in progress\)/, /Host agent install\s*\(pending\)/, /First sync\s*\(pending\)/]);
  await expect(dialog).not.toContainText("is set up and syncing");
  await expect(dialog.getByRole("button", { name: "New command" })).toHaveCount(0);

  host.installer_used_at = ago(1);
  await emit("host.updated", { id: 7 });
  await expect(steps).toContainText([/Installer download\s*\(done\)/, /Host agent install\s*\(in progress\)/, /First sync\s*\(pending\)/]);
  host.last_cron_check = ago(0);
  await emit("host.updated", { id: 7 });
  await expect(steps.nth(2)).toContainText(/First sync\s*\(done\)/);
  await expect(dialog).toContainText("again.example.test is set up and syncing.");

  // A command that lapsed unused says so, on a host that was installed before too.
  lifetime = -1;
  await dialog.getByRole("button", { name: "Create a new one" }).click();
  await expect(dialog).toContainText("This command has expired");
  await expect(dialog.getByRole("button", { name: "New command" })).toBeVisible();
});

const destroyHost = (id: number, fqdn: string, status: string, residue: string[] = []) =>
  ({ host_id: id, fqdn, status, residue, reported_at: status === "pending" ? null : ago(2) });

async function destroyFixture(page: Page) {
  const hosts = [
    destroyHost(1, "running.example.test", "running"),
    destroyHost(2, "waiting-b.example.test", "pending"),
    destroyHost(3, "failed.example.test", "failed", ["/home/ada/.grok: device or resource busy"]),
    destroyHost(4, "waiting-a.example.test", "pending"),
    ...[5, 6, 7, 8, 9, 10].map((id) => destroyHost(id, `done-${id}.example.test`, "done")),
  ];
  const counts = () => ({
    pending: hosts.filter((h) => h.status === "pending").length,
    running: hosts.filter((h) => h.status === "running").length,
    done: hosts.filter((h) => h.status === "done").length,
    failed: hosts.filter((h) => h.status === "failed").length,
  });
  await installFixtures(page, (path) => {
    if (path === "/admin/engines/state") {
      return { engines: (["codex", "claude", "grok", "kimi"] as const).map((engine) => ({ engine, label: engine, enabled: engine !== "grok", updated_at: null, updated_by: null, assigned_hosts: 1 })) };
    }
    if (path === "/admin/engines/grok/destroy/purge") return { purged: true, payloads: 4, accounts: 3, hosts_unassigned: 2 };
    if (path === "/admin/engines/grok/destroy") {
      return { engine: "grok", request: { request_id: "r1", requested_at: ago(30), requested_by: "operator" }, counts: counts(), hosts };
    }
  });
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/engines?engine=grok");
  return { hosts, emit, zone: page.locator("#grok-danger") };
}

test("engine destroy shows a live row per unfinished host and collapses the finished ones", async ({ page }) => {
  const { hosts, emit, zone } = await destroyFixture(page);
  await expect(zone).toContainText("6 of 10 hosts removed · 1 removing · 2 waiting for their next sync · 1 failed");
  const open = zone.getByRole("list", { name: "Hosts not finished" }).locator(":scope > li");
  await expect(open).toHaveCount(4);
  // Failed first, then running, then the waiting ones by name.
  await expect(open.nth(0)).toContainText("failed.example.test");
  await expect(open.nth(0).getByRole("list", { name: "Removal on failed.example.test" })).toContainText(/Not removed\s*\(failed\)/);
  await expect(open.nth(0)).toContainText("Left behind:");
  await expect(open.nth(0)).toContainText("/home/ada/.grok: device or resource busy");
  await expect(open.nth(1)).toContainText("running.example.test");
  await expect(open.nth(1).locator('[aria-current="step"]')).toContainText("Removing");
  await expect(open.nth(2)).toContainText("waiting-a.example.test");
  // A host that has not picked the request up never reads as removing.
  const waiting = open.nth(2).locator('[aria-current="step"]');
  await expect(waiting).toContainText("Picked up");
  await expect(waiting).toContainText("at the host's next sync");
  await expect(open.nth(2)).not.toContainText("Removing");

  const finished = zone.getByText("6 hosts finished", { exact: true });
  await expect(finished).toBeVisible();
  await expect(zone.getByRole("list", { name: "Hosts that removed Grok" })).toBeHidden();
  await finished.click();
  await expect(zone.getByRole("list", { name: "Hosts that removed Grok" }).locator(":scope > li")).toHaveCount(6);

  expect((await new AxeBuilder({ page }).include("#grok-danger").analyze()).violations).toEqual([]);

  // A host report reaches the console as engine.state.changed; the row moves without a poll.
  hosts[0]!.status = "done";
  await emit("engine.state.changed", { engine: "grok" });
  await expect(zone).toContainText("7 of 10 hosts removed · 2 waiting for their next sync · 1 failed");
  await expect(zone.getByRole("list", { name: "Hosts not finished" }).locator(":scope > li")).toHaveCount(3);
  await expect(zone.getByText("7 hosts finished", { exact: true })).toBeVisible();
});

test("an owner commit to the destroy table re-reads the progress too", async ({ page }) => {
  const { hosts, emit, zone } = await destroyFixture(page);
  await expect(zone).toContainText("6 of 10 hosts removed");
  hosts[2]!.status = "done";
  hosts[2]!.residue = [];
  await emit("control_state.changed", { tables: ["engineDestroyHosts"] });
  await expect(zone).toContainText("7 of 10 hosts removed · 1 removing · 2 waiting for their next sync");
  await expect(zone).not.toContainText("Left behind:");
});

test("purging an engine's server data asks for the engine's name and says what went", async ({ page }) => {
  const { zone } = await destroyFixture(page);
  await zone.getByRole("button", { name: "Force purge server data" }).click();
  const ask = page.getByRole("dialog", { name: "Force purge Grok server data?" });
  await expect(ask).toContainText("4 hosts have not finished removing Grok.");
  await expect(ask.getByRole("button", { name: "Force purge" })).toBeDisabled();
  await ask.getByRole("textbox").fill("grok");
  const sent = page.waitForRequest((request) => request.url().endsWith("/admin/engines/grok/destroy/purge"));
  await ask.getByRole("button", { name: "Force purge" }).click();
  expect((await sent).postDataJSON()).toEqual({ force: true });
  await expect(ask).toHaveCount(0);
  await expect(zone.getByRole("status").filter({ hasText: "3 Grok accounts deleted on the server · taken off 2 hosts" })).toBeVisible();
});
