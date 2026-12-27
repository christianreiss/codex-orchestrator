import { expect, test, type Page } from "@playwright/test";

// Claude banked resets on Accounts across a six-account pool (mocked admin routes): what a row says of
// them, and in the account's sheet "not checked" versus none, grants grouped into items with the
// server's advice as a verdict, and 320 px.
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
    grant("a", { kind: "fable", label: "Fable launch reset", ends_at: iso(2400), percent_used: { seven_day_overage_included: 12 }, advice: { state: "hold", from: null, until: null, gain_hours: null, text: "Keep it: Fable has used 12 % of the weekly limit." } }),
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
  // Three campaign grants that read the same (their ends differ by seconds), and a 5-hour reset without advice.
  account(6, "Zeta", banked([
    grant("s", { kind: "session", label: "Service interruption", ends_at: iso(500), clears: ["five_hour"] }),
    ...["x", "y", "z"].map((key, index) => grant(key, {
      kind: "fable", label: `New model launch ${key}`, ends_at: new Date(now + 2268 * HOUR + index * 20_000).toISOString(), percent_used: { seven_day_overage_included: 3 },
      advice: { state: "hold", from: null, until: null, gain_hours: null, text: "Keep it: Fable has used 3 % of the weekly limit." },
    })),
  ], { available: 4, usable: 4, next_expiry_at: iso(500) })),
  // D-11: lapses in 20 h, but the server says keep it: an unneeded reset lapses harmlessly, so no warning.
  account(7, "Eta", banked([
    grant("e", { ends_at: iso(20), advice: { state: "hold", from: null, until: null, gain_hours: null, text: "Keep it: the pool lasts until its reset." } }),
  ], { available: 1, usable: 1, next_expiry_at: iso(20) })),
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

const rowOf = (page: Page, name: string) => page.getByRole("row", { name: new RegExp(`^${name}`) });
const bankedPart = (page: Page, name: string) => rowOf(page, name).getByTestId("account-status").locator("[data-part=banked]");
/** Opens an account's sheet from its row (closing the one before it) and returns it. */
async function details(page: Page, label: string) {
  const sheet = page.getByTestId("account-detail");
  if (await sheet.count()) {
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  }
  await page.getByTestId("account-row").getByRole("button", { name: label, exact: true }).click();
  await expect(sheet.getByRole("heading", { name: label, exact: true })).toBeVisible();
  return sheet;
}

for (const width of [1280, 320]) {
  test(`banked resets across the pool at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixtures(page);
    // Every time in the fixtures counts from `now`, so the page reads the same clock.
    await page.clock.setFixedTime(now);
    await page.goto("/admin/accounts?engine=claude");
    // A row names its banked resets in plain words; amber only for the server's advice to spend one (D-11), with its hours.
    await expect(bankedPart(page, "Alpha")).toHaveText("1 banked reset");
    await expect(bankedPart(page, "Zeta")).toHaveText("4 banked resets");
    await expect(bankedPart(page, "Beta")).toHaveText(/^\s*Use a banked reset \S.* – \S/);
    await expect(bankedPart(page, "Eta")).toHaveText("1 banked reset");
    await expect(page.locator("[data-part=banked][data-tone=warning]")).toHaveCount(1);
    await expect(bankedPart(page, "Beta")).toHaveAttribute("data-tone", "warning");
    // None and not checked are no news; the sheet tells them apart.
    for (const name of ["Gamma", "Delta", "Epsilon"]) await expect(bankedPart(page, name)).toHaveCount(0);
    // An off-schedule reset of the last day: a caption on the window it reset, the words in the sheet.
    await expect(rowOf(page, "Epsilon").getByTestId("usage-cell").nth(1)).toContainText("reset early");
    await expect(rowOf(page, "Alpha").getByText("reset early")).toHaveCount(0);
    if (width === 320) expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    // The sheet: one item per group of grants, the verdict as a word, the reasons on demand.
    const alphaSheet = await details(page, "Alpha");
    const alpha = page.getByTestId("account-banked-detail");
    // Only grants that can still do something are listed; a spent one is a count, not a line.
    await expect(alpha.getByTestId("banked-group")).toHaveCount(1);
    await expect(alpha.locator("[data-state=used_up]")).toHaveCount(0);
    await expect(alpha.getByTestId("banked-group")).toContainText("1 × Fable reset");
    await expect(alpha.getByTestId("banked-group")).toContainText(/Expires\s*in (100 d|99 d 23 h)/);
    await expect(alpha.getByTestId("banked-advice")).toHaveText(/^Keep\s*Fable used 12% of the weekly limit\s*$/);
    await expect(alpha.getByTestId("banked-track")).toHaveCount(0);
    await expect(alpha.getByTestId("banked-meta")).toHaveText(/^Checked \d+ min ago · 1 used · Spend one on claude\.ai \(Settings → Usage\) or with \/limit-reset in Claude Code\s*$/);
    // What the kind does, the grant's title and end, and the server's own sentence: in the item's tooltip.
    await alpha.getByRole("button", { name: "1 × Fable reset on Alpha: details" }).focus();
    const tip = page.getByTestId("banked-tip");
    await expect(tip).toContainText("Fable reset: gives back what Fable used of the weekly limit.");
    await expect(tip).toContainText("“Fable launch reset”");
    await expect(tip).toContainText("Keep it: Fable has used 12 % of the weekly limit.");
    await page.keyboard.press("Escape");
    // Layout: every label sits on its value's line (from 640 px); one label column and one value edge, so nothing shifts.
    const geometry = await alphaSheet.locator("dl > div").evaluateAll((pairs) =>
      pairs.map((p) => {
        const dt = p.querySelector("dt")!.getBoundingClientRect();
        const dd = p.querySelector("dd")!.getBoundingClientRect();
        return { dtLeft: Math.round(dt.left), dtTop: Math.round(dt.top), ddTop: Math.round(dd.top), ddLeft: Math.round(dd.left) };
      }),
    );
    expect(geometry.length).toBeGreaterThanOrEqual(4);
    if (width >= 640) for (const g of geometry) expect(Math.abs(g.dtTop - g.ddTop)).toBeLessThanOrEqual(2);
    expect(new Set(geometry.map((g) => g.dtLeft)).size).toBe(1);
    expect(new Set(geometry.map((g) => g.ddLeft)).size).toBe(1);
    // Nothing in the sheet runs off to the right: it lies in the window and does not scroll sideways.
    const inView = () => alphaSheet.evaluate((sheet) => {
      const box = sheet.getBoundingClientRect();
      const right = Math.max(...[...sheet.querySelectorAll("dl, ul, p")].map((el) => el.getBoundingClientRect().right));
      return { sheet: box.left >= -1 && box.right <= window.innerWidth + 1, content: right <= box.right + 1, scrolls: sheet.scrollWidth > sheet.clientWidth + 1 };
    });
    expect(await inView()).toEqual({ sheet: true, content: true, scrolls: false });
    if (width === 1280) {
      await page.setViewportSize({ width: 800, height: 900 });
      expect(await inView()).toEqual({ sheet: true, content: true, scrolls: false });
      await page.setViewportSize({ width, height: 900 });
    }
    if (process.env.SHOT_DIR) await page.getByTestId("account-detail").screenshot({ path: `${process.env.SHOT_DIR}/detail-${width}.png` });
    // A corridor: the hours as a zoned span with both exact ends, when it opens, the gain, and the line it is drawn on.
    await details(page, "Beta");
    const advice = page.getByTestId("banked-advice");
    await expect(page.getByTestId("banked-group")).toHaveAttribute("data-advice", "window");
    await expect(advice).toContainText(/^Use\s/);
    await expect(advice.getByTestId("banked-span")).toHaveAttribute("data-from", iso(5));
    await expect(advice.getByTestId("banked-span")).toHaveAttribute("data-until", iso(9));
    await expect(advice.getByTestId("banked-span")).toHaveAttribute("title", / to /);
    await expect(advice).toContainText(/opens in (5 h|4 h 5\d min)/);
    await expect(advice).toContainText("saves about 12 h without capacity");
    const bar = await page.getByTestId("banked-track").locator("[style*=left]").evaluate((el) => ({ left: parseFloat((el as HTMLElement).style.left), width: parseFloat((el as HTMLElement).style.width) }));
    // 5 h to 9 h of the 30 h until it expires.
    expect(bar.left).toBeGreaterThan(15);
    expect(bar.left).toBeLessThan(18);
    expect(bar.width).toBeGreaterThan(12);
    expect(bar.width).toBeLessThan(14.5);
    // The verdict that acts is the warning; the expiry beside it is plain (D-11).
    await expect(page.getByTestId("banked-group").locator(".text-warning")).toHaveText("Use");
    await expect(page.getByTestId("banked-group")).toContainText(/Expires\s*in 1 d 6 h/);
    // Three grants that read the same are one item; a grant without advice says its state.
    await details(page, "Zeta");
    const groups = page.getByTestId("banked-group");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(0)).toContainText("1 × 5-hour reset");
    await expect(groups.nth(0).getByTestId("banked-advice")).toHaveText("Usable now");
    await expect(groups.nth(1)).toContainText("3 × Fable reset");
    await expect(groups.nth(1).getByTestId("banked-advice")).toHaveText(/^Keep\s*Fable used 3% of the weekly limit\s*$/);
    await groups.nth(1).getByRole("button", { name: "3 × Fable reset on Zeta: details" }).focus();
    await expect(page.getByTestId("banked-tip").getByRole("listitem")).toHaveCount(3);
    await expect(page.getByTestId("banked-tip")).toContainText("“New model launch y”");
    await page.keyboard.press("Escape");
    // D-11: an unneeded reset that lapses soon is a plain expiry, never a warning.
    await details(page, "Eta");
    await expect(page.getByTestId("banked-group")).toContainText(/Expires\s*in 20 h/);
    await expect(page.getByTestId("banked-group").locator(".text-warning")).toHaveCount(0);
    // Unknown is never none.
    await details(page, "Gamma");
    await expect(page.getByTestId("banked-empty")).toHaveText("Not checked yet");
    await details(page, "Delta");
    await expect(page.getByTestId("banked-empty")).toHaveText("Not checked yet");
    await expect(page.getByTestId("banked-likely")).toContainText("Likely also holds “One full limit reset (December 2026)”");
    await details(page, "Epsilon");
    await expect(page.getByTestId("banked-empty")).toHaveText("None to use");
    await expect(page.getByTestId("account-early-reset")).toHaveText(/^Reset early\s*Weekly\s*88% → 3%, 3 days before schedule\s*Seen\s*(1 h|\d+ min) ago\s*$/);
    if (width === 320) {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect(await page.locator("table").first().evaluate((table) => table.parentElement!.scrollWidth <= table.parentElement!.clientWidth + 1)).toBe(true);
    }
  });
}
