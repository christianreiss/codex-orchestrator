import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { installOwnerUpdates } from "./owner-stream";

// Chart and pace payloads computed by the server's builder (`quota-pace-chart-fixtures.test.ts`):
// the operator's Claude pool of 2026-11-30 09:00 UTC and variations of it.
type Example = { pace: Record<string, unknown> & { engine: string }; chart: Record<string, unknown> };
const examples = JSON.parse(readFileSync("e2e/quota-pace-chart-examples.json", "utf8")) as Record<"normal" | "no_reading" | "empty" | "room" | "no_history" | "no_history_kimi", Example>;

test.use({ timezoneId: "Europe/Berlin", locale: "en-GB" });

const at = "2026-11-30T09:00:00Z";
function account(id: number, engine: string, label: string, percent: number | null) {
  return { id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: at, generation: 1, refresh_state: "idle",
    usage: { supported: true, fetched_at: at, checked_at: at, stale: false, current_window: null, short_used_percent: percent, short_resets_at: at, weekly_used_percent: percent, weekly_resets_at: at }, sessions: [] };
}

async function serve(page: Page, kind: keyof typeof examples, options: { chartStatus?: number | (() => number | undefined); chartHeld?: Promise<void>; example?: Example } = {}) {
  const example = options.example ?? examples[kind];
  const engine = example.pace.engine;
  const accounts = [account(1, engine, "Private", 0), account(2, engine, "Cod", 95), account(3, engine, "Bay", 53)];
  if (kind === "no_reading") accounts.push(account(4, engine, "Spare", null));
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
    const path = new URL(request.url()).pathname;
    let body: unknown = {};
    if (path === "/admin/auth/status") body = { authenticated: true, enforced: true, user: { id: 1, name: "Operator", username: "operator", access_level: "owner" }, roles: ["owner"], capabilities: ["auth.manage", "auth.metadata.read"] };
    else if (path === "/admin/setup/status") body = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: at } };
    else if (path === "/admin/ws/info") body = { enabled: false };
    else if (path === "/admin/accounts") body = { accounts };
    else if (path === "/admin/accounts/pace") body = { computed_at: at, engines: { [engine]: example.pace } };
    else if (path === "/admin/accounts/pace/chart") {
      const status = typeof options.chartStatus === "function" ? options.chartStatus() : options.chartStatus;
      if (status) return route.fulfill({ status, json: { status: "error", message: "Chart unavailable" } });
      if (options.chartHeld) await options.chartHeld;
      body = { computed_at: at, engines: { [engine]: example.chart } };
    }
    return route.fulfill({ json: { status: "ok", data: body } });
  });
  return engine;
}

/** Screenshots for the design rounds go to PACE_CHART_SHOTS when set, else the test output. */
function shot(testInfo: import("@playwright/test").TestInfo, name: string): string {
  const dir = process.env.PACE_CHART_SHOTS;
  if (!dir) return testInfo.outputPath(name);
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

const label = (engine: string) => engine.charAt(0).toUpperCase() + engine.slice(1);

/** The axis caption, when drawn, ends left of "Now" (measured in the browser). */
async function expectCaptionClearOfNow(plot: Locator) {
  const overlap = await plot.evaluate((svg) => {
    const caption = svg.querySelector("[data-testid=pace-chart-caption]") as SVGGraphicsElement | null;
    const now = [...svg.querySelectorAll("text")].find((t) => t.textContent === "Now") as SVGGraphicsElement | undefined;
    if (!caption || !now) return false;
    const [a, b] = [caption.getBBox(), now.getBBox()];
    return a.x + a.width > b.x && a.y < b.y + b.height && b.y < a.y + a.height;
  });
  expect(overlap).toBe(false);
}

/** No reset or "Empty" stem runs through a label above the plot (measured in the browser). */
async function expectNoStemThroughLabel(plot: Locator) {
  const hits = await plot.evaluate((svg) => {
    const labels = [...svg.querySelectorAll("text[data-mark-label]")].map((t) => ({ text: t.textContent, box: (t as SVGGraphicsElement).getBBox() }));
    const stems = [...svg.querySelectorAll("line[data-stem]")].map((l) => {
      const [y1, y2] = [Number(l.getAttribute("y1")), Number(l.getAttribute("y2"))];
      return { x: Number(l.getAttribute("x1")), top: Math.min(y1, y2), bottom: Math.max(y1, y2) };
    });
    return labels.flatMap(({ text, box }) =>
      stems.filter((s) => s.x > box.x + 1 && s.x < box.x + box.width - 1 && s.top < box.y + box.height - 1 && s.bottom > box.y + 1).map((s) => `${text} @ ${s.x}`),
    );
  });
  expect(hits).toEqual([]);
}

test("pace chart: the operator's pool reads at a glance, by mouse, keyboard and table", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const engine = await serve(page, "normal");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [1024, "light"], [1024, "dark"], [768, "light"], [768, "dark"], [390, "light"], [390, "dark"], [320, "light"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
    const panel = page.locator(`#pace-${engine}`);
    const chart = panel.getByTestId("pace-chart");
    await expect(chart.getByTestId("pace-chart-plot")).toBeVisible();
    // One sentence instead of "Too hot · dry in 6 d": until when, how close to the next reset, which rate lasts.
    await expect(panel.getByTestId("pace-summary")).toHaveText("Lasts until 6 Dec 2026, 06:48 CET, 9 h before Private resets. At up to 2.3 points/h it lasts through; the pool now uses 2.5 points/h.");
    await expect(panel.getByTestId("pace-summary").locator("time")).toHaveAttribute("datetime", "2026-12-06T05:48:00.000Z");
    // Every account has a 5-hour reading here, so "Room now" counts them.
    await expect(panel.getByTestId("pace-facts").locator("dd").nth(2)).toHaveText("3 of 3 accounts");
    // Every line is named with its value now; the average leads.
    await expect(chart.getByTestId("pace-chart-legend").getByRole("listitem")).toHaveText([/^\s*Average\s*49 % now$/, /^\s*Private\s*0 % now$/, /^\s*Cod\s*95 % now$/, /^\s*Bay\s*53 % now$/]);
    // Reset marks name the account and the level reached (desktop: with what expires).
    if (width >= 640) {
      await expect(chart.getByTestId("pace-chart-plot").locator("text", { hasText: "Cod ≥70 % · 30 expired" })).toHaveCount(1);
      await expect(chart.getByTestId("pace-chart-plot").locator("text", { hasText: "Cod 100 %" })).toHaveCount(1);
      await expect(chart.getByTestId("pace-chart-plot").locator("text", { hasText: "Empty" })).toHaveCount(1);
      // The reset the sentence names ("9 h before Private resets") carries its label.
      // (The node test pins which reset; Private's earlier coming reset may carry a label too.)
      await expect(chart.getByTestId("pace-chart-plot").locator("text[data-mark-label]", { hasText: /^Private( 100 %)?$/ }).first()).toBeVisible();
    }
    await expect(chart.getByTestId("pace-chart-plot").locator("text", { hasText: /^Now$/ })).toHaveCount(1);
    await expectNoStemThroughLabel(chart.getByTestId("pace-chart-plot"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: shot(testInfo, `normal-${width}-${scheme}.png`) });
  }
  // Hover: one readout with every line; ahead of now it is the forecast.
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  const chart = page.locator(`#pace-${engine}`).getByTestId("pace-chart");
  await chart.scrollIntoViewIfNeeded();
  const box = (await chart.getByTestId("pace-chart-plot").locator("rect[role=presentation]").boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2);
  const tip = chart.getByTestId("pace-chart-tip");
  await expect(tip).toContainText("Forecast");
  // The pointer reads the instant under it: at the Now line it is now, at the right edge the chart's end.
  const slider = chart.getByRole("slider", { name: `${label(engine)} quota chart: time` });
  const nowLine = (await chart.getByTestId("pace-chart-now").boundingBox())!;
  await page.mouse.move(nowLine.x + nowLine.width / 2, box.y + box.height / 2);
  await expect.poll(async () => Math.abs(Number(await slider.getAttribute("aria-valuenow")) - Date.parse(at))).toBeLessThanOrEqual(3_600_000);
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2);
  await expect.poll(async () => Math.abs(Number(await slider.getAttribute("aria-valuenow")) - Date.parse(examples.normal.chart.until as string))).toBeLessThanOrEqual(3_600_000);
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2);
  await expect(tip.getByRole("listitem")).toHaveCount(4);
  await page.screenshot({ path: shot(testInfo, "normal-1440-light-hover.png") });
  await page.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
  // Keyboard: the chart is one time slider; arrows read the values out, and a hint says so.
  await slider.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(chart.getByTestId("pace-chart-keyhint")).toBeVisible();
  await page.locator(`#pace-${engine}`).screenshot({ path: shot(testInfo, "normal-1440-light-keyboard.png") });
  await expect(slider).toHaveAttribute("aria-valuetext", /^Now, /);
  await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", /^30 Nov 2026, 07:00 CET: Average \d+ %, Private 0 %, Cod \d+ %, Bay \d+ %$/);
  await page.keyboard.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", /forecast/);
  await page.keyboard.press("Escape");
  await expect(slider).toHaveAttribute("aria-valuetext", /^Now, /);
  // The table carries every reset without hovering. Leaving the focused chart with a click
  // hides the hint without moving the button under the pointer.
  await chart.getByRole("button", { name: "Resets as a table" }).click();
  await expect(chart.getByRole("button", { name: "Resets as a table" })).toHaveAttribute("aria-expanded", "true");
  await expect(chart.getByTestId("pace-chart-keyhint")).toBeHidden();
  const table = chart.getByTestId("pace-chart-table");
  await expect(table.getByRole("row").filter({ hasText: "Cod" }).first()).toContainText("≥70 %");
  await expect(table.getByRole("row").filter({ hasText: "Private" }).first()).toContainText("≥40 %");
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  expect((await new AxeBuilder({ page }).include(`#pace-${engine}`).analyze()).violations).toEqual([]);
  // The band moved into "Pace details".
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-band")).toBeHidden();
  await page.locator(`#pace-${engine}`).getByRole("button", { name: "Pace details" }).click();
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-band")).toBeVisible();
  // Both ends of an empty stretch are dates: two relative times would read the same.
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-dry").getByRole("listitem").first()).toHaveText(/^Empty from \d{1,2} Dec 2026, \d\d:\d\d CET until \d{1,2} Dec 2026, \d\d:\d\d CET$/);
  // Tall viewport and scrolled: the whole opened panel, clear of the sticky top bar.
  await page.setViewportSize({ width: 1440, height: 2600 });
  await page.locator(`#pace-${engine}`).scrollIntoViewIfNeeded();
  await page.locator(`#pace-${engine}`).screenshot({ path: shot(testInfo, "normal-1440-light-open.png") });
  for (const [width, scheme] of [[390, "light"], [390, "dark"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 3400 });
    await expect(page.locator(`#pace-${engine}`).getByTestId("pace-details")).toBeVisible();
    await page.locator(`#pace-${engine}`).scrollIntoViewIfNeeded();
    // Opened table and details never widen the page: the table scrolls in its own region.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator(`#pace-${engine}`).screenshot({ path: shot(testInfo, `normal-${width}-${scheme}-open.png`) });
  }
  // Compact: the readout docks under the plot.
  const compactBox = (await chart.getByTestId("pace-chart-plot").locator("rect[role=presentation]").boundingBox())!;
  await page.mouse.click(compactBox.x + compactBox.width * 0.4, compactBox.y + compactBox.height / 2);
  const plotBox = (await chart.getByTestId("pace-chart-plot").boundingBox())!;
  expect((await chart.getByTestId("pace-chart-tip").boundingBox())!.y).toBeGreaterThanOrEqual(plotBox.y + plotBox.height - 1);
  const tipBox = (await chart.getByTestId("pace-chart-tip").boundingBox())!;
  expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(390);
  await expect(chart.getByTestId("pace-chart-tip").getByRole("listitem").first()).toContainText(/\d+ %/);
  await page.locator(`#pace-${engine}`).screenshot({ path: shot(testInfo, "normal-390-dark-readout.png") });
  expect(errors).toEqual([]);
});

for (const [kind, expectation] of [
  ["no_reading", { legend: /Spare\s*not counted: no reading/, summary: /Not counted: Spare \(no reading\)\.$/ }],
  ["empty", { legend: /Cod\s*95 %/, summary: /^Lasts until .+, 36 h before Bay resets\./ }],
  ["room", { legend: /Bay\s*53 %/, summary: /^Lasts through\. At 0\.29 points\/h 108 points expire unused, the first 23 on Bay at its reset .+\. At least 1\.0 points\/h would use them\.$/ }],
  ["no_history", { legend: /Cod\s*95 %/, summary: /^Lasts through to Private's reset .+ with nothing expiring unused\./ }],
  ["no_history_kimi", { legend: /Cod\s*95 %/, summary: /^Lasts through to Private's reset .+ with nothing expiring unused\./ }],
] as const) {
  test(`pace chart: ${kind.replaceAll("_", " ")} state`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const engine = await serve(page, kind);
    for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [1024, "light"], [390, "light"], [390, "dark"]] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
      const panel = page.locator(`#pace-${engine}`);
      await expect(panel.getByTestId("pace-chart-plot")).toBeVisible();
      await expect(panel.getByTestId("pace-chart-legend")).toContainText(expectation.legend);
      await expect(panel.getByTestId("pace-summary")).toHaveText(expectation.summary);
      // No account here has a 5-hour reading: "Room now" is a dash, not the server's count.
      await expect(panel.getByTestId("pace-facts").locator("dd").nth(2)).toHaveText("—");
      // Grok and Kimi keep only the newest reading; the key says so.
      if (kind === "no_history") await expect(panel.getByTestId("pace-chart-key")).toContainText("Grok keeps only the newest reading");
      if (kind === "no_history_kimi") await expect(panel.getByTestId("pace-chart-key")).toContainText(/Kimi( Code)? keeps only the newest reading/);
      if (kind === "empty") await expect(panel.getByTestId("pace-chart-plot").locator("text", { hasText: "Empty" }).first()).toBeVisible();
      await expectNoStemThroughLabel(panel.getByTestId("pace-chart-plot"));
      // Without history "Now" sits far left: the axis caption shortens or steps aside.
      await expectCaptionClearOfNow(panel.getByTestId("pace-chart-plot"));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await panel.scrollIntoViewIfNeeded();
      await panel.screenshot({ path: shot(testInfo, `${kind}-${width}-${scheme}.png`) });
    }
  });
}

test("pace chart: without a usage rate there is no forecast, and the key says so", async ({ page }, testInfo) => {
  // What the server sends when the pool has no rate: no forecast lines, no future resets, no empty span.
  const base = examples.normal;
  const chart = structuredClone(base.chart) as Record<string, any>;
  chart.demand_per_hour = null;
  chart.dry = [];
  chart.average.forecast = [];
  chart.summary = [{ text: "No usage rate yet: the pace is unknown." }];
  for (const a of chart.accounts) {
    a.forecast = [];
    a.resets = a.resets.filter((r: { when: string }) => r.when !== "future");
  }
  const pace = { ...structuredClone(base.pace), verdict: "unknown", band: null, dry: [], demand: { ...(base.pace.demand as object), per_hour: null } };
  const engine = await serve(page, "normal", { example: { pace, chart } });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  const panel = page.locator(`#pace-${engine}`);
  const plot = panel.getByTestId("pace-chart-plot");
  await expect(plot).toBeVisible();
  await expect(panel.getByTestId("pace-chart-key")).toContainText("No forecast without a usage rate.");
  await expect(panel.getByTestId("pace-chart-key")).not.toContainText("Dashed");
  await expect(plot.locator("text", { hasText: /^Forecast$/ })).toHaveCount(0);
  await panel.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: shot(testInfo, "no_rate-1440-light.png") });
});

test("pace chart: a failed chart load keeps the pace and offers Retry", async ({ page }, testInfo) => {
  const engine = await serve(page, "normal", { chartStatus: 503 });
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  const panel = page.locator(`#pace-${engine}`);
  await expect(panel.getByTestId("pace-chart-error")).toHaveText(/^\s*Could not load the quota chart: Chart unavailable\.\s*Retry chart\s*$/, { timeout: 15_000 });
  await expect(panel.getByRole("button", { name: "Retry chart" })).toBeVisible();
  // Without the chart the verdict, its action and the facts lead; the "Pool empty" fact carries the answer, no headline fragment.
  // The operator's pool runs dry days out, after an account has refilled: Tight (D-17).
  await expect(panel.getByText("Tight", { exact: true })).toBeVisible();
  await expect(panel.getByTestId("pace-action")).toBeVisible();
  await expect(panel.getByTestId("pace-headline")).toHaveCount(0);
  await expect(panel.getByTestId("pace-facts")).toContainText("Pool empty");
  await panel.screenshot({ path: shot(testInfo, "chart-error-1440-light.png") });
});

test("pace chart: loading keeps the answer first, and a failed chart refresh is stale with its own Retry", async ({ page }, testInfo) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let failing = false;
  const engine = await serve(page, "normal", { chartHeld: held, chartStatus: () => (failing ? 503 : undefined) });
  const emit = await installOwnerUpdates(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  const panel = page.locator(`#pace-${engine}`);
  // Loading: the verdict and facts lead, the chart's place is held by a skeleton.
  await expect(panel.getByTestId("pace-facts")).toBeVisible();
  await panel.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: shot(testInfo, "loading-1440-light.png") });
  release();
  await expect(panel.getByTestId("pace-chart-plot")).toBeVisible();
  // The next chart refresh fails: the last chart stays, marked stale, with "Retry chart" and no pace alert.
  failing = true;
  await emit("quota.pace.updated", { engine, verdict: "hot" });
  await expect(panel.getByTestId("pace-chart-stale")).toContainText("shows the last result", { timeout: 15_000 });
  await expect(panel.getByText("Stale", { exact: true })).toBeVisible();
  await expect(page.getByTestId("pace-stale")).toHaveCount(0);
  await expect(panel.getByTestId("pace-chart-plot")).toBeVisible();
  await panel.screenshot({ path: shot(testInfo, "stale-1440-light.png") });
  failing = false;
  await panel.getByRole("button", { name: "Retry chart" }).click();
  await expect(panel.getByTestId("pace-chart-stale")).toHaveCount(0);
  // The button is gone after a successful retry; focus lands on the chart inside the panel.
  await expect(panel.getByRole("slider")).toBeFocused();
});

test("the accounts table leads; the pace forecast is folded under its verdict and opens for a pace link", async ({ page }) => {
  const engine = await serve(page, "normal");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/admin/accounts?engine=${engine}`);
  const panel = page.locator(`#pace-${engine}`);
  // The answer stays visible: the verdict sentence and the three facts.
  await expect(panel.getByTestId("pace-summary")).toBeVisible();
  await expect(panel.getByTestId("pace-facts")).toBeVisible();
  await expect(panel.getByTestId("pace-chart-plot")).toBeHidden();
  const table = await page.getByRole("table", { name: /accounts$/ }).boundingBox();
  expect(table!.y).toBeLessThan((await panel.boundingBox())!.y);
  const toggle = panel.getByRole("button", { name: "Show pace forecast" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(panel.getByTestId("pace-chart-plot")).toBeVisible();
  // The Overview links to the engine's pace: it lands open.
  await page.goto("/admin/dashboard");
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-chart-plot")).toBeVisible();
});
