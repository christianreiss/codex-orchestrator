/**
 * D-5: a shorter retention period asks first, with the count of what goes;
 * turning automatic server cleanup on is separate from deleting now.
 */
import { expect, test } from "@playwright/test";
import { fixture, installFixtures } from "./admin-fixtures";

type Write = { path: string; body: unknown };

test("a shorter inactive-host window names the hosts it removes; a longer one saves directly", async ({ page }) => {
  let days = 30;
  let failPreview = false;
  const writes: Write[] = [];
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/prune-policy") return;
    if (body != null) { writes.push({ path: "save", body }); days = (body as { inactivity_days: number }).inactivity_days; }
    return { inactivity_window_days: days };
  });
  // Registered after installFixtures, so it wins over the catch-all.
  await page.route("**/admin/prune-policy/preview", (route) => {
    writes.push({ path: "preview", body: route.request().postDataJSON() });
    return failPreview
      ? route.fulfill({ status: 503, json: { status: "error", message: "Preview unavailable" } })
      : route.fulfill({ json: { status: "ok", data: { inactivity_window_days: 7, current_days: days, would_remove: 2, hosts: [{ id: 4, fqdn: "old-one.example.org", last_contact_at: null }, { id: 5, fqdn: "old-two.example.org", last_contact_at: null }] } } });
  });
  await page.goto("/admin/settings?group=hosts");
  const prune = page.locator("#prune-policy");
  const input = prune.getByLabel("Days without contact");
  const save = prune.getByRole("button", { name: "Save", exact: true });
  await expect(prune).toContainText("After 30 days");
  await prune.getByRole("button", { name: "Removal of inactive hosts", exact: true }).click();
  await expect(input).toHaveValue("30");

  await input.fill("7");
  await save.click();
  const ask = page.getByRole("dialog", { name: "Remove hosts after 7 days?" });
  await expect(ask).toContainText("2 hosts have not checked in for that long and are removed right away.");
  await expect(ask.getByTestId("prune-preview-hosts")).toContainText("old-one.example.org");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual([{ path: "preview", body: { inactivity_days: 7 } }]);
  await save.click();
  await ask.getByRole("button", { name: "Remove 2 hosts and save" }).click();
  await expect.poll(() => writes.at(-1)).toEqual({ path: "save", body: { inactivity_days: 7 } });
  await expect(prune).toContainText("After 7 days");

  // Longer: no question.
  await input.fill("45");
  await save.click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => writes.at(-1)).toEqual({ path: "save", body: { inactivity_days: 45 } });
  await expect(prune).toContainText("After 45 days");

  // A preview that fails saves nothing.
  failPreview = true;
  await input.fill("10");
  await save.click();
  await expect(prune.getByRole("alert")).toContainText("so nothing was saved");
  expect(writes.filter((w) => w.path === "save")).toHaveLength(2);
});

test("housekeeping asks before deleting more, with the hosts that follow the rule", async ({ page }) => {
  const rule = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
  let effective = { ...rule, source: "fleet", override: null, fleet: rule };
  const writes: unknown[] = [];
  const hostsFixture = fixture("/admin/hosts") as { hosts: Array<Record<string, unknown>> };
  const host = hostsFixture.hosts[0]!;
  await installFixtures(page, (path, body) => {
    if (path === "/admin/session-housekeeping") return { codex: effective, claude: effective, grok: effective, kimi: effective };
    if (path === "/admin/session-housekeeping/codex" && body != null) { writes.push(body); const saved = body as typeof rule; effective = { ...saved, source: "fleet", override: null, fleet: saved }; return effective; }
    if (path === "/admin/hosts") return { ...hostsFixture, hosts: [1, 2, 3].map((id) => ({ ...host, id, fqdn: `h${id}.example.org`, engines: "codex", engines_list: ["codex"] })) };
    if (path === "/admin/settings/host-overrides") return { auto_update: 0, launch_picker: 0, reverse_dns: 0, rtk: { codex: 0, claude: 0, grok: 0, kimi: 0 }, session_housekeeping: { codex: 1, claude: 0, grok: 0, kimi: 0 } };
  });
  await page.goto("/admin/settings?group=retention#session-housekeeping");
  const row = page.locator("#session-housekeeping-codex");
  const days = row.getByLabel("Keep for (days)");
  const save = row.getByRole("button", { name: "Save", exact: true });
  await expect(row).toContainText("1 host keeps its own value");
  await row.getByRole("button", { name: "Codex", exact: true }).click();
  await expect(days).toHaveValue("30");
  await days.fill("14");
  await save.click();
  const ask = page.getByRole("dialog", { name: "Delete more Codex sessions?" });
  await expect(ask).toContainText("2 hosts follow this rule; each deletes Codex transcripts older than 14 days");
  await expect(ask).toContainText("Hosts do not report how many sessions that is.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual([]);
  await save.click();
  await ask.getByRole("button", { name: "Save rule" }).click();
  await expect.poll(() => writes).toEqual([{ ...rule, retention_days: 14 }]);

  // Longer keeps more: saved directly.
  await expect(days).toHaveValue("14");
  await days.fill("60");
  await save.click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => writes.length).toBe(2);
});

test("automatic server cleanup turns on with a count and no run; deleting now needs it on; off is one click", async ({ page }) => {
  const state = fixture("/admin/server-retention") as Record<string, unknown> & { policy: Record<string, unknown> };
  state.policy = { ...state.policy, armed: false };
  const writes: Write[] = [];
  const previews: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/server-retention") {
      if (body != null) { writes.push({ path, body }); state.policy = (body as { policy: Record<string, unknown> }).policy; state.revision = `rev-${writes.length}`; }
      return { ...state };
    }
    if (path === "/admin/server-retention/preview") {
      previews.push(body);
      return { revision: state.revision, observed_at: "2026-10-24T20:00:00Z", families: { auditlogs: { eligible: 37, retained: 1 }, adminaudit: { eligible: 5, retained: 1 }, quota: { eligible: 9, retained: 1 }, receipts: { eligible: 2, retained: 1 }, portal: { eligible: 4, retained: 1 }, conversations: { eligible: 0, retained: 1 } }, history: { sessions: 1, messages: 1, note: "Checked again before deletion." } };
    }
    if (path === "/admin/server-retention/run") { writes.push({ path, body }); return { id: "x", status: "running" }; }
  });
  await page.goto("/admin/settings#retention");
  const automatic = page.getByRole("switch", { name: "Automatic deletion" });
  const periods = page.locator("#retention-periods");
  const now = page.locator("#retention-now");
  await expect(automatic).not.toBeChecked();
  await now.getByRole("button", { name: "Delete old history now" }).click();
  await expect(now.getByRole("table")).toContainText("37");
  await expect(now).toContainText("Works once automatic deletion is on.");
  await expect(now.getByRole("button", { name: /^Delete old history…/ })).toHaveCount(0);

  // While off, a shorter history period still deletes ended sessions and conversations: it asks, counting only those.
  await periods.getByRole("button", { name: "Retention periods" }).click();
  await periods.getByLabel("Ended sessions (hours)").fill("12");
  await periods.getByRole("button", { name: "Save", exact: true }).click();
  const shorten = page.getByRole("dialog", { name: "Shorten how long server history is kept?" });
  await expect(shorten).toContainText("deletes 4 records: 4 ended sessions.");
  await shorten.getByRole("button", { name: "Cancel" }).click();
  await periods.getByLabel("Ended sessions (hours)").fill("24");

  await automatic.click();
  const arm = page.getByRole("dialog", { name: "Turn on automatic deletion?" });
  await expect(arm).toContainText("It starts right away and deletes 53 records: 37 audit records, 5 admin events, 9 usage readings, 2 command receipts.");
  // Nothing is claimed while the question is open.
  await expect(page.locator("#retention-armed")).toHaveAttribute("aria-checked", "false");
  expect(previews.at(-1)).toMatchObject({ policy: { armed: true } });
  await arm.getByRole("button", { name: "Turn on automatic deletion" }).click();
  await expect(automatic).toBeChecked();
  expect(writes).toEqual([{ path: "/admin/server-retention", body: { policy: { ...state.policy, armed: true }, expected_revision: "retention-fixture-v1" } }]);

  await expect(now.getByRole("button", { name: "Delete old history…", exact: true })).toBeEnabled();

  await automatic.click();
  await expect(automatic).not.toBeChecked();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(writes.map((w) => (w.body as { policy: { armed: boolean } }).policy.armed)).toEqual([true, false]);
});
