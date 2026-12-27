import { expect, test, type Page } from "@playwright/test";
import { answerDraft } from "./admin-fixtures";

const target = "agent:11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const SEED = { id, version: 4, name: "Morning review", target, prompt: "Review the open changes", kind: "cron", at: null, cron: "0 9 * * 1-5", interval_minutes: null, timezone: "Europe/Berlin", enabled: true, persistent: false, progress_timeout_seconds: null, max_recovery_attempts: null, pause_reason: null, next_due_at: "2099-10-08T07:00:00Z", created_by: "admin:1", updated_by: "admin:1", last_run: null };
type Wake = Record<string, unknown>;
type Call = { method: string; body: any };

/** The page's own address and its JSON share a path: only a request for JSON is answered here. */
const asksJson = (route: import("@playwright/test").Route) => !!route.request().headers().accept?.includes("application/json");

async function fixture(page: Page, options: { manage?: boolean; seed?: Wake; list?: Wake[]; needs?: number; messaging?: boolean; addresses?: unknown[] } = {}) {
  const calls: Call[] = [];
  let schedule: Wake | null = options.seed ?? null;
  // Like the server: the list carries neither the prompt nor the runs.
  const listed = (row: Wake) => { const { prompt: _prompt, ...rest } = row; return rest; };
  await page.route("**/admin/**", (route) => {
    if (!asksJson(route)) return route.continue();
    const request = route.request(), path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["admin.read", "agent_messaging.read", ...(options.manage === false ? [] : ["agent_messaging.manage"])] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: new Date().toISOString(), dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: false });
    if (path === "/admin/agent-messaging/state") return json({ enabled: options.messaging !== false });
    if (path === "/admin/agent-messaging/addresses") return json({ addresses: options.addresses ?? [{ id: target.slice(6), address: target, name: "Beate", alias: "Review agent", engine: "codex", username: "ada", fqdn: "host.example", host_id: 1 }] });
    if (path === "/admin/schedules" && request.method() === "GET") return json({ schedules: options.list ?? (schedule ? [listed(schedule)] : []), needs_operator: options.needs ?? 0, next_cursor: null });
    if (path === "/admin/schedules" && request.method() === "POST") {
      calls.push({ method: "POST", body: request.postDataJSON() });
      schedule = { ...SEED, ...request.postDataJSON(), id, version: 1 };
      return json({ schedule, runs: [] });
    }
    if (path === `/admin/schedules/${id}` && request.method() === "GET") return json({ schedule, runs: [{ id: "run", due_at: "2026-10-08T12:00:00Z", status: "capacity_wait", recovery_count: 1, last_error: "schedule_capacity", next_attempt_at: "2099-10-08T12:05:00Z" }] });
    if (path === `/admin/schedules/${id}` && request.method() === "PATCH") {
      const body = request.postDataJSON();
      calls.push({ method: "PATCH", body });
      schedule = { ...schedule, ...body, version: Number(schedule!.version) + 1 };
      return json({ schedule, runs: [] });
    }
    if (path === `/admin/schedules/${id}` && request.method() === "DELETE") { calls.push({ method: "DELETE", body: request.postDataJSON() }); schedule = null; return json({ deleted: true }); }
    return json({});
  });
  return calls;
}
const row = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });
const wake = (over: Wake) => ({ ...SEED, id: "a", kind: "interval", cron: null, interval_minutes: 5, ...over });

test("a wake-up is created in words, read, paused, changed and deleted", async ({ page }) => {
  const calls = await fixture(page);
  await page.goto("/admin/schedules");
  await expect(page.getByRole("heading", { name: "Wake-ups", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New wake-up" }).click();
  const panel = page.getByRole("dialog");

  // Nothing is sent while something is missing, and each field says so itself.
  await panel.getByRole("button", { name: "Create wake-up" }).click();
  await expect(panel.getByText("Choose an agent.")).toBeVisible();
  await expect(panel.getByText("Say what the agent should do.")).toBeVisible();
  expect(calls).toEqual([]);

  await panel.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("combobox", { name: "Search agents" }).fill("Beate");
  await page.getByRole("option", { name: /Beate/ }).click();
  await panel.getByLabel("What it should do").fill("Continue the refund contracts.\nReport what is left.");
  await expect(panel.getByRole("button", { name: "Mon", exact: true })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "Tue", exact: true }).click();
  await panel.getByRole("button", { name: "Thu", exact: true }).click();
  await panel.getByLabel("Time", { exact: true }).fill("06:15");
  await panel.getByRole("button", { name: "Create wake-up" }).click();
  await expect(panel).toBeHidden();
  // The name comes from the first line of the task.
  expect(calls[0]).toEqual({ method: "POST", body: { name: "Continue the refund contracts.", target, prompt: "Continue the refund contracts.\nReport what is left.", kind: "cron", cron: "15 6 * * 1,3,5", at: null, interval_minutes: null, timezone: "Europe/Berlin", enabled: true, persistent: false, progress_timeout_seconds: null, max_recovery_attempts: null } });
  await expect(row(page, "Continue the refund contracts.")).toContainText("Mon, Wed and Fri at 06:15");

  await page.getByRole("button", { name: "Continue the refund contracts.", exact: true }).click();
  await expect(panel.getByTestId("wake-prompt")).toContainText("Report what is left.");
  await expect(panel.getByText("Waits for the provider")).toBeVisible();
  await expect(panel.getByText(/restarted once · next try/)).toBeVisible();
  await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBe(576);
  await panel.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Turn on", exact: true })).toBeVisible();
  expect(calls[1]).toEqual({ method: "PATCH", body: { version: 1, enabled: false } });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("row", { name: "Paused 1" })).toBeVisible();

  await row(page, "Continue the refund contracts.").getByRole("button", { name: "Delete Continue the refund contracts." }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete wake-up" }).click();
  await expect(page.getByText("No wake-ups yet")).toBeVisible();
  expect(calls[2]).toEqual({ method: "DELETE", body: { version: 2 } });
});

test("editing from the list keeps the prompt, and leaves the clock alone when the time did not change", async ({ page }) => {
  const calls = await fixture(page, { seed: SEED });
  await page.goto("/admin/schedules");
  await row(page, "Morning review").getByRole("button", { name: "Edit Morning review" }).click();
  const panel = page.getByRole("dialog");
  // The list does not carry the prompt: the form waits until it has arrived.
  await expect(panel.getByLabel("What it should do")).toHaveValue("Review the open changes");
  await panel.getByLabel("Name (optional)").fill("Morning check");
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(row(page, "Morning check")).toBeVisible();
  expect(calls[0]!.body).toEqual({ version: 4, name: "Morning check", target, prompt: "Review the open changes", enabled: true, persistent: false, progress_timeout_seconds: null, max_recovery_attempts: null });

  await row(page, "Morning check").getByRole("button", { name: "Edit Morning check" }).click();
  await panel.getByRole("button", { name: "Every", exact: true }).click();
  await panel.getByLabel("How many").fill("2");
  await panel.getByRole("combobox", { name: "Unit" }).click();
  await page.getByRole("option", { name: "hours" }).click();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(row(page, "Morning check")).toContainText("Every 2 hours");
  expect(calls[1]!.body).toMatchObject({ version: 5, kind: "interval", interval_minutes: 120, cron: null, at: null });
});

test("carrying on after a crash is off until asked for, and then needs a time without progress", async ({ page }) => {
  const calls = await fixture(page, { seed: SEED });
  await page.goto("/admin/schedules");
  await row(page, "Morning review").getByRole("button", { name: "Edit Morning review" }).click();
  const panel = page.getByRole("dialog");
  await panel.getByText("More options", { exact: true }).click();
  const carryOn = panel.getByRole("switch", { name: "Carry on after a crash" });
  await expect(carryOn).not.toBeChecked();
  await carryOn.click();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(panel.getByText("Between 1 minute and 7 days.")).toBeVisible();
  await panel.getByLabel("It hangs after this long without progress").fill("2");
  await panel.getByLabel("Give up after").fill("3");
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(panel).toBeHidden();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.body).toMatchObject({ persistent: true, progress_timeout_seconds: 120, max_recovery_attempts: 3 });
});

test("somebody who may only read sees the wake-ups and nothing to change them with", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, { manage: false, seed: SEED });
  await page.goto("/admin/schedules");
  await page.getByRole("button", { name: "Morning review" }).click();
  await expect(page.getByRole("dialog").getByTestId("wake-prompt")).toBeVisible();
  for (const name of ["New wake-up", "Edit", "Pause", "Delete"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
});

test("on a phone the agent is found by name, host or alias, and a failed save keeps every field", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.route("**/admin/schedules", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 409, json: { error: { message: "Version conflict" } } }) : route.fallback()));
  await page.goto("/admin/schedules");
  const create = page.getByRole("button", { name: "New wake-up" });
  await create.click();
  const panel = page.getByRole("dialog");
  await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBe(390);
  await panel.getByRole("combobox", { name: "Agent", exact: true }).click();
  const search = page.getByRole("combobox", { name: "Search agents" });
  await search.fill("no-such-agent");
  await expect(page.getByText("No matching agents.")).toBeVisible();
  await search.fill("host.example");
  await expect(page.getByRole("option", { name: /Beate/ })).toBeVisible();
  await search.fill("Review agent");
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(panel.getByRole("combobox", { name: "Agent", exact: true })).toContainText("Beate");
  await panel.getByLabel("What it should do").fill("Continue review");
  await panel.getByRole("button", { name: "Create wake-up" }).click();
  await expect(panel.getByRole("alert")).toContainText("Version conflict");
  await expect(panel.getByLabel("What it should do")).toHaveValue("Continue review");
  // Leaving asks first; staying keeps what was typed.
  await page.keyboard.press("Escape");
  await answerDraft(page, "Discard the new wake-up?", "Keep editing");
  await expect(panel.getByLabel("What it should do")).toHaveValue("Continue review");
  await page.keyboard.press("Escape");
  await answerDraft(page, "Discard the new wake-up?", "Discard");
  await expect(panel).toBeHidden();
  await expect(create).toBeFocused();
});

test("a refused pause says so where it was asked for, and Try again sends it once more", async ({ page }) => {
  const calls = await fixture(page, { seed: SEED });
  let refuse = true;
  await page.route(`**/admin/schedules/${id}`, (route) => (refuse && route.request().method() === "PATCH" ? route.fulfill({ status: 409, json: { error: { message: "Version conflict" } } }) : route.fallback()));
  await page.goto("/admin/schedules");
  // In the list, under the name.
  await row(page, "Morning review").getByRole("button", { name: "Pause Morning review" }).click();
  await expect(row(page, "Morning review").getByRole("alert")).toContainText("Not saved: Version conflict");
  await expect(page.getByRole("alert")).toHaveCount(1);
  // In the open wake-up, beside its buttons; the list behind it does not repeat it.
  await page.getByRole("button", { name: "Morning review", exact: true }).click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByRole("alert")).toContainText("Not saved: Version conflict");
  refuse = false;
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(panel.getByRole("button", { name: "Turn on", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(calls).toEqual([{ method: "PATCH", body: { version: 4, enabled: false } }]);
});

test("an agent nobody knows any more stays the one that is woken until another is chosen", async ({ page }) => {
  const unknown = "agent:33333333-3333-4333-8333-333333333333";
  const calls = await fixture(page, { seed: { ...SEED, name: "Legacy target", target: unknown } });
  await page.goto("/admin/schedules");
  await expect(row(page, "Legacy target")).toContainText("Unknown agent");
  await row(page, "Legacy target").getByRole("button", { name: "Edit Legacy target" }).click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByRole("combobox", { name: "Agent" })).toContainText(unknown);
  // Nothing changed, nothing to save; another name leaves the agent as it is.
  await expect(panel.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await panel.getByRole("textbox", { name: "Name" }).fill("Legacy review");
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(panel).toBeHidden();
  expect(calls[0]!.body).toMatchObject({ name: "Legacy review", target: unknown, version: 4, persistent: false });
});

test("wake-ups whose agent is gone are out of the way until All is chosen", async ({ page }) => {
  await fixture(page, { list: [wake({ id: "a", name: "Live review" }), wake({ id: "b", name: "Dead review", enabled: false, pause_reason: "agent_gone", next_due_at: null })] });
  await page.goto("/admin/schedules");
  await expect(row(page, "Live review")).toBeVisible();
  await expect(row(page, "Dead review")).toHaveCount(0);
  await page.getByRole("group", { name: "Wake-ups shown" }).getByRole("button", { name: /^All/ }).click();
  await expect(row(page, "Dead review")).toContainText("Its agent has been gone for a day");
  await expect(page.getByRole("row", { name: "Agent gone 1" })).toBeVisible();
});

test("the agent list stays inside a low window and scrolls there", async ({ page }) => {
  await fixture(page, { addresses: Array.from({ length: 14 }, (_, n) => { const uuid = "00000000-0000-4000-8000-" + String(n).padStart(12, "0"); return { id: uuid, address: "agent:" + uuid, name: "Agent " + n, alias: null, engine: "codex", username: "operator", fqdn: "host.example", host_id: 1 }; }) });
  await page.setViewportSize({ width: 1280, height: 360 });
  await page.goto("/admin/schedules");
  await page.getByRole("button", { name: "New wake-up" }).click();
  await page.getByRole("dialog").getByRole("combobox", { name: "Agent" }).click();
  await expect(page.getByRole("option")).toHaveCount(14);
  await expect.poll(() => page.locator("[data-popover-content] [role=listbox]").evaluate((list) => { const box = list.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; })).toBe(true);
  const last = page.getByRole("option", { name: /Agent 13/ });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
});

test("a wake-up that is stuck comes first and carries what gets it going again", async ({ page }) => {
  await fixture(page, { needs: 2, list: [
    wake({ id: "a", name: "Fine one" }),
    wake({ id: "b", name: "No daemon", last_run: { status: "blocked", reason: "schedule_host_not_persistent", at: "2026-10-20T12:00:00Z" } }),
    wake({ id: "c", name: "Gave up", enabled: false, pause_reason: "recovery_limit_reached", last_run: { status: "blocked", reason: "recovery_limit_reached", at: "2026-10-20T12:00:00Z" } }),
  ] });
  await page.goto("/admin/schedules");
  await expect(page.getByText("2 wake-ups need you")).toBeVisible();
  const names = page.getByRole("row").getByRole("button", { name: /^(Fine one|No daemon|Gave up)$/ });
  await expect(names).toHaveText(["No daemon", "Gave up", "Fine one"]);
  await expect(row(page, "No daemon")).toContainText("Host keeps no agent running");
  await expect(row(page, "No daemon").getByRole("link", { name: "Open host" })).toHaveAttribute("href", /hosts\/1$/);
  await expect(row(page, "Gave up").getByRole("button", { name: "Turn on again" })).toBeVisible();
});

test("with Messaging off the page says that nobody is woken, and shows no next time", async ({ page }) => {
  await fixture(page, { list: [wake({ name: "Review" })], messaging: false });
  await page.goto("/admin/schedules");
  await expect(page.getByText("Messaging is off")).toBeVisible();
  await expect(page.getByRole("link", { name: "Messaging options" })).toHaveAttribute("href", /agent-messaging#service-state$/);
  await expect(row(page, "Review")).toContainText("On hold");
});
