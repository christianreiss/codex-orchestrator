import { expect, test, type Page } from "@playwright/test";

// Claude banked resets on Accounts across a five-account pool (mocked admin routes): the row badge,
// the pool line, "not checked" versus none, per-grant states with the server's advice, and 320 px.
const HOUR = 3_600_000;
const now = Date.now();
const iso = (hours: number) => new Date(now + hours * HOUR).toISOString();
const checked = iso(-0.1);
function grant(key: string, patch: Record<string, unknown> = {}) {
  return {
    grant_key: key.repeat(64).slice(0, 64), label: "One full limit reset (December 2026)", kind: "weekly", state: "usable", resets_total: 1, resets_left: 1,
    starts_at: iso(-48), ends_at: iso(200), clears: ["seven_day"], percent_used: {}, paused: false, usable_now: true, use_requires_limit: false,
    unavailable_reason: null, first_seen_at: iso(-24), last_seen_at: checked, advice: null, ...patch,
  };
}
function banked(grants: unknown[], patch: Record<string, unknown> = {}) {
  return {
    checked_at: checked, eligible_at: checked, source: "host", eligible: true, ineligible_reason: null, cooldown_until: null,
    available: 0, usable: 0, used: 0, next_expiry_at: null, likely_new_grant: null, grants, ...patch,
  };
}
function account(id: number, label: string, resets: unknown, early: unknown = null) {
  return {
    id, engine: "claude", label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: checked, login_checked_at: checked,
    login_health: "ok", proven: true, proof_gap: null, generation: 1, refresh_state: "idle",
    usage: { supported: true, fetched_at: checked, checked_at: checked, stale: false, current_window: null, short_used_percent: 20, short_resets_at: iso(3), weekly_used_percent: 30, weekly_resets_at: iso(72) },
    sessions: [], banked_resets: resets, early_reset: early,
  };
}
const accounts = [
  account(1, "Alpha", banked([
    grant("a", { kind: "fable", label: "Fable launch reset", ends_at: iso(2400), advice: { state: "hold", from: null, until: null, gain_hours: null, text: "Keep it: Fable has used 12 % of the weekly limit." } }),
    grant("b", { state: "used_up", resets_left: 0, usable_now: false, unavailable_reason: "unavailable", ends_at: iso(180) }),
  ], { available: 1, usable: 1, used: 1, next_expiry_at: iso(2400) })),
  account(2, "Beta", banked([
    grant("c", { ends_at: iso(30), advice: { state: "window", from: iso(5), until: iso(9), gain_hours: 12, text: "Use it on Beta between in 5 h and in 9 h: it saves about 12 h without capacity." } }),
  ], { available: 1, usable: 1, next_expiry_at: iso(30) })),
  account(3, "Gamma", null),
  account(4, "Delta", banked([], { checked_at: null, eligible_at: null, source: null, eligible: null, likely_new_grant: { label: "One full limit reset (December 2026)", starts_at: iso(-5), seen_on_account_id: 2 } })),
  // A banked reset spent elsewhere: the weekly figure fell before its schedule.
  account(5, "Epsilon", banked([]), { engine: "claude", account_id: 5, detected_at: iso(-1), observed_at: iso(-1),
    resets: [{ window: "long", before: 88, after: 3, scheduled_reset_at: iso(71), new_reset_at: null }] }),
];

async function fixtures(page: Page) {
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) { await route.continue(); return; }
    const path = new URL(request.url()).pathname;
    let body: unknown = {};
    if (path === "/admin/auth/status") body = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: ["auth.manage", "auth.metadata.read"] };
    else if (path === "/admin/setup/status") body = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: checked } };
    else if (path === "/admin/ws/info") body = { enabled: false };
    else if (path === "/admin/accounts") body = { accounts };
    else if (path === "/admin/accounts/policy/claude") body = { mode: "auto", strategy: "balanced", spread: "normal", spread_points: 20, soft_ceiling: 90, hard_ceiling: 96, min_dwell_minutes: 15, pause: "off", pause_after_seconds: 120, pause_hold_seconds: 90 };
    else if (path === "/admin/accounts/scopes") body = [];
    else if (path === "/admin/quota-stops") body = { stops: [], open_count: 0, recovering_count: 0, server_time: checked };
    await route.fulfill({ status: 200, json: { status: "ok", data: body } });
  });
}

const rowOf = (page: Page, name: string) => page.getByRole("row", { name: new RegExp(`^${name}`) }).and(page.locator(":not([data-testid=account-group])"));

for (const width of [1280, 320]) {
  test(`banked resets across five accounts at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixtures(page);
    await page.goto("/admin/accounts?engine=claude");
    // Banked resets live in their own column only; the summary does not repeat them.
    await expect(page.getByTestId("pool-banked")).toHaveCount(0);
    // The Banked column is plain text: an expiry within 30 days as a caption, amber within 10 days; no badge.
    await expect(rowOf(page, "Alpha").getByTestId("account-banked")).toHaveText(/^(Banked:\s*)?1 reset\s*$/);
    await expect(rowOf(page, "Beta").getByTestId("account-banked")).toContainText("first expires in 1 d 6 h");
    await expect(rowOf(page, "Beta").getByTestId("account-banked").locator(".text-warning").first()).toBeVisible();
    await expect(rowOf(page, "Delta").getByTestId("account-banked")).toContainText("Not checked");
    await expect(rowOf(page, "Gamma").getByTestId("account-banked")).toHaveCount(0);
    await expect(rowOf(page, "Epsilon").getByTestId("account-banked")).toHaveCount(0);
    await expect(page.locator("tbody .min-h-5.rounded-md.border")).toHaveCount(0);
    // An off-schedule reset of the last day: a caption on the window it reset, the words in the detail row.
    await expect(rowOf(page, "Epsilon").getByTestId("usage-cell").nth(1)).toContainText("reset early");
    await expect(rowOf(page, "Alpha").getByText("reset early")).toHaveCount(0);
    await page.getByRole("button", { name: "Details for Epsilon" }).click();
    await expect(page.getByTestId("account-early-reset")).toBeVisible();
    await page.getByRole("button", { name: "Details for Epsilon" }).click();
    // Details: states in words, spent grants listed, advice with its corridor.
    await page.getByRole("button", { name: "Details for Alpha" }).click();
    const alpha = page.getByTestId("account-banked-detail");
    // Only grants that can still do something are listed; a spent one is a count, not a line.
    await expect(alpha.getByTestId("banked-grant")).toHaveCount(1);
    await expect(alpha.locator("[data-state=used_up]")).toHaveCount(0);
    await expect(alpha).toContainText("1 Fable reset (gives back what Fable used of the weekly limit): usable now");
    await expect(alpha).toContainText("1 used · checked");
    await expect(alpha).toContainText("/limit-reset");
    // Layout: every label sits on its value's line (from 640 px) and on one of at most two label columns.
    const geometry = await page.getByTestId("account-detail").locator("dl > div").evaluateAll((pairs) =>
      pairs.map((p) => {
        const dt = p.querySelector("dt")!.getBoundingClientRect();
        const dd = p.querySelector("dd")!.getBoundingClientRect();
        return { dtLeft: Math.round(dt.left), dtTop: Math.round(dt.top), ddTop: Math.round(dd.top), ddLeft: Math.round(dd.left) };
      }),
    );
    expect(geometry.length).toBeGreaterThanOrEqual(5);
    if (width >= 640) for (const g of geometry) expect(Math.abs(g.dtTop - g.ddTop)).toBeLessThanOrEqual(2);
    expect(new Set(geometry.map((g) => g.dtLeft)).size).toBeLessThanOrEqual(2);
    if (process.env.SHOT_DIR) await page.getByTestId("account-detail").screenshot({ path: `${process.env.SHOT_DIR}/detail-${width}.png` });
    await page.getByRole("button", { name: "Details for Alpha" }).click();
    await page.getByRole("button", { name: "Details for Beta" }).click();
    await expect(page.getByTestId("banked-advice")).toContainText("Use it on Beta between in 5 h and in 9 h");
    await page.getByRole("button", { name: "Details for Beta" }).click();
    await page.getByRole("button", { name: "Details for Gamma" }).click();
    await expect(page.getByTestId("account-banked-detail")).toContainText("Not checked yet");
    if (width === 320) expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  });
}
