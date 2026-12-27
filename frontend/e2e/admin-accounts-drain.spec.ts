import { expect, test, type Page } from "@playwright/test";

// Account drains and sessions stopped at a usage limit on Accounts, against mocked admin routes.
const reset = "2026-12-01T12:00:00Z";
function account(id: number, label: string, weekly: number, drain: Record<string, unknown> | null = null, engine = "claude", max = 95, handover = max) {
  return {
    id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: reset, generation: 1, refresh_state: "idle",
    usage: { supported: true, fetched_at: reset, checked_at: reset, stale: false, current_window: null, short_used_percent: 20, short_resets_at: reset, weekly_used_percent: weekly, weekly_resets_at: reset },
    sessions: [], drain, drain_max_percent: max, drain_ceiling_percent: handover,
  };
}
const activeDrain = {
  account_id: 1, target_percent: 95, pull: true, started_at: "2026-11-28T08:00:00Z", started_by: "operator", long_resets_at: reset, until: reset,
  state: "active", ended_at: null, ended_reason: null, phase: "open", weekly_percent: 88, waiting_until: null,
};
function stop(id: string, name: string, mode: "continue" | "manual", reason: string | null) {
  return {
    id, state: "open", version: 3, engine: "claude", host: { id: 7, fqdn: "build01.example" }, agent: { address: `agent:${id}`, launch_name: name },
    session_id: `sess-${id}`, native_session_id: `native-${id}`, username: "ada", cwd: "/srv/app", account: { id: 1, label: "Claude Alpha" }, window: "long",
    reset_at: reset, proof: "quota_limit", stopped_at: "2026-11-28T09:00:00Z", watchdog_id: null, schedule_id: null, resume_mode: null, resolved_at: null,
    resolved_by: null, last_error: null, resume: { mode, reason, command: `clx resume native-${id}` },
  };
}

async function fixtures(page: Page, engine = "claude", liveSwitch: boolean | null = null, max = 95, handover = max, alphaDrain: Record<string, unknown> = activeDrain, noStops = false) {
  const name = engine === "claude" ? "Claude" : "Codex";
  const accounts = [account(1, `${name} Alpha`, 88, alphaDrain, engine, max, handover), account(2, `${name} Beta`, 30, null, engine, max, handover)];
  const stops = noStops ? [] : [stop("s1", "Manual agent", "manual", "host_not_persistent"), stop("s2", "Live agent", "continue", null)];
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const path = new URL(request.url()).pathname;
    const method = request.method();
    let body: unknown = {};
    if (path === "/admin/auth/status") body = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: ["auth.manage", "auth.metadata.read", "agent_messaging.read", "agent_messaging.manage"] };
    else if (path === "/admin/setup/status") body = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: reset } };
    else if (path === "/admin/ws/info") body = { enabled: false };
    else if (path === "/admin/accounts" && method === "GET") body = { accounts };
    else if (path === `/admin/accounts/live-switch/${engine}` && method === "GET" && liveSwitch !== null) body = { engine, live_switch: liveSwitch };
    else if (path === "/admin/quota-stops" && method === "GET") body = { stops, open_count: stops.filter((s) => s.state === "open").length, recovering_count: 0, server_time: "2026-11-28T10:00:00Z" };
    else if (method !== "GET") {
      const payload = request.postData() ? request.postDataJSON() : {};
      writes.push({ method, path, body: payload });
      if (path === "/admin/accounts/2/drain") body = { drain: { ...activeDrain, account_id: 2, target_percent: payload.target_percent, pull: true }, superseded: [{ account_id: 1, account_label: `${name} Alpha` }] };
      else if (path === "/admin/accounts/1/drain" && method === "DELETE") body = { account_id: 1, drain: { ...alphaDrain, state: "ended", phase: "ended", ended_reason: "stopped", ended_at: reset } };
      else if (path === "/admin/quota-stops/s2/resume") { stops[1]!.state = "recovering"; stops[1]!.resume_mode = "continue"; body = { stop: stops[1], switch_requested: false }; }
    }
    await route.fulfill({ json: { status: "ok", data: body } });
  });
  return writes;
}

const rowOf = (page: Page, name: string | RegExp) => page.getByRole("row", { name });
const nowPart = (page: Page, name: RegExp) => rowOf(page, name).getByTestId("account-status").locator("[data-part=usage]");
/** Opens an account's sheet from its row; returns its "Now" line. */
async function nowOf(page: Page, name: string) {
  await page.getByTestId("account-row").getByRole("button", { name, exact: true }).click();
  return page.getByTestId("account-detail").getByTestId("account-usage-detail");
}
const TARGET = { name: "Stop at weekly usage (%)" };

test("a draining account reads as draining, not near quota, and another can be drained", async ({ page }) => {
  const writes = await fixtures(page);
  await page.goto("/admin/accounts?open=claude");
  await expect(page.getByTestId("summary-next")).toHaveText("New sessions go to Claude Alpha while it drains");
  await expect(page.getByTestId("account-summary")).not.toContainText("Near quota");
  await expect(nowPart(page, /^Claude Alpha/)).toHaveText("Draining");
  await expect(nowPart(page, /^Claude Alpha/)).toHaveAttribute("data-tone", "muted");
  const now = await nowOf(page, "Claude Alpha");
  await expect(now).toContainText("Draining");
  await expect(now).toContainText("Weekly 88% → 95%");
  await page.keyboard.press("Escape");
  await rowOf(page, /^Claude Beta/).getByRole("button", { name: "Actions for Claude Beta" }).click();
  await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("spinbutton", TARGET)).toHaveValue("95");
  // One drain per engine: the dialog names the drain this one ends.
  await expect(dialog.getByTestId("drain-replaces")).toContainText("this one ends the drain of Claude Alpha");
  await dialog.getByRole("spinbutton", TARGET).fill("40");
  await expect(dialog.getByRole("button", { name: "Start drain" })).toBeDisabled();
  await expect(dialog.getByText("A whole number from 50 to 95.")).toBeVisible();
  await dialog.getByRole("spinbutton", TARGET).fill("90");
  // Every drain moves running sessions: there is no choice to make.
  await expect(dialog.getByRole("switch")).toHaveCount(0);
  await expect(dialog.getByTestId("drain-moves-running")).toContainText("Running sessions move here too while it has room, and back when the drain ends.");
  await dialog.getByRole("button", { name: "Start drain" }).click();
  await expect.poll(() => writes.find((w) => w.path === "/admin/accounts/2/drain")).toMatchObject({ method: "POST", body: { target_percent: 90 } });
  expect(writes.find((w) => w.path === "/admin/accounts/2/drain")?.body).not.toHaveProperty("pull");
  await expect(page.getByText("Drain saved; the drain of Claude Alpha ended")).toBeVisible();
});

// A drain stored before 2026-11-30 may still say `pull: false`; every stop hands the sessions back.
for (const pull of [true, false]) {
  test(`stopping a drain (stored pull ${pull}) says its running sessions go back`, async ({ page }) => {
    const writes = await fixtures(page, "claude", null, 95, 95, { ...activeDrain, pull, pull_room: true });
    await page.goto("/admin/accounts?open=claude");
    await rowOf(page, /^Claude Alpha/).getByRole("button", { name: "Actions for Claude Alpha" }).click();
    await page.getByRole("menuitem", { name: "Stop drain", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Stop the drain of Claude Alpha?" })).toBeVisible();
    await expect(dialog).toContainText("go back to the other accounts as soon as they can switch, and none move here again for at least 15 minutes");
    await dialog.getByRole("button", { name: "Stop drain" }).click();
    await expect.poll(() => writes.find((w) => w.path === "/admin/accounts/1/drain")?.method).toBe("DELETE");
  });
}

test("an auto-drain reads as Draining (auto) with the time to its reset, and stops as usual", async ({ page }) => {
  const until = new Date(Date.now() + 11 * 3_600_000 + 60_000).toISOString();
  const writes = await fixtures(page, "claude", null, 100, 95, { ...activeDrain, started_by: "auto", target_percent: 100, until });
  await page.goto("/admin/accounts?open=claude");
  const alpha = rowOf(page, /^Claude Alpha/);
  await expect(nowPart(page, /^Claude Alpha/)).toHaveText("Draining (auto)");
  await expect(await nowOf(page, "Claude Alpha")).toContainText("Resets in 11 h");
  await page.keyboard.press("Escape");
  await alpha.getByRole("button", { name: "Actions for Claude Alpha" }).click();
  await page.getByRole("menuitem", { name: "Stop drain", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop drain" }).click();
  await expect.poll(() => writes.find((w) => w.path === "/admin/accounts/1/drain")?.method).toBe("DELETE");
});

test("a finished drain offers no Stop drain: only the running one of the engine can be stopped", async ({ page }) => {
  await fixtures(page, "claude", null, 100, 95, { ...activeDrain, state: "returning", phase: "returning", ended_at: "2026-12-15T18:00:00Z", ended_reason: "provider_limit" });
  await page.goto("/admin/accounts?open=claude");
  const alpha = rowOf(page, /^Claude Alpha/);
  await expect(alpha).toContainText("Drain done");
  await alpha.getByRole("button", { name: "Actions for Claude Alpha" }).click();
  await expect(page.getByRole("menuitem", { name: "Quota policy", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Stop drain", exact: true })).toHaveCount(0);
});

test("a waiting drain says why it waits", async ({ page }) => {
  await fixtures(page, "claude", null, 95, 95, { ...activeDrain, phase: "waiting", waiting_reason: "no_reading", weekly_percent: null });
  await page.goto("/admin/accounts?open=claude");
  const now = await nowOf(page, "Claude Alpha");
  await expect(now).toContainText("Waiting for a current weekly reading");
  await expect(now).not.toContainText("5-hour window");
});

test("a Claude drain past the ceiling says what happens at the provider's limit", async ({ page }) => {
  const writes = await fixtures(page, "claude", null, 100, 90);
  await page.goto("/admin/accounts?open=claude");
  await rowOf(page, /^Claude Beta/).getByRole("button", { name: "Actions for Claude Beta" }).click();
  await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const target = dialog.getByRole("spinbutton", TARGET);
  const hint = dialog.getByTestId("drain-past-handover");
  // The default stays within the ceiling.
  await expect(target).toHaveValue("90");
  await expect(hint).toHaveCount(0);
  await target.fill("100");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("Above 90%, the pool's hand-over limit, it can run into the provider's limit.");
  await expect(hint).toContainText("continues on another account by itself, once");
  await target.fill("90");
  await expect(hint).toHaveCount(0);
  await target.fill("100");
  await dialog.getByRole("button", { name: "Start drain" }).click();
  await expect.poll(() => writes.find((w) => w.path === "/admin/accounts/2/drain")).toMatchObject({ method: "POST", body: { target_percent: 100 } });
});

for (const live of [true, false]) {
  test(`a Codex drain says running sessions move only with live switching ${live ? "on" : "off"}`, async ({ page }) => {
    const writes = await fixtures(page, "codex", live);
    await page.goto("/admin/accounts?open=codex");
    await rowOf(page, /^Codex Beta/).getByRole("button", { name: "Actions for Codex Beta" }).click();
    await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("spinbutton", TARGET).fill("90");
    await expect(dialog.getByRole("switch")).toHaveCount(0);
    if (live) {
      await expect(dialog.getByTestId("drain-moves-running")).toContainText("Where a session can only restart (Codex, or Kimi between devices), it does so at an idle point.");
    } else {
      await expect(dialog.getByTestId("drain-moves-running")).toHaveCount(0);
      await expect(dialog).toContainText("Only new sessions come here: running Codex sessions keep their account while live switching is off.");
    }
    await dialog.getByRole("button", { name: "Start drain" }).click();
    await expect.poll(() => writes.find((w) => w.path === "/admin/accounts/2/drain")).toMatchObject({ method: "POST", body: { target_percent: 90 } });
  });
}

test("a Grok account with a weekly limit can be drained, one with a monthly limit says why not", async ({ page }) => {
  const writes = await fixtures(page, "grok", true);
  const grok = (id: number, label: string, period: string, max: number | null) => ({
    ...account(id, label, 0, null, "grok"), drain_max_percent: max, drain_ceiling_percent: null,
    usage: { supported: true, fetched_at: reset, checked_at: reset, stale: false, current_window: { used_percent: 40, period, starts_at: null, resets_at: "2099-01-01T00:00:00Z", shared: false } },
  });
  await page.route("**/admin/accounts", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType())
      ? route.fulfill({ json: { status: "ok", data: { accounts: [grok(1, "Grok Monthly", "monthly", null), grok(2, "Grok Weekly", "weekly", 95)] } } })
      : route.fallback(),
  );
  await page.goto("/admin/accounts?engine=grok&open=grok");
  await rowOf(page, /^Grok Monthly/).getByRole("button", { name: "Actions for Grok Monthly" }).click();
  const blocked = page.getByRole("menuitem", { name: "Drain…" });
  await expect(blocked).toBeDisabled();
  await expect(blocked).toHaveAttribute("title", "Drains need a weekly limit; this account has a monthly one");
  await page.keyboard.press("Escape");
  await rowOf(page, /^Grok Weekly/).getByRole("button", { name: "Actions for Grok Weekly" }).click();
  await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Now 40% weekly; the week resets");
  await expect(dialog).not.toContainText("5-hour");
  await dialog.getByRole("button", { name: "Start drain" }).click();
  await expect.poll(() => writes.find((w) => w.path === "/admin/accounts/2/drain")).toMatchObject({ method: "POST", body: { target_percent: 95 } });
});

test("stopped sessions offer a remote resume or the command to run by hand", async ({ page }) => {
  const writes = await fixtures(page);
  await page.goto("/admin/accounts");
  const section = page.locator("#quota-stops");
  await expect(section.getByRole("heading", { name: "Sessions stopped at a usage limit" })).toBeVisible();
  // The page's one sentence counts them: what is amber below adds up to it.
  await expect(page.getByTestId("verdict-lead")).toHaveText("2 stopped sessions need you");
  await expect(section.getByTestId("quota-stop").first()).toContainText("Manual agent stopped at the weekly limit of Claude Alpha");
  // The engine is named, since the list covers every engine whatever the tab; the folder tells sessions of one host apart.
  await expect(section.getByTestId("quota-stop").first()).toContainText(/Claude · build01\.example, in app · .+ ago/);

  await section.getByRole("button", { name: "Resume Manual agent" }).click();
  let dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("no resident daemon");
  await expect(dialog).toContainText("weekly limit: the provider refused a turn");
  await expect(dialog).toContainText("clx resume native-s1");
  await expect(dialog.getByRole("button", { name: "Resume session" })).toBeDisabled();
  await page.keyboard.press("Escape");

  await section.getByRole("button", { name: "Resume Live agent" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Resume session" }).click();
  await expect.poll(() => writes.find((w) => w.path === "/admin/quota-stops/s2/resume")?.body).toMatchObject({ expected_version: 3, client_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  // A resume that is already carrying on heals itself: it leaves the list and is one muted line.
  await expect(section.getByRole("button", { name: "Resume Live agent" })).toHaveCount(0);
  await expect(section.getByTestId("quota-stops-recovering")).toHaveText("1 more stopped session is resuming on its own.");
  await expect(section).not.toContainText("Continuing after the switch or reset");
});

test("only resumes already under way: no section, one muted line, nothing to act on", async ({ page }) => {
  await fixtures(page, "claude", null, 95, 95, activeDrain, true);
  await page.route("**/admin/quota-stops", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType())
      ? route.fulfill({ json: { status: "ok", data: { stops: [{ ...stop("s3", "Live agent", "continue", null), state: "recovering", resume_mode: "continue" }, { ...stop("s4", "Other agent", "continue", null), state: "recovering", resume_mode: "continue" }], open_count: 0, recovering_count: 2, server_time: "2026-11-28T10:00:00Z" } } })
      : route.fallback(),
  );
  await page.goto("/admin/accounts");
  await expect(rowOf(page, /^Claude Alpha/)).toBeVisible();
  await expect(page.locator("#quota-stops")).toHaveCount(0);
  await expect(page.getByTestId("quota-stops-recovering")).toHaveText("2 stopped sessions are resuming on their own.");
});

test("live switching help names the wrappers that can switch instead of saying none can", async ({ page }) => {
  await fixtures(page, "codex", true);
  await page.route("**/admin/accounts/policy/codex", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType())
      ? route.fulfill({ json: { status: "ok", data: { mode: "auto", strategy: "balanced", spread: "normal", spread_points: 20, soft_ceiling: 90, hard_ceiling: 96, min_dwell_minutes: 15 } } })
      : route.fallback(),
  );
  await page.goto("/admin/accounts?engine=codex");
  await page.getByTestId("policy-more").getByRole("button", { name: /^More options/ }).click();
  const live = page.getByTestId("policy-live");
  await expect(live.getByRole("switch", { name: "Live switching" })).toHaveAttribute("aria-checked", "true");
  await live.getByRole("button", { name: "About Live switching" }).focus();
  const help = page.getByRole("tooltip");
  await expect(help).toContainText("Needs cxx 0.9.222 or newer: Codex with its receiver attached, Grok, Kimi.");
  await expect(help).toContainText("When off, or with an older wrapper, the account changes at the next launch.");
  await expect(page.getByText("no Codex wrapper can switch yet")).toHaveCount(0);
});

test("no stopped session to act on shows no section at all", async ({ page }) => {
  await fixtures(page, "claude", null, 95, 95, activeDrain, true);
  await page.goto("/admin/accounts");
  await expect(rowOf(page, /^Claude Alpha/)).toBeVisible();
  await expect(page.locator("#quota-stops")).toHaveCount(0);
  await expect(page.getByText("Sessions stopped at a usage limit")).toHaveCount(0);
});

test("a drain onto a login that cannot be proven says so in the dialog and keeps it open", async ({ page }) => {
  await fixtures(page);
  await page.route("**/admin/accounts/2/drain", (route) =>
    route.fulfill({ status: 409, json: { status: "error", code: "account_drain_target_unproven", message: "The account's login is not proven to work right now; no drain was started", proof_gap: "access_expired", live_check: "unverifiable" } }),
  );
  await page.goto("/admin/accounts?open=claude");
  await rowOf(page, /^Claude Beta/).getByRole("button", { name: "Actions for Claude Beta" }).click();
  await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Start drain" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Claude Beta's sign-in could not be proven just now (its access token expired and checking it would spend the refresh token a host may still use; its access token has expired or expires within 15 minutes). Nothing moved.",
  );
  await expect(dialog.getByRole("button", { name: "Start drain" })).toBeEnabled();
});

test("a drain start the provider refuses at the weekly limit says so in the dialog and ends no other drain (2026-12-15)", async ({ page }) => {
  const writes = await fixtures(page);
  const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
  await page.route("**/admin/accounts/2/drain", (route) =>
    route.fulfill({ status: 409, json: { status: "error", code: "account_drain_provider_limit", message: `Claude Beta is at its weekly limit until ${until}; a drain can start after the reset`, until, window: "long" } }),
  );
  await page.goto("/admin/accounts?open=claude");
  await rowOf(page, /^Claude Beta/).getByRole("button", { name: "Actions for Claude Beta" }).click();
  await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Start drain" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    /^Claude Beta is at its weekly limit until \d{1,2}:\d{2}(\s?[AP]M)?; a drain can start after the reset\. Nothing changed; a running drain of another account goes on\.$/,
  );
  // The server's ISO time is not shown; the dialog stays open and Alpha keeps draining.
  await expect(dialog.getByRole("alert")).not.toContainText("T");
  await expect(dialog.getByRole("button", { name: "Start drain" })).toBeEnabled();
  expect(writes.filter((w) => w.path === "/admin/accounts/1/drain")).toEqual([]);
});

test("an account at its weekly limit reads At limit and 100 %, and Drain says why it is off (2026-12-16)", async ({ page }) => {
  await fixtures(page, "claude", true, 100, 95, activeDrain);
  const until = new Date(Date.now() + 4 * 3_600_000).toISOString();
  const twoDaysAgo = new Date(Date.now() - 47 * 3_600_000).toISOString();
  const buffies = {
    ...account(3, "Buffies", 95, null, "claude", 100, 95),
    usage: { supported: true, fetched_at: twoDaysAgo, checked_at: twoDaysAgo, stale: true, current_window: null, short_used_percent: 40, short_resets_at: twoDaysAgo, weekly_used_percent: 95, weekly_resets_at: until },
    quota_exhausted: { at: twoDaysAgo, until, window: "long", source: "provider_reset" },
    pool: { score: 100, used: 95, usable: true },
  };
  const ics = { ...account(4, "ICS", 30, null, "claude", 100, 95), pool: { score: 30, used: 30, usable: true }, quota_exhausted: { at: twoDaysAgo, until: new Date(Date.now() + 3_600_000).toISOString(), window: "short", source: "provider_reset" } };
  await page.route("**/admin/accounts", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType()) && route.request().method() === "GET"
      ? route.fulfill({ json: { status: "ok", data: { accounts: [account(1, "Claude Alpha", 88, activeDrain, "claude", 100, 95), { ...account(2, "Claude Beta", 30, null, "claude", 100, 95), pool: { score: 30, used: 30, usable: true } }, buffies, ics] } } })
      : route.fallback(),
  );
  await page.goto("/admin/accounts?open=claude");
  const row = rowOf(page, /^Buffies/);
  // The refusal heads the row, neutral while Beta has room; the refused window is full, not the stale 95 %.
  const now = nowPart(page, /^Buffies/);
  await expect(now).toHaveText(/^\s*At limit · back \d{1,2}:\d{2}/);
  await expect(now).toHaveAttribute("data-tone", "muted");
  const weekly = row.getByTestId("usage-cell").nth(1);
  await expect(weekly.getByTestId("usage-limit")).toHaveText(/^back in /);
  await expect(weekly.getByTestId("usage-figure")).toHaveText("100%");
  await expect(weekly.getByTestId("usage-stale")).toHaveCount(0);
  // The other window keeps its reading and its age.
  await expect(row.getByTestId("usage-cell").nth(0).getByTestId("usage-stale")).toHaveText("read 47 h ago");
  await row.getByRole("button", { name: "Actions for Buffies" }).click();
  const blocked = page.getByRole("menuitem", { name: "Drain…" });
  await expect(blocked).toBeDisabled();
  await expect(blocked).toHaveAttribute("title", /^Buffies is at its weekly limit until \d{1,2}:\d{2}(\s?[AP]M)?; a drain can start after the reset$/);
  await page.keyboard.press("Escape");
  // A 5-hour refusal does not block a start: the dialog says the drain waits.
  await rowOf(page, /^ICS/).getByRole("button", { name: "Actions for ICS" }).click();
  await page.getByRole("menuitem", { name: "Drain…", exact: true }).click();
  await expect(page.getByRole("dialog").getByTestId("drain-waits")).toContainText("refused a turn at its 5-hour limit: the drain takes work once the account is back at");
});

test("an account whose sessions run on a host that sends no usage says so under its state (2026-12-15)", async ({ page }) => {
  await fixtures(page, "claude", true);
  const since = new Date(Date.now() - 30 * 3_600_000).toISOString();
  const read = new Date(Date.now() - 47 * 3_600_000).toISOString();
  const silent = {
    ...account(3, "Buffies", 70),
    usage: { supported: true, fetched_at: read, checked_at: read, stale: true, current_window: null, short_used_percent: 40, short_resets_at: read, weekly_used_percent: 70, weekly_resets_at: reset },
    sessions: [{ id: "s1", host_id: 282, since, host_reported_at: null, expires_at: "2099-01-01T00:00:00Z" }],
    pool: { score: 70, used: 70, usable: true },
  };
  await page.route("**/admin/accounts", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType()) && route.request().method() === "GET"
      ? route.fulfill({ json: { status: "ok", data: { accounts: [{ ...account(2, "Claude Beta", 30), pool: { score: 30, used: 30, usable: true } }, silent] } } })
      : route.fallback(),
  );
  await page.route("**/admin/hosts", (route) =>
    ["fetch", "xhr"].includes(route.request().resourceType()) ? route.fulfill({ json: { status: "ok", data: { hosts: [{ id: 282, fqdn: "tower-werkstatt.docker01.uggs.io" }] } } }) : route.fallback(),
  );
  await page.goto("/admin/accounts?open=claude");
  const row = rowOf(page, /^Buffies/);
  await expect(nowPart(page, /^Buffies/)).toHaveText("In use · 1 session");
  const note = row.getByTestId("account-usage-silence");
  await expect(note).toHaveText("tower-werkstatt reports no usage; readings may be behind");
  // Beta has room: muted words, not a warning.
  await expect(note).toHaveAttribute("data-tone", "neutral");
});
