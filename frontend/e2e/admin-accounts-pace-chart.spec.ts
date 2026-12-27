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

/** The value of one pace figure, without the list under it. */
const figure = (panel: Locator, testId: string) => panel.getByTestId(testId).locator("dd > span").first();

/**
 * Above the plot no word touches another, none leaves the picture, and neither the "Now" line nor
 * another reset's mark runs through one (measured in the browser).
 */
async function expectWordsApart(plot: Locator) {
  // The picture follows its box a frame later; measure it once it stands still.
  await expect.poll(() => plot.evaluate(async (svg) => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const box = (el: Element) => (el as SVGGraphicsElement).getBBox();
    const words = [...svg.querySelectorAll("text[data-word], text[data-mark-label]")].map((el) => ({ text: el.textContent, box: box(el) }));
    const drawn = [...svg.querySelectorAll("[data-testid=pace-chart-now], g[data-mark] > path")].map(box);
    const width = (svg as SVGSVGElement).viewBox.baseVal.width;
    if (width !== svg.closest("[role=slider]")!.clientWidth) return ["still resizing"];
    const touch = (a: DOMRect, b: DOMRect) => a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;
    const span = (b: DOMRect) => `${Math.round(b.x)}–${Math.round(b.x + b.width)}`;
    if (!words.length) return ["no words found"];
    return words.flatMap(({ text, box: a }, i) => [
      ...(a.x < -0.5 || a.x + a.width > width + 0.5 ? [`${text} leaves the picture`] : []),
      ...words.slice(i + 1).filter((other) => touch(a, other.box)).map((other) => `${text} touches ${other.text}`),
      ...drawn.filter((b) => touch(a, b)).map((b) => `a mark or "Now" at ${span(b)} runs through ${text} at ${span(a)}`),
    ]);
  })).toEqual([]);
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
    // One sentence instead of "Too hot · dry in 6 d": until when, how close to the next reset. The rates are figures below.
    await expect(panel.getByTestId("pace-summary")).toHaveText("Lasts until 6 Dec 2026, 06:48 CET, 9 h before Private resets.");
    await expect(figure(panel, "pace-now")).toHaveText("2.5% per hour");
    await expect(panel.getByTestId("pace-summary").locator("time")).toHaveAttribute("datetime", "2026-12-06T05:48:00.000Z");
    // Every account has a 5-hour reading here, so "Room now" counts them.
    await expect(figure(panel, "pace-room")).toHaveText("3 of 3 accounts");
    // Every line is named with its value now; the average leads, the accounts follow as in the table above.
    await expect(chart.getByTestId("pace-chart-legend").getByRole("listitem")).toHaveText([/^\s*Average\s*49% now\s*$/, /^\s*Bay\s*53%\s*$/, /^\s*Cod\s*95%\s*$/, /^\s*Private\s*0%\s*$/]);
    // The resets are named over their marks; the levels are in the readout and the table.
    const plot = chart.getByTestId("pace-chart-plot");
    await expect(plot.locator("text[data-word=empty]")).toHaveText("Full");
    await expect(plot.locator("g[data-mark=past] text[data-mark-label]", { hasText: /^Cod$/ })).toHaveCount(1);
    // The reset the sentence names ("9 h before Private resets") carries its name where a name has room.
    if (width >= 640) await expect(plot.locator("g[data-mark=future] text[data-mark-label]", { hasText: /^Private$/ })).toHaveCount(1);
    await expect(plot.locator("text", { hasText: /^Now$/ })).toHaveCount(1);
    await expectWordsApart(plot);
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
  // At a reset the readout says the level reached and what expired unused.
  const past = (await chart.locator("g[data-mark=past]", { has: page.locator("text", { hasText: /^Cod$/ }) }).locator("path").boundingBox())!;
  await page.mouse.move(past.x + past.width / 2, box.y + box.height / 2);
  await expect(tip).toContainText("Reset: Cod ≥70% · 30% went unused");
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
  await expect(slider).toHaveAttribute("aria-valuetext", /^30 Nov 2026, 07:00 CET: Average \d+%, Bay \d+%, Cod \d+%, Private 0%$/);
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
  await expect(table.getByRole("row").filter({ hasText: "Cod" }).first()).toContainText("≥70%");
  await expect(table.getByRole("row").filter({ hasText: "Private" }).first()).toContainText("≥40%");
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  expect((await new AxeBuilder({ page }).include(`#pace-${engine}`).analyze()).violations).toEqual([]);
  // The band is a figure under the chart, always visible.
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-band")).toBeVisible();
  // A stretch without room is two clock times, for two relative times would read the same; its one day stands once.
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-dry").getByRole("listitem").first()).toHaveText("6 Dec, 06:48 – 16:00 CET");
  // Tall viewport and scrolled: the whole opened panel, clear of the sticky top bar.
  await page.setViewportSize({ width: 1440, height: 2600 });
  await page.locator(`#pace-${engine}`).scrollIntoViewIfNeeded();
  await page.locator(`#pace-${engine}`).screenshot({ path: shot(testInfo, "normal-1440-light-open.png") });
  for (const [width, scheme] of [[390, "light"], [390, "dark"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 3400 });
    await expect(page.locator(`#pace-${engine}`).getByTestId("pace-facts")).toBeVisible();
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
  await expect(chart.getByTestId("pace-chart-tip").getByRole("listitem").first()).toContainText(/\d+%/);
  await page.locator(`#pace-${engine}`).screenshot({ path: shot(testInfo, "normal-390-dark-readout.png") });
  expect(errors).toEqual([]);
});

for (const [kind, expectation] of [
  ["no_reading", { legend: /Spare\s*not counted: no reading/, summary: /Not counted: Spare \(no reading\)\.$/ }],
  ["empty", { legend: /Cod\s*95%/, summary: /^Lasts until .+, 36 h before Bay resets\.$/ }],
  ["room", { legend: /Bay\s*53%/, summary: /^Lasts through\. 108% of one account will go unused, the first 23% on Bay at its reset .+\.$/ }],
  ["no_history", { legend: /Cod\s*95%/, summary: /^Lasts through to Private's reset .+ with nothing expiring unused\./ }],
  ["no_history_kimi", { legend: /Cod\s*95%/, summary: /^Lasts through to Private's reset .+ with nothing expiring unused\./ }],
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
      await expect(figure(panel, "pace-room")).toHaveText("—");
      // Grok and Kimi keep only the newest reading; the key says so.
      if (kind === "no_history") await expect(panel.getByTestId("pace-chart-key")).toContainText("Grok keeps only the newest reading");
      if (kind === "no_history_kimi") await expect(panel.getByTestId("pace-chart-key")).toContainText(/Kimi( Code)? keeps only the newest reading/);
      if (kind === "empty") await expect(panel.getByTestId("pace-chart-plot").locator("text", { hasText: /^Full$/ }).first()).toBeVisible();
      // Without history "Now" sits far left: "measured" steps aside.
      await expectWordsApart(panel.getByTestId("pace-chart-plot"));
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
  await expect(plot.locator("text[data-word=side]")).toHaveText(["measured"]);
  await panel.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: shot(testInfo, "no_rate-1440-light.png") });
});

test("pace chart: a failed chart load keeps the pace and offers Retry", async ({ page }, testInfo) => {
  const engine = await serve(page, "normal", { chartStatus: 503 });
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  const panel = page.locator(`#pace-${engine}`);
  await expect(panel.getByTestId("pace-chart-error")).toHaveText(/^\s*Could not load the quota chart: Chart unavailable\.\s*Retry chart\s*$/, { timeout: 15_000 });
  await expect(panel.getByRole("button", { name: "Retry chart" })).toBeVisible();
  // Without the chart the verdict, its action and the facts lead; the "All accounts full" fact carries the answer.
  // The operator's pool runs dry days out, after an account has refilled: Tight (D-17).
  await expect(panel.getByText("Tight", { exact: true })).toBeVisible();
  await expect(panel.getByTestId("pace-action")).toBeVisible();
  await expect(panel.getByTestId("pace-facts")).toContainText("All accounts full");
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
  await expect(panel.getByText(/^Stale · Updated /)).toBeVisible();
  await expect(page.getByTestId("pace-stale")).toHaveCount(0);
  await expect(panel.getByTestId("pace-chart-plot")).toBeVisible();
  await panel.screenshot({ path: shot(testInfo, "stale-1440-light.png") });
  failing = false;
  await panel.getByRole("button", { name: "Retry chart" }).click();
  await expect(panel.getByTestId("pace-chart-stale")).toHaveCount(0);
  // The button is gone after a successful retry; focus lands on the chart inside the panel.
  await expect(panel.getByRole("slider")).toBeFocused();
});

test("the legend and the readout name the accounts in the order of the table above", async ({ page }) => {
  const engine = await serve(page, "normal");
  // The table goes by the next weekly reset, the server's answer by account.
  const accounts = [[1, "Private", 2], [2, "Cod", 1], [3, "Bay", 3]].map(([id, name, days]) => {
    const row = account(id as number, engine, name as string, 50);
    return { ...row, usage: { ...row.usage, weekly_resets_at: new Date(Date.now() + (days as number) * 86_400_000).toISOString() } };
  });
  await page.route("**/admin/accounts", (route) => ["fetch", "xhr"].includes(route.request().resourceType()) ? route.fulfill({ json: { status: "ok", data: { accounts } } }) : route.fallback());
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/admin/accounts?engine=${engine}`);
  await expect(page.getByTestId("account-row")).toContainText(["Cod", "Private", "Bay"]);
  const chart = page.locator(`#pace-${engine}`).getByTestId("pace-chart");
  await expect(chart.getByTestId("pace-chart-legend").getByRole("listitem")).toHaveText([/Average/, /Cod/, /Private/, /Bay/]);
  await chart.getByRole("slider").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(chart.getByTestId("pace-chart-tip").getByRole("listitem")).toHaveText([/Average/, /Cod/, /Private/, /Bay/]);
});

test("the accounts table leads; the pace forecast is always drawn under its verdict", async ({ page }) => {
  const engine = await serve(page, "normal");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/admin/accounts?engine=${engine}`);
  const panel = page.locator(`#pace-${engine}`);
  // The verdict sentence, the chart and the figures, with nothing to unfold.
  await expect(panel.getByTestId("pace-summary")).toBeVisible();
  await expect(panel.getByTestId("pace-chart-plot")).toBeVisible();
  await expect(panel.getByTestId("pace-facts")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Show pace forecast" })).toHaveCount(0);
  const table = await page.getByRole("table", { name: /accounts$/ }).boundingBox();
  expect(table!.y).toBeLessThan((await panel.boundingBox())!.y);
  // The Overview links to the engine's pace: it lands open.
  await page.goto("/admin/dashboard");
  await page.goto(`/admin/accounts?engine=${engine}#pace-${engine}`);
  await expect(page.locator(`#pace-${engine}`).getByTestId("pace-chart-plot")).toBeVisible();
});
