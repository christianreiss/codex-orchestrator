import { boardData } from "./board-fixture";
import { installOwnerUpdates, ownerStream } from "./owner-stream";
import { expect, test, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import type { ModelDefaultsValue } from "../src/lib/api/types";
import { CAPABILITIES } from "../src/lib/auth/capabilities";
import { chooseOption } from "./select-option";

import { user, RENDERED_AGENTS_CONTENT, BUILDER_STATE, SECURITY_LEVELS_STANDARD, SECURITY_CATALOG, PROVENANCE_DOC, PROVENANCE_ENTRIES, BUILDER_CATALOG, CANONICAL_DESTINATIONS, fixture, FixtureOverride, installFixtures, oneAccountPerEngine, paceExample } from "./admin-fixtures";

async function expectNoSeriousAxeFindings(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  expect(
    results.violations.filter((violation) => ["critical", "serious"].includes(violation.impact ?? "")),
  ).toEqual([]);
}

/** /engines shows one engine per tab; the tab lives in the URL and survives a reload. */
async function engineTab(page: Page, label: "Codex" | "Claude" | "Grok" | "Kimi Code"): Promise<void> {
  const tab = page.getByRole("tab", { name: label });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}
/** What an engine's new sessions start with: one select per row, which reads its value and saves at once. */
type DefaultChoice = "Default model" | "Effort" | "Context window";
const defaultChoice = (engine: Locator, name: DefaultChoice) => engine.getByRole("combobox", { name, exact: true });
/** The row's own status region says which choice was saved. */
const defaultSaved = (engine: Locator, name: DefaultChoice) => expect(engine.getByRole("status").filter({ hasText: `Saved: ${name}` })).toHaveCount(1);
/** Every option a select offers right now, in order; it stays unchanged. */
async function offeredBy(trigger: Locator): Promise<string[]> {
  await trigger.click();
  const labels = await trigger.page().getByRole("option").allInnerTexts();
  await trigger.page().keyboard.press("Escape");
  await expect(trigger.page().getByRole("listbox")).toHaveCount(0);
  return labels.map((label) => label.trim());
}
/** Opens a select, moves by one option and takes it, with the keyboard alone. */
async function chooseByKeyboard(trigger: Locator, key: "ArrowDown" | "ArrowUp"): Promise<void> {
  await trigger.focus();
  const { keyboard } = trigger.page();
  await keyboard.press("Enter");
  await expect(trigger.page().getByRole("listbox")).toBeVisible();
  await keyboard.press(key);
  await keyboard.press("Enter");
  await expect(trigger.page().getByRole("listbox")).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await installFixtures(page);
});

test("working secrets are shared across engines without a scope selector", async ({ page }) => {
  let saved: Record<string, unknown> | undefined;
  const secret = { id: 1, slug: "fixture-token", name: "Fixture token", description: "Test service",
    source_host_id: null, source_engine: "codex", tags: [], created_at: "2026-10-08T00:00:00Z",
    updated_at: "2026-10-08T00:00:00Z", last_rotated_at: null, deleted_at: null };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/secrets/state") return { enabled: true, count: 1, updated_at: null };
    if (path === "/admin/secrets") {
      if (body) { saved = body as Record<string, unknown>; return { secret: { ...secret, ...saved } }; }
      return { secrets: [secret] };
    }
    return undefined;
  });
  await page.goto("/admin/secrets");
  await expect(page.getByText("fixture-token", { exact: true })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Scope", exact: true })).toHaveCount(0);
  await expect(page.getByText("Operator", { exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: "New secret", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Visible to")).toHaveCount(0);
  await dialog.getByLabel("Slug", { exact: true }).fill("new-fixture");
  await dialog.getByLabel("Name", { exact: true }).fill("Shared fixture");
  await dialog.getByLabel("Value", { exact: true }).fill("test-only-value");
  await dialog.getByRole("button", { name: "Create secret", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toMatchObject({ slug: "new-fixture", name: "Shared fixture", value: "test-only-value" });
  expect(saved).not.toHaveProperty("engine");
});

function quickDefaults(): Record<"codex" | "claude" | "grok" | "kimi", ModelDefaultsValue> {
  return {
    grok: {
      engine: "grok", model: "grok-4.6", reasoning_effort: "high", context_window: 256_000,
      catalog: [
        { model: "grok-4.6", persistent_efforts: ["low", "medium", "high", "xhigh"], default_effort: "high", context_windows: [256_000, 500_000], default_context_window: 256_000 },
        { model: "grok-4.5", persistent_efforts: ["low", "medium", "high"], default_effort: "high", context_windows: [256_000, 500_000], default_context_window: 256_000 },
      ],
    },
    codex: {
      engine: "codex", model: "gpt-6-astra", reasoning_effort: "ultra",
      catalog: [
        { model: "gpt-6-astra", persistent_efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], default_effort: "medium" },
        { model: "gpt-6-luna", persistent_efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium" },
        { model: "gpt-6.2-sol", persistent_efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], default_effort: "low" },
        { model: "gpt-5.3-codex-spark", persistent_efforts: ["low", "medium", "high", "xhigh"], default_effort: "high" },
      ],
    },
    claude: {
      engine: "claude", model: "claude-fable-5-1", reasoning_effort: "high",
      catalog: [
        { model: "claude-fable-5-2", min_cli_version: "2.1.321", persistent_efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" },
        { model: "claude-fable-5-1", persistent_efforts: ["low", "medium", "high", "xhigh"], default_effort: "high" },
        { model: "claude-opus-5-5", persistent_efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" },
        { model: "claude-sonnet-4-6", persistent_efforts: ["low", "medium", "high"], default_effort: "high" },
        { model: "claude-haiku-4-5-20251001", persistent_efforts: [], default_effort: null },
      ],
    },
  };
}

test("quick settings save model and catalog effort together for both engines and survive reload", async ({ page }) => {
  const defaults = quickDefaults();
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    const engine = path.split("/").at(-1) as "codex" | "claude" | "grok" | "kimi";
    if (!path.startsWith("/admin/model-defaults/")) return;
    if (body) { writes.push({ engine, body }); Object.assign(defaults[engine], body); }
    return { ...defaults[engine] };
  });
  await page.goto("/admin/engines#defaults");
  const codex = page.getByRole("region", { name: "Codex", exact: true });
  const claude = page.getByRole("region", { name: "Claude", exact: true });
  await expect(defaultChoice(codex, "Effort")).toHaveText("Ultra", { timeout: 15_000 });
  await chooseOption(defaultChoice(codex, "Default model"), "GPT-6 Astra");
  expect(writes).toEqual([]);
  await chooseOption(defaultChoice(codex, "Default model"), "GPT-6 Luna");
  await expect(defaultChoice(codex, "Effort")).toHaveText("Medium (default)");
  await defaultSaved(codex, "Default model");
  expect(await offeredBy(defaultChoice(codex, "Effort"))).toEqual(["Low", "Medium (default)", "High", "Extra high", "Max"]);
  await chooseOption(defaultChoice(codex, "Effort"), "Max");
  await defaultSaved(codex, "Effort");
  await engineTab(page, "Claude");
  await chooseOption(defaultChoice(claude, "Default model"), "Opus 5.5");
  await expect(defaultChoice(claude, "Effort")).toHaveText("Medium (default)");
  await defaultSaved(claude, "Default model");
  expect(await offeredBy(defaultChoice(claude, "Effort"))).toEqual(["Low", "Medium (default)", "High", "Extra high"]);
  await chooseOption(defaultChoice(claude, "Default model"), "Sonnet 4.6");
  await expect(defaultChoice(claude, "Effort")).toHaveText("High (default)");
  await defaultSaved(claude, "Default model");
  expect(await offeredBy(defaultChoice(claude, "Effort"))).toEqual(["Low", "Medium", "High (default)"]);
  await chooseOption(defaultChoice(claude, "Default model"), "Haiku 4.5");
  await expect(claude.getByText("No effort setting", { exact: true })).toBeVisible();
  await defaultSaved(claude, "Default model");
  expect(writes).toEqual([
    { engine: "codex", body: { model: "gpt-6-luna", reasoning_effort: "medium" } },
    { engine: "codex", body: { model: "gpt-6-luna", reasoning_effort: "max" } },
    { engine: "claude", body: { model: "claude-opus-5-5", reasoning_effort: "medium" } },
    { engine: "claude", body: { model: "claude-sonnet-4-6", reasoning_effort: "high" } },
    { engine: "claude", body: { model: "claude-haiku-4-5-20251001", reasoning_effort: null } },
  ]);
  await page.reload();
  await engineTab(page, "Codex");
  await expect(defaultChoice(codex, "Effort")).toHaveText("Max");
  await engineTab(page, "Claude");
  await expect(defaultChoice(claude, "Default model")).toHaveText("Haiku 4.5");
  await chooseOption(defaultChoice(claude, "Default model"), "Fable 5.1");
  await expect(defaultChoice(claude, "Effort")).toHaveText("High (default)");
});

test("Fable 5.2 quick defaults persist native effort and retain active Fable 5.1", async ({ page }) => {
  const defaults = quickDefaults();
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/model-defaults/claude") return;
    if (body) { writes.push(body); Object.assign(defaults.claude, body); }
    return { ...defaults.claude };
  });
  await page.goto("/admin/engines#defaults");
  await engineTab(page, "Claude");
  const claude = page.getByRole("region", { name: "Claude", exact: true });
  const model = defaultChoice(claude, "Default model"), effort = defaultChoice(claude, "Effort");
  await expect(model).toHaveText("Fable 5.1");
  await chooseOption(model, "Fable 5.2");
  await expect(effort).toHaveText("Medium (default)");
  await defaultSaved(claude, "Default model");
  expect(await offeredBy(effort)).toEqual(["Low", "Medium (default)", "High", "Extra high"]);
  await chooseOption(effort, "Extra high");
  await defaultSaved(claude, "Effort");
  expect(writes).toEqual([
    { model: "claude-fable-5-2", reasoning_effort: "medium" },
    { model: "claude-fable-5-2", reasoning_effort: "xhigh" },
  ]);
  await page.reload();
  await expect(model).toHaveText("Fable 5.2");
  await expect(effort).toHaveText("Extra high");
  await chooseOption(model, "Fable 5.1");
  await expect(effort).toHaveText("High (default)");
  await defaultSaved(claude, "Default model");
  expect(writes.at(-1)).toEqual({ model: "claude-fable-5-1", reasoning_effort: "high" });
});

test("quick settings save Grok context windows, retain them across model and effort changes, and survive reload", async ({ page }) => {
  const defaults = quickDefaults();
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/model-defaults/grok") return;
    if (body) { writes.push(body); Object.assign(defaults.grok, body); }
    return { ...defaults.grok };
  });
  await page.goto("/admin/engines#defaults");
  const grok = page.getByRole("region", { name: "Grok", exact: true });
  const contextWindow = defaultChoice(grok, "Context window");
  await engineTab(page, "Grok");
  await expect(contextWindow).toHaveText("256k tokens (default)");
  for (const engine of ["Codex", "Claude", "Kimi Code"] as const) {
    await engineTab(page, engine);
    const region = page.getByRole("region", { name: engine, exact: true });
    await expect(defaultChoice(region, "Default model")).toBeVisible();
    await expect(defaultChoice(region, "Context window")).toHaveCount(0);
  }
  await engineTab(page, "Grok");
  await chooseOption(contextWindow, "256k tokens (default)");
  expect(writes).toEqual([]);
  await chooseByKeyboard(contextWindow, "ArrowDown");
  await expect(contextWindow).toHaveText("500k tokens");
  await defaultSaved(grok, "Context window");
  // The select is locked while it saves and gets the focus back afterwards.
  await expect(contextWindow).toBeFocused();
  await chooseOption(defaultChoice(grok, "Effort"), "Low");
  await defaultSaved(grok, "Effort");
  await chooseOption(defaultChoice(grok, "Default model"), "Grok 4.5");
  await defaultSaved(grok, "Default model");
  await expect(contextWindow).toHaveText("500k tokens");
  expect(writes).toEqual([
    { model: "grok-4.6", reasoning_effort: "high", context_window: 500_000 },
    { model: "grok-4.6", reasoning_effort: "low", context_window: 500_000 },
    { model: "grok-4.5", reasoning_effort: "high", context_window: 500_000 },
  ]);
  await page.reload();
  await expect(contextWindow).toHaveText("500k tokens");
  await chooseOption(contextWindow, "256k tokens (default)");
  await defaultSaved(grok, "Context window");
  await page.reload();
  await expect(contextWindow).toHaveText("256k tokens (default)");
});

test("quick settings reconcile failed Grok window saves and follow live context updates", async ({ page }) => {
  const defaults = quickDefaults();
  let emit: ((data: string) => void) | undefined;
  let finishWrite: (() => void) | undefined;
  await page.routeWebSocket("**/context-ws", ws => { ownerStream(ws); emit = data => ws.send(data); });
  await installFixtures(page, path => {
    if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/context-ws" };
    if (path === "/admin/model-defaults/grok") return { ...defaults.grok };
  });
  await page.route("**/admin/model-defaults/grok", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise<void>(resolve => { finishWrite = resolve; });
    return route.fulfill({ status: 409, json: { message: "Configuration changed elsewhere" } });
  });
  await page.goto("/admin/engines#defaults");
  const grok = page.getByRole("region", { name: "Grok", exact: true });
  const contextWindow = defaultChoice(grok, "Context window");
  await engineTab(page, "Grok");
  await chooseOption(contextWindow, "500k tokens");
  await expect.poll(() => Boolean(finishWrite)).toBe(true);
  for (const name of ["Default model", "Effort", "Context window"] as const) await expect(defaultChoice(grok, name)).toBeDisabled();
  // Another engine's controls stay usable while Grok saves.
  await engineTab(page, "Codex");
  await expect(defaultChoice(page.getByRole("region", { name: "Codex", exact: true }), "Default model")).toBeEnabled();
  await engineTab(page, "Grok");
  finishWrite!();
  await expect(grok.getByRole("alert")).toContainText("Configuration changed elsewhere");
  await expect(contextWindow).toHaveText("256k tokens (default)");
  await expect(contextWindow).toBeEnabled();
  defaults.grok.context_window = 500_000;
  await expect.poll(() => Boolean(emit)).toBe(true);
  emit!(JSON.stringify({ type: "settings.changed", payload: {}, ts: new Date().toISOString() }));
  await expect(contextWindow).toHaveText("500k tokens");
});

test("quick settings isolate saving, follow live updates, and ignore stale reads during a write", async ({ page }) => {
  const defaults = quickDefaults();
  let emit: ((data: string) => void) | undefined;
  let finishWrite: (() => void) | undefined;
  let writes = 0;
  await page.routeWebSocket("**/quick-ws", (ws) => { ownerStream(ws); emit = (data) => ws.send(data); });
  await installFixtures(page, (path) => {
    if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/quick-ws" };
    if (path.startsWith("/admin/model-defaults/")) return { ...defaults[path.split("/").at(-1) as "codex" | "claude" | "grok" | "kimi"] };
  });
  await page.route("**/admin/model-defaults/codex", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    writes++;
    await new Promise<void>((resolve) => { finishWrite = resolve; });
    Object.assign(defaults.codex, route.request().postDataJSON());
    await route.fulfill({ json: defaults.codex });
  });
  await page.goto("/admin/engines#defaults");
  const codex = page.getByRole("region", { name: "Codex", exact: true });
  const claude = page.getByRole("region", { name: "Claude", exact: true });
  await expect.poll(() => Boolean(emit)).toBe(true);
  defaults.codex.reasoning_effort = "high";
  emit!(JSON.stringify({ type: "settings.changed", payload: {}, ts: new Date().toISOString() }));
  await expect(defaultChoice(codex, "Effort")).toHaveText("High");
  await chooseOption(defaultChoice(codex, "Default model"), "GPT-6 Luna");
  await expect.poll(() => Boolean(finishWrite)).toBe(true);
  await expect(defaultChoice(codex, "Effort")).toBeDisabled();
  // Another engine's controls stay usable while Codex saves.
  await engineTab(page, "Claude");
  await expect(defaultChoice(claude, "Default model")).toBeEnabled();
  await engineTab(page, "Codex");
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/admin/model-defaults/codex") && response.request().method() === "GET");
  emit!(JSON.stringify({ type: "settings.changed", payload: {}, ts: new Date().toISOString() }));
  await refreshed;
  await expect(defaultChoice(codex, "Default model")).toHaveText("GPT-6 Luna");
  await expect(codex.getByRole("status").filter({ hasText: "Saving Default model" })).toHaveCount(1);
  finishWrite!();
  await defaultSaved(codex, "Default model");
  await expect(defaultChoice(codex, "Effort")).toHaveText("Medium (default)");
  expect(writes).toBe(1);
});

test("quick settings recover failed saves and keep controls locked until authoritative refresh succeeds", async ({ page }) => {
  const defaults = quickDefaults();
  let failed = false;
  let readsFail = true;
  await installFixtures(page, (path) => {
    if (path.startsWith("/admin/model-defaults/")) return { ...defaults[path.split("/").at(-1) as "codex" | "claude" | "grok" | "kimi"] };
  });
  await page.route("**/admin/model-defaults/codex", async (route) => {
    if (route.request().method() === "POST") {
      failed = true;
      return route.fulfill({ status: 409, json: { status: "error", message: "Configuration changed elsewhere" } });
    }
    if (failed && readsFail) return route.fulfill({ status: 503, json: { status: "error", message: "Temporarily unavailable" } });
    return route.fallback();
  });
  await page.goto("/admin/engines#defaults");
  const codex = page.getByRole("region", { name: "Codex", exact: true });
  const model = defaultChoice(codex, "Default model");
  await chooseOption(model, "GPT-6 Luna");
  await expect(codex.getByRole("alert").filter({ hasText: "Not saved" })).toContainText("Configuration changed elsewhere");
  await expect(model).toHaveText("GPT-6 Astra");
  await expect(model).toBeDisabled();
  await expect(codex.getByRole("button", { name: "Retry Codex defaults" })).toBeEnabled();
  defaults.codex.reasoning_effort = "low";
  readsFail = false;
  await codex.getByRole("button", { name: "Retry Codex defaults" }).click();
  await expect(defaultChoice(codex, "Effort")).toHaveText("Low");
  await expect(model).toBeEnabled();
});

test("quick settings support keyboard selection, mobile layout, themes, and palette navigation", async ({ page }, info) => {
  const defaults = quickDefaults();
  await installFixtures(page, (path, body) => {
    if (!path.startsWith("/admin/model-defaults/")) return;
    const engine = path.split("/").at(-1) as "codex" | "claude" | "grok" | "kimi";
    if (body) Object.assign(defaults[engine], body);
    return { ...defaults[engine] };
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/engines#defaults");
  const codex = page.getByRole("region", { name: "Codex", exact: true });
  const model = defaultChoice(codex, "Default model"), effort = defaultChoice(codex, "Effort");
  await expect(model).toHaveText("GPT-6 Astra");
  await chooseByKeyboard(model, "ArrowDown");
  await expect(model).toHaveText("GPT-6 Luna");
  await defaultSaved(codex, "Default model");
  await expect(model).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(effort).toBeFocused();
  await chooseByKeyboard(effort, "ArrowDown");
  await expect(effort).toHaveText("High");
  await defaultSaved(codex, "Effort");
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      // The rows fade to the new theme; axe reads the colours once they stand. The header's line follows the scroll position and never ends.
      await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState !== "running"));
      await expectNoSeriousAxeFindings(page);
      if (width !== 320) await page.screenshot({ path: info.outputPath(`engines-defaults-${theme}-${width}.png`), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.keyboard.press("Control+K");
  await page.getByRole("combobox", { name: "Search fleet and commands" }).fill("Engines");
  await expect(page.getByRole("option", { name: /^Go to Engines(?! \/)/ })).toBeVisible();
});

test("every canonical destination deep-links into a bounded desktop workspace", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(`${page.url()}: ${error.stack ?? error.message}`));

  for (const destination of CANONICAL_DESTINATIONS) {
    await page.goto(`/admin${destination.path}`);
    await expect(page.getByRole("heading", { name: destination.heading, level: 1, exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page).toHaveTitle(`${destination.title} · Iris`);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
  }

  expect(pageErrors).toEqual([]);
});

test("desktop shell lists every destination by name, keeps settings in one menu, and opens the command palette", async ({ page }) => {
  for (const width of [1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/admin/dashboard");
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Codex CLI update available", { exact: true })).toHaveCount(0);
  }

  // The sidebar lists every destination under its plain name, always: nothing folds and nothing
  // hides behind a hub, so each one is a single click away from any page (NAV-1).
  const primary = page.getByRole("navigation", { name: "Primary navigation" });
  const main: Array<[string, string]> = [
    ["Overview", "/admin/dashboard"], ["Agents", "/admin/agents"], ["Projects", "/admin/projects"], ["Hosts", "/admin/hosts"], ["Accounts", "/admin/accounts"],
  ];
  const groups: Array<[string, Array<[string, string]>]> = [
    ["Automation", [["Workflows", "/admin/workflows"], ["Plans (1 plan in progress)", "/admin/plans"], ["Wake-ups", "/admin/schedules"], ["Browser", "/admin/browser"]]],
    ["Between agents", [["Messaging", "/admin/agent-messaging"], ["Git merges", "/admin/git-director"], ["Shared files", "/admin/transfers"], ["Advisor", "/admin/advisor"]]],
    ["Knowledge", [["Library", "/admin/library"], ["Secrets", "/admin/secrets"]]],
    ["System", [["Activity", "/admin/activity"], ["Feedback", "/admin/reports"], ["Settings", "/admin/settings"]]],
  ];
  for (const [name, href] of main) await expect(primary.getByRole("link", { name, exact: true })).toHaveAttribute("href", href);
  for (const [group, entries] of groups) {
    const list = primary.getByRole("list", { name: group });
    await expect(list.getByRole("link")).toHaveText(entries.map(([name]) => name));
    for (const [name, href] of entries) await expect(list.getByRole("link", { name, exact: true })).toHaveAttribute("href", href);
  }
  await expect(primary.getByRole("button")).toHaveCount(0);

  // The page is the current location.
  await page.goto("/admin/agent-messaging");
  await expect(primary.getByRole("link", { name: "Messaging", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(primary.locator("[aria-current]")).toHaveCount(1);
  // An area with more than one page says so once, as tabs on the page; its destination stays lit.
  await page.goto("/admin/project-changelog");
  const projectPages = page.getByRole("main").getByRole("navigation", { name: "Projects pages" });
  await expect(projectPages.getByRole("link")).toHaveText(["Projects", "Questions", "Changelog"]);
  await expect(projectPages.getByRole("link", { name: "Changelog", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(primary.getByRole("link", { name: "Projects", exact: true })).toHaveAttribute("aria-current", "true");

  // Everything that is set lives in Settings: one menu beside the page, and "Settings" stays lit.
  const settings = page.getByRole("navigation", { name: "Settings", exact: true });
  for (const [path, name] of [["/admin/engines", "Engines"], ["/admin/limits", "Usage limits"], ["/admin/people", "People"], ["/admin/connectors", "Connectors"], ["/admin/account", "My account"], ["/admin/settings?group=rollout", "Updates"]] as const) {
    await page.goto(path);
    await expect(settings.getByRole("link", { name, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(primary.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("aria-current", "true");
  }
  await expect(settings.getByRole("link")).toHaveText([
    "Settings", "Hosts", "Agents", "Engines", "Usage limits", "Terminal", "Updates", "Retention",
    "People", "API keys", "Connectors", "External clients", "My account",
  ]);
  // The Settings page itself lists the same entries and how each one stands, so it shows no menu beside them.
  await page.goto("/admin/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expect(settings).toHaveCount(0);
  await page.goto("/admin/quick-settings");
  await expect(page).toHaveURL(/\/admin\/engines#defaults$/);
  await expect(page.getByRole("heading", { name: "Engines", level: 1 })).toBeVisible();
  await expect(page.locator("#defaults")).toBeVisible();

  await page.keyboard.press("Control+K");
  await expect(page.getByRole("combobox", { name: "Search fleet and commands" })).toBeVisible();
  await page.getByRole("combobox", { name: "Search fleet and commands" }).fill("Agents");
  await page.getByRole("option", { name: /Go to Agents Running agents/ }).click();
  await expect(page).toHaveURL(/\/admin\/agents$/);
  await expect(page.getByRole("heading", { name: "Agents", exact: true, level: 1 })).toBeVisible();
  await page.keyboard.press("Control+K");
  await page.getByRole("combobox", { name: "Search fleet and commands" }).fill("password");
  await page.getByRole("option", { name: /Password & passkeys/ }).click();
  await expect(page).toHaveURL(/\/admin\/account#security$/);
  // The sidebar's search field opens the same palette.
  await page.getByRole("complementary", { name: "Fleet workspace" }).getByRole("button", { name: "Search" }).click();
  await page.getByRole("combobox", { name: "Search fleet and commands" }).fill("Agent Portal");
  await expect(page.getByRole("option", { name: /Agent Portal/ })).toHaveCount(0);
});

test("the command palette does not offer a switched-off engine's views, even from Recent", async ({ page }) => {
  let grokOn = true;
  await installFixtures(page, (path) => {
    if (path !== "/admin/engines/state") return undefined;
    const state = fixture(path) as { engines: Array<Record<string, unknown>> };
    return { engines: state.engines.map((row) => (row.engine === "grok" ? { ...row, enabled: grokOn } : row)) };
  });
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  const palette = page.getByRole("combobox", { name: "Search fleet and commands" });
  await page.keyboard.press("Control+K");
  await palette.fill("grok native");
  await page.getByRole("option", { name: /Go to Engines \/ Grok native settings/ }).click();
  await expect(page).toHaveURL(/engine=grok#grok-native-settings$/);

  grokOn = false;
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.keyboard.press("Control+K");
  // The view just used would head the Recent group; with Grok off it is not offered.
  await expect(page.getByRole("option", { name: /^Go to Engines/ }).first()).toBeAttached();
  await expect(page.getByRole("option", { name: /Grok native settings/ })).toHaveCount(0);
  await palette.fill("grok");
  await expect(page.getByRole("option", { name: /Grok native settings/ })).toHaveCount(0);
  // The switch that turns it back on is still offered.
  await expect(page.getByRole("option", { name: /Go to Engines \/ On and off/ })).toBeVisible();
  // A Settings row is found by its technical name.
  await palette.fill("auto-update");
  await expect(page.getByRole("option", { name: /Settings \/ Automatic updates/ })).toBeVisible();
});

test("dashboard renders while setup infrastructure checks are pending", async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route("**/admin/setup/status", async route => {
    requests++;
    await pending;
    await route.fulfill({ json: {
      ...fixture("/admin/setup/status"), owner_created: true, hosts: { total: 3, synced: 3 },
      wizard: { completed_at: null, dismissed_at: null, last_step: null, engines: null },
    } });
  });
  try {
    await page.goto("/admin/dashboard");
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible({ timeout: 3_000 });
    await expect.poll(() => requests).toBe(1);
    await page.getByRole("link", { name: "Hosts", exact: true }).first().click();
    await expect(page).toHaveURL(/\/admin\/hosts$/);
    await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
    expect(requests).toBe(1);
  } finally {
    release();
  }
  await expect(page).toHaveURL(/\/admin\/hosts$/);
});

test("Overview counts hosts and stored accounts", async ({ page }) => {
  const account = (id: number, engine: string, state: string) => ({
    id, engine, label: `${engine}-${id}`, state, verification_state: "verified", verification_reason: null,
    verification_checked_at: null, generation: 1, usage: { fetched_at: null, stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null }, sessions: [],
  });
  await installFixtures(page, path => path === "/admin/accounts"
    ? { accounts: [account(1, "codex", "enabled"), account(2, "claude", "enabled"), account(3, "claude", "paused")] }
    : undefined);
  await page.goto("/admin/dashboard");
  const hosts = page.getByTestId("health-hosts");
  // The Hosts page's own list, not the overview snapshot's total; the figure links to its owner.
  const total = (fixture("/admin/hosts") as { hosts: unknown[] }).hosts.length;
  await expect(hosts.getByTestId("figure")).toHaveText(new RegExp(`^\\d+ of ${total}$`));
  await expect(hosts.getByTestId("figure")).toHaveAttribute("href", "/admin/hosts");
  const accounts = page.getByTestId("health-accounts");
  await expect(accounts.getByTestId("figure")).toHaveAttribute("href", "/admin/accounts");
  await expect(accounts.getByTestId("figure")).toHaveText("2 of 3");
  await expect(accounts).toContainText("Accounts usable");
  // What hosts have installed is Engines' business; the Overview does not repeat it.
  await expect(page.getByTestId("engine-installs")).toHaveCount(0);
});

test("an operator who cannot answer agents sees them waiting in plain words, not in the warning colour (D-8)", async ({ page }) => {
  const sessions = fixture("/admin/agent-sessions") as { sessions: Record<string, unknown>[] };
  const asking = { ...sessions.sessions[0], liveness: "live", read_only: false,
    pending_prompt: { id: "p1", version: 1, question: "Merge now?", options: [], created_at: new Date().toISOString() },
    needs_operator: { kind: "question", since: new Date().toISOString(), summary: "Merge now?", prompt_id: "p1", prompt_version: 1, answer_mode: "both", choices: [] } };
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") return { ...(fixture(path) as Record<string, unknown>), capabilities: CAPABILITIES.filter((c) => c !== "agent_portal.manage") };
    if (path === "/admin/agent-sessions") return { ...sessions, sessions: [asking] };
    return undefined;
  });
  await page.goto("/admin/dashboard");
  const bar = page.getByTestId("agents-bar");
  await expect(bar.locator('li[data-part="needs-you"]')).toHaveText(/^\s*1\s+waiting for an operator$/);
  await expect(bar.locator(".text-warning, .bg-warning")).toHaveCount(0);
});

test("Overview draws each engine's pace as a small picture that opens the full chart, and leaves it out quietly when the chart fails", async ({ page }) => {
  const example = (JSON.parse(readFileSync(new URL("./quota-pace-chart-examples.json", import.meta.url), "utf8")) as Record<string, { pace: Record<string, unknown>; chart: { computed_at: string } }>).normal!;
  await installFixtures(page, (path) => {
    if (path === "/admin/accounts") return { accounts: oneAccountPerEngine(["claude"]) };
    if (path === "/admin/accounts/pace") return { computed_at: example.chart.computed_at, engines: { claude: example.pace } };
    if (path === "/admin/accounts/pace/chart") return { computed_at: example.chart.computed_at, engines: { claude: example.chart } };
    return undefined;
  });
  await page.goto("/admin/dashboard");
  const claude = page.locator('[data-testid=engine-quota][data-engine="claude"]');
  const spark = claude.getByTestId("pace-sparkline");
  await expect(spark).toBeVisible();
  await expect(spark).toHaveAttribute("href", "/admin/accounts?engine=claude#pace-claude");
  // Named by the server's one-sentence summary, the picture itself is hidden from assistive tech.
  await expect(spark).toHaveAttribute("aria-label", /^Claude quota pace: \S/);
  await expect(spark.locator("svg")).toHaveAttribute("aria-hidden", "true");
  const findings = await new AxeBuilder({ page }).include("section#usage").analyze();
  expect(findings.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);

  await page.route("**/admin/accounts/pace/chart", (route) => route.fulfill({ status: 500, json: { status: "error", message: "Chart cache down" } }));
  await page.reload();
  await expect(claude.getByTestId("engine-pace")).toContainText("Tight");
  await expect(claude.getByTestId("pace-sparkline")).toHaveCount(0);
  // The figures carry the answer; the failed chart is named on Accounts, not here.
  await expect(page.locator("section#usage")).not.toContainText("Chart cache down");
  await expect(page.getByTestId("overview-outage")).toHaveCount(0);
});

test.describe("Overview on a phone (coarse pointer)", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test("the verdict keeps only its lead below 640 px, so Needs you starts in the first screen at 320 px and 200 % text", async ({ page }) => {
    await page.goto("/admin/dashboard");
    await expect(page.getByRole("heading", { name: "Needs you", level: 2 })).toBeVisible();
    // The parts (hosts online, agents working, ...) are said by the sections right below; the calm
    // lead is not drawn (2026-12-16), so nothing of the sentence is left below 640 px.
    await expect(page.getByTestId("verdict-lead")).toHaveCount(0);
    await expect(page.getByTestId("verdict")).toBeHidden();
    const parts = page.getByTestId("verdict").getByTestId("verdict-part");
    await page.setViewportSize({ width: 320, height: 844 });
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    const top = await page.getByRole("heading", { name: "Needs you", level: 2 }).evaluate((h) => h.getBoundingClientRect().top + window.scrollY);
    expect(top).toBeLessThan(844);
    // From 640 px the whole sentence is back.
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const part of await parts.all()) await expect(part).toBeVisible();
  });
  test("Usage by engine keeps the window words whole: side by side at 390 px, one line each at 320 px and 200 % text (C-9)", async ({ page }) => {
    await installFixtures(page, (path) => (path === "/admin/accounts" ? { accounts: oneAccountPerEngine(["codex"]) } : undefined));
    await page.goto("/admin/dashboard");
    const row = page.getByRole("list", { name: "Usage by engine" }).locator("[data-testid=engine-quota][data-engine]")
      .filter({ has: page.getByTestId("engine-short").getByRole("meter") }).filter({ has: page.getByTestId("engine-long").getByRole("meter") }).first();
    const cells = async () => Promise.all(["engine-short", "engine-long"].map((id) => row.getByTestId(id).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    })));
    await expect(row.getByTestId("engine-short")).toBeVisible();
    const [short, long] = await cells();
    expect(Math.abs(short!.top - long!.top)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    // Each figure's label stays on one line, and nothing reaches past the screen.
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    for (const word of await row.locator("dt").all()) {
      const lines = await word.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
      expect(lines).toBe(1);
    }
  });
  test("hostnames break only after dots at 320 px and 200 % text: list and title (C-10)", async ({ page }) => {
    const long = "build-runner-01.eu-central.example.test";
    await installFixtures(page, (path) => {
      if (path === "/admin/hosts") { const list = fixture(path) as { hosts: Record<string, unknown>[] }; return { ...list, hosts: list.hosts.map((h, i) => (i === 0 ? { ...h, fqdn: long } : h)) }; }
      return undefined;
    });
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto("/admin/hosts");
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    const link = page.getByRole("link", { name: long }).first();
    await expect(link).toBeVisible();
    const unbroken = async (scope: import("@playwright/test").Locator) => scope.locator("[data-host-label]").evaluateAll((els) =>
      els.map((el) => (el.getClientRects().length === 1 ? null : el.textContent)).filter(Boolean));
    // Each label with its dot is one piece: "build-" / "runner-01." would be two rects.
    expect(await unbroken(link)).toEqual([]);
    expect(await link.locator("[data-host-label]").evaluateAll((els) => els.map((el) => el.textContent).join(""))).toBe(long);
    await page.goto("/admin/hosts/1");
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    const title = page.getByRole("heading", { level: 1 });
    await expect(title.locator("[data-host-label]").first()).toBeVisible();
    expect(await unbroken(title)).toEqual([]);
  });
  test("the way back and the skip link are 44 px targets under a coarse pointer", async ({ page }) => {
    await page.goto("/admin/hosts/1");
    const back = page.getByRole("main").getByRole("link", { name: "Back to Hosts" });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute("href", "/admin/hosts");
    const box = (await back.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect((await page.locator("a.skip-link").boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test("Usage by engine wraps its figures without overlap under a coarse pointer", async ({ page }) => {
    await installFixtures(page, (path) => (path === "/admin/accounts" ? { accounts: oneAccountPerEngine() } : undefined));
    await page.goto("/admin/dashboard");
    const rows = page.getByRole("list", { name: "Usage by engine" }).locator("[data-testid=engine-quota][data-engine]");
    await expect(rows.first().locator("dl > div").first()).toBeVisible();
    for (const row of await rows.all()) {
      const boxes = await row.locator("dl > div").evaluateAll((cells) => cells.filter((cell) => cell.getBoundingClientRect().height > 0).map((cell) => {
        const r = cell.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, content: cell.scrollHeight - cell.clientHeight };
      }));
      // No figure's content spills out of it, and no two figures share any area.
      for (const box of boxes) expect(box.content).toBeLessThanOrEqual(1);
      for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
        const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1 && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1;
        expect(overlap).toBe(false);
      }
    }
  });
});

test("Overview: one outage is said once, with one Retry, and the sections make no claims", async ({ page }) => {
  const shell = new Set(["/admin/auth/status", "/admin/theme", "/admin/ws/info", "/admin/setup/status", "/admin/engines/state"]);
  await installFixtures(page);
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    if (!request.headers().accept?.includes("application/json") || request.method() !== "GET" || shell.has(path)) return route.fallback();
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", message: "The database did not answer in time." }) });
  });
  await page.goto("/admin/dashboard");
  const outage = page.getByTestId("overview-outage");
  await expect(outage).toContainText("Could not load the Overview: The database did not answer in time.");
  await expect(page.getByRole("main").getByRole("button", { name: "Retry" })).toHaveCount(1);
  // The cause is named once with one Retry: no second Retry in the rail and no Refresh beside it.
  await expect(page.getByRole("button", { name: /Retry|Refresh/ })).toHaveCount(1);
  await expect(page.getByText("Access check failed")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Usage" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Needs you" })).toHaveCount(0);
  await expect(page.getByTestId("verdict")).toHaveCount(0);
});

test("Overview: a row that did load stays above the one outage", async ({ page }) => {
  const up = new Set(["/admin/auth/status", "/admin/theme", "/admin/ws/info", "/admin/setup/status", "/admin/engines/state", "/admin/insecure-approvals/pending"]);
  await installFixtures(page, (path) => path === "/admin/insecure-approvals/pending"
    ? { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.test", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString() }] }
    : undefined);
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const read = request.method() === "GET" || path.startsWith("/admin/board/op/read/");
    if (!request.headers().accept?.includes("application/json") || !read || up.has(path)) return route.fallback();
    return route.fulfill({ status: 500, json: { status: "error", message: "The database did not answer in time." } });
  });
  await page.goto("/admin/dashboard");
  const outage = page.getByTestId("overview-outage");
  await expect(outage).toContainText("Could not load the Overview: The database did not answer in time.");
  const list = page.getByRole("list", { name: "Needs you" });
  await expect(list.getByRole("button", { name: "Allow for 8 hours" })).toBeVisible();
  expect((await list.boundingBox())!.y).toBeLessThan((await outage.boundingBox())!.y);
  // The cause is not said again above the block or below it.
  await expect(page.getByTestId("needs-you-failed")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Retry|Refresh/ })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Usage" })).toHaveCount(0);
});

test("Overview: every read refused for one capability says No access once under the title", async ({ page }) => {
  const shell = new Set(["/admin/auth/status", "/admin/theme", "/admin/ws/info", "/admin/setup/status", "/admin/engines/state"]);
  await installFixtures(page);
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    // Board reads are POSTs to /admin/board/op/read/…: refused alike.
    const read = request.method() === "GET" || path.startsWith("/admin/board/op/read/");
    if (!request.headers().accept?.includes("application/json") || !read || shell.has(path)) return route.fallback();
    return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Forbidden", required_capability: "settings.read" }) });
  });
  await page.goto("/admin/dashboard");
  const main = page.getByRole("main");
  await expect(page.getByTestId("overview-denied")).toContainText("You need the settings.read capability.");
  await expect(main.getByText("settings.read")).toHaveCount(1);
  await expect(main.getByText("No access", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /Retry|Refresh/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Usage" })).toHaveCount(0);
});

test("rail: a refused access-request read is muted No access without Retry; a failed one keeps Retry off the Overview", async ({ page }) => {
  let status = 403;
  await installFixtures(page);
  await page.route("**/admin/insecure-approvals/pending", async (route) => {
    if (!route.request().headers().accept?.includes("application/json")) return route.fallback();
    return route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ status: "error", message: status === 403 ? "Forbidden" : "The database did not answer in time.", required_capability: "hosts.read" }) });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/hosts");
  // The status lines exist twice, at the foot of the sidebar and above the phone's tab bar; one of them shows.
  const denied = page.getByTestId("access-alert-denied").filter({ visible: true });
  await expect(denied).toHaveText("Access requests: no access");
  await expect(denied).toHaveClass(/text-muted-foreground/);
  await expect(page.getByText("Access check failed")).toHaveCount(0);
  await expect(page.getByRole("complementary").or(page.getByRole("navigation")).getByRole("button", { name: /Retry/ })).toHaveCount(0);
  status = 500;
  await page.reload();
  await expect(page.getByRole("button", { name: /Access check failed/ })).toBeVisible();
  // On the Overview Needs you names the failed check with its own Retry; the rail does not repeat it.
  await page.goto("/admin/dashboard");
  await expect(page.getByTestId("needs-you-failed")).toContainText("access requests");
  await expect(page.getByText("Access check failed")).toHaveCount(0);
  await expect(page.getByTestId("access-alert-denied")).toHaveCount(0);
});

test("Overview: a failed accounts read is named once under Usage", async ({ page }) => {
  await installFixtures(page);
  await page.route("**/admin/accounts", async (route) => {
    if (!route.request().headers().accept?.includes("application/json")) return route.fallback();
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", message: "The database did not answer in time." }) });
  });
  await page.goto("/admin/dashboard");
  const quota = page.locator("#usage");
  await expect(quota.getByText(/Could not load provider accounts/)).toBeVisible();
  await expect(quota.getByText(/The database did not answer in time/)).toHaveCount(1);
  await expect(quota.getByRole("button", { name: /Retry/ })).toHaveCount(1);
  // The strip says "—" and does not name the failure a second time.
  await expect(page.getByTestId("fleet-problem-accounts")).toHaveCount(0);
});

test("Overview says calmly when nothing needs you", async ({ page }) => {
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Needs you", level: 2 })).toBeVisible();
  await expect(page.getByText("Nothing needs you right now.", { exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Needs you" })).toHaveCount(0);
  // The verdict sentence leaves the calm lead out, and hosts and agents are the Fleet figures' (both 2026-12-16):
  // with nothing to say about quota either there is no sentence at all. Then the shared order: Needs you, quota, activity. No tabs.
  await expect(page.getByTestId("verdict-lead")).toHaveCount(0);
  await expect(page.getByTestId("verdict")).toHaveCount(0);
  await expect(page.getByTestId("health-hosts").getByTestId("figure")).toBeVisible();
  const needsYou = await page.getByRole("heading", { name: "Needs you", level: 2 }).boundingBox();
  const quota = await page.getByRole("heading", { name: "Usage", level: 2 }).boundingBox();
  const fleet = await page.getByTestId("fleet-health").boundingBox();
  expect(needsYou!.y).toBeLessThan(quota!.y);
  expect(quota!.y).toBeLessThan(fleet!.y);
  await expect(page.getByRole("tablist")).toHaveCount(0);
});

test("Overview lists what needs you, counted like the owning pages and linked to them", async ({ page }) => {
  const soon = new Date(Date.now() + 600_000).toISOString();
  const bankedEnd = new Date(Date.now() + 8 * 86_400_000 + 12.5 * 3_600_000).toISOString();
  const sessions = fixture("/admin/agent-sessions") as { sessions: Record<string, unknown>[] };
  // The count follows the server's S5 needs_operator on a listed (live) agent, not the prompt itself.
  const asking = { ...sessions.sessions[0], liveness: "live", read_only: false,
    pending_prompt: { id: "p1", version: 1, question: "Merge now?", options: [], created_at: new Date().toISOString() },
    needs_operator: { kind: "question", since: new Date().toISOString(), summary: "Merge now?", prompt_id: "p1", prompt_version: 1, answer_mode: "both", choices: [] } };
  const account = (id: number, engine: string, patch: Record<string, unknown>) => ({
    id, engine, label: `${engine}-${id}`, state: "enabled", verification_state: "verified", verification_reason: null, refresh_state: "idle",
    verification_checked_at: null, generation: 1, sessions: [],
    usage: { fetched_at: null, stale: false, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: null }, ...patch,
  });
  await installFixtures(page, (path) => {
    if (path === "/admin/insecure-approvals/pending") {
      return { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.test", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: soon }] };
    }
    if (path === "/admin/hosts/insecure") {
      return { count: 1, active: 1, domains: [], domains_active: 0, fleet_window: { open: false, until: null, opened_at: null },
        hosts: [{ id: 2, fqdn: "build-02.example.test", active: true, insecure_enabled_until: soon, secure: false }] };
    }
    if (path === "/admin/agent-sessions") return { ...sessions, sessions: [asking] };
    if (path === "/admin/runner") return { runner: { configured: true, ready: true, url: "http://runner", detail: "", engines: { codex: { state: "fail" }, claude: { state: "ok" } } } };
    if (path === "/admin/accounts") {
      return { accounts: [
        account(1, "codex", { refresh_state: "login_required" }),
        account(2, "claude", { usage: { fetched_at: null, stale: false, short_used_percent: 92, short_resets_at: null, weekly_used_percent: 40, weekly_resets_at: new Date(Date.now() + 20 * 3600_000).toISOString() } }),
        account(3, "claude", { sessions: [{ id: "s1", host_id: 2, expires_at: "2099-01-01T00:00:00Z" }], usage: { fetched_at: null, stale: false, short_used_percent: 10, short_resets_at: null, weekly_used_percent: 10, weekly_resets_at: new Date(Date.now() + 70 * 3600_000).toISOString() },
          // One banked reset ends in 8 d 12 h (inside the 10-day window), one in 40 days (not listed).
          banked_resets: { checked_at: new Date().toISOString(), eligible_at: null, source: "host", eligible: true, ineligible_reason: null, cooldown_until: null, available: 2, usable: 2, used: 0, next_expiry_at: bankedEnd, likely_new_grant: null,
            grants: [
              { grant_key: "a".repeat(64), label: "One full limit reset", kind: "weekly", state: "usable", resets_total: 1, resets_left: 1, starts_at: null, ends_at: bankedEnd, clears: ["seven_day"], percent_used: {}, paused: false, usable_now: true, use_requires_limit: false, unavailable_reason: null, advice: { state: "hold", from: null, until: null, gain_hours: null, text: "Keep" } },
              { grant_key: "b".repeat(64), label: "One full limit reset", kind: "weekly", state: "usable", resets_total: 1, resets_left: 1, starts_at: null, ends_at: new Date(Date.now() + 40 * 86_400_000).toISOString(), clears: ["seven_day"], percent_used: {}, paused: false, usable_now: true, use_requires_limit: false, unavailable_reason: null, advice: { state: "use_now", from: null, until: null, gain_hours: null, text: "Use now" } },
            ] } }),
        // Grok's only account is at 95 %: full, but it waits on its reset, not on the operator.
        account(4, "grok", { usage: { fetched_at: null, stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null,
          current_window: { used_percent: 95, period: "weekly", starts_at: null, resets_at: new Date(Date.now() + 30 * 3600_000).toISOString(), shared: true } } }),
      ] };
    }
    // Unclaimed feedback is on its own entry in the sidebar and its page, not in Needs you.
    if (path === "/admin/feedback/summary") return { open: 3, in_progress: 1, blocked: 0 };
    // The server's pace for this pool: claude-2 and claude-3 lose 4 and 48 points at their resets.
    if (path === "/admin/accounts/pace") return { computed_at: "2026-11-28T12:00:00.000Z", engines: { claude: paceExample("room", { labels: { Private: "claude-1", Cod: "claude-2", Bay: "claude-3" } }) } };
  });
  await page.goto("/admin/dashboard");
  const list = page.getByRole("list", { name: "Needs you" });
  await expect(list.getByRole("link")).toHaveCount(4);
  const rows = await list.getByRole("link").evaluateAll((links) =>
    links.map((link) => [link.textContent?.replace(/\s+/g, " ").trim(), link.getAttribute("href")]));
  expect(rows).toEqual([
    // The only request is answered in place; its name still links to the access panel.
    ["build-01.example.test is asking for access", "/admin/hosts?insecure=1"],
    ["1 agent needs you", "/admin/agents"],
    // build-02's open access closes by itself: plain status on Hosts, not a row (C1).
    // An engine's failed credential check is its account's sign-in problem, listed once below (D-9).
    // Only the broken login waits on the operator: neither claude-2 at 92 % nor Grok's one account at 95 % is listed.
    ["1 account sign-in needs attention", "/admin/accounts?login=1"], // its login needs renewal
    // Only the server's advice counts (D-11): the reset ending in 8 days is advised to keep, the later one to use now.
    ["1 banked reset is worth using now", "/admin/accounts?engine=claude"],
  ]);
  await expect(list).not.toContainText("near quota");
  await expect(list).not.toContainText("feedback");
  await expect(list).not.toContainText(/open access/i);
  // One icon per tone (VRD-1, tone-icons.ts): "!" on what waits, "×" on a failure, never a third shape.
  await expect(list.locator(":scope > li").filter({ has: page.locator("svg[data-glyph]") })).toHaveCount(4);
  for (const item of await list.locator(":scope > li").all()) {
    const tone = await item.evaluate((li) => (li.matches("[data-tone]") ? li : li.querySelector("[data-tone]"))?.getAttribute("data-tone") ?? null);
    await expect(item.locator("svg[data-glyph]")).toHaveAttribute("data-glyph", tone === "danger" ? "cross" : tone === "info" ? "info" : "warning");
  }
  await expect(list.locator("svg.lucide-triangle-alert")).toHaveCount(0);
  // Near quota stays where quota is read: Grok's row says so in words. Its one account at 95 % lasts
  // until the reset, so the words are muted and the bars keep the calm colour (quota_colour, P1-1).
  const grokQuota = page.getByRole("list", { name: "Usage by engine" }).locator('[data-testid=engine-quota][data-engine="grok"]');
  await expect(grokQuota).toContainText("Near quota");
  await expect(grokQuota.getByTestId("engine-quota-words")).toHaveAttribute("data-warns", "false");
  await expect(grokQuota.getByTestId("engine-quota-words")).toHaveClass(/text-muted-foreground/);
  // The review's defect was the colour: Grok's bars stay primary, never warning or destructive.
  await expect(grokQuota.locator(".bg-destructive, .bg-warning")).toHaveCount(0);
  await expect(grokQuota.locator(".bg-primary").first()).toBeVisible();
  // An engine with no account has no pace to judge: Kimi says "No account" and no pace verdict (P2-7).
  const kimiQuota = page.getByRole("list", { name: "Usage by engine" }).locator('[data-testid=engine-quota][data-engine="kimi"]');
  await expect(kimiQuota.getByTestId("engine-accounts")).toHaveText("No account");
  await expect(kimiQuota.getByTestId("engine-pace")).toHaveCount(0);
  // The verdict does not raise it either: no quota part takes the warning tone.
  for (const part of await page.getByTestId("verdict").getByTestId("verdict-part").all()) {
    if (/Grok/.test(await part.innerText())) await expect(part).toHaveAttribute("data-tone", "muted");
  }
  // The Fleet bar counts the same live agent as waiting for you, in the warning colour (one rule, agents/inbox.ts).
  const waiting = page.getByTestId("agents-bar").locator('li[data-part="needs-you"]');
  await expect(waiting).toHaveText(/^\s*1\s+needs you$/);
  await expect(waiting).toHaveClass(/text-warning/);
  // The rail's Agents hub counts the same agent as the Overview row (one rule, agents/inbox.ts).
  const rail = page.getByRole("navigation", { name: "Primary navigation" });
  await expect(rail.getByTestId("agents-nav-badge")).toHaveText("1");
  await expect(rail.getByRole("link", { name: /^Agents \(1 agent needs you\)$/ })).toBeVisible();
  // The phone tab bar carries the same count on the Agents tab.
  await page.setViewportSize({ width: 390, height: 844 });
  const tabs = page.getByRole("navigation", { name: "Mobile primary navigation" });
  await expect(tabs.getByTestId("agents-tab-badge")).toHaveText("1");
  await expect(tabs.getByRole("link", { name: /^Agents \(1 agent needs you\)$/ })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  // The verdict sentence counts what the list counts; the quota table judges Claude as one pool.
  // One per row: the request, the agent, the sign-in and the banked reset (an engine's failed check is the sign-in, D-9).
  await expect(page.getByTestId("verdict-lead")).toHaveText("4 things need you");
  const claude = page.getByRole("list", { name: "Usage by engine" }).locator('[data-testid=engine-quota][data-engine="claude"]');
  await expect(claude.getByTestId("engine-accounts")).toHaveText("2 accounts · 1 session");
  await expect(claude.getByTestId("engine-logins")).toContainText("2 of 2 OK");
  // The pool is drawn as one meter per window, the mean of its accounts, and names the one the mean hides.
  await expect(claude.getByRole("meter", { name: "Claude 5-hour" })).toHaveAttribute("aria-valuenow", "51");
  await expect(claude.getByRole("meter", { name: "Claude Weekly" })).toHaveAttribute("aria-valuenow", "25");
  await expect(claude.getByTestId("engine-short").getByTestId("usage-coverage").locator(":scope > span")).toHaveText(["average of 2", "highest 92% (claude-2)"]);
  await expect(claude.getByTestId("engine-long").getByTestId("usage-coverage").locator(":scope > span")).toHaveText(["average of 2", "highest 40% (claude-2)"]);
  // claude-2 is at 92 %, but claude-3 has headroom: the bars stay calm and nothing says near quota.
  await expect(claude).not.toContainText("Near quota");
  await expect(claude).not.toContainText("No account has room");
  // The next reset names the account that gets capacity back first, in precise relative time.
  await expect(claude.getByTestId("engine-reset")).toContainText(/in (19 h \d+ min|20 h)/);
  await expect(claude.getByTestId("reset-account")).toHaveText("claude-2 only");
  // The server's verdict in words, with what follows it in its headline; the waste per account lives on Accounts.
  await expect(claude.getByTestId("engine-pace")).toContainText("Room to spare");
  await expect(claude.getByTestId("engine-pace")).toContainText("52% of one account will go unused");
  await expect(claude.getByTestId("engine-pace").getByRole("link")).toHaveAttribute("href", "/admin/accounts?engine=claude#pace-claude");
  // The broken Codex login is the row's one badge.
  const codex = page.getByRole("list", { name: "Usage by engine" }).locator('[data-testid=engine-quota][data-engine="codex"]');
  await expect(codex.getByTestId("engine-logins")).toContainText("1 sign-in needs attention");
  await expect(page.getByRole("list", { name: "Needs you" })).toContainText("1 account sign-in needs attention");
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
  // On the Overview the Needs you row answers the request: no triage box opens over it (C-4).
  await expect(list.getByRole("group", { name: "Answer the access request from build-01.example.test" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(list.getByRole("group", { name: "Answer the access request from build-01.example.test" }).getByRole("button")).toHaveText(["Allow for 8 hours", "Deny access"]);
  // The navigation counts it on Hosts, as Agents and Projects count what waits there; open access is not repeated.
  await expect(page.getByTestId("hosts-nav-badge")).toHaveText("1");
  await expect(page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: /^Hosts/ })).toHaveAccessibleName("Hosts (1 host is asking for access)");
  await expect(page.getByTestId("shell-fleet-access")).toHaveCount(0);
  await list.getByRole("link", { name: /is asking for access/ }).click();
  await expect(page.getByRole("dialog", { name: "Host access" })).toBeVisible();
});

test("Overview Refresh re-reads everything the page shows while live updates are off", async ({ page }) => {
  // Live updates are off in these fixtures (`ws/info` disabled): Refresh is the only way the page gets current (OVERVIEW-15).
  const reads = new Map<string, number>();
  await installFixtures(page, (path) => { reads.set(path, (reads.get(path) ?? 0) + 1); return undefined; });
  await page.goto("/admin/dashboard");
  // Needs you (access requests, agents, stopped sessions, app keys, fresh starts, wake-ups, project questions), the notices (setup status) and the sections.
  const paths = ["/admin/insecure-approvals/pending", "/admin/agent-sessions", "/admin/quota-stops", "/admin/openai/keys", "/admin/claude/keys", "/admin/grok/keys", "/admin/kimi/keys", "/admin/agent-messaging/state", "/admin/schedules", "/admin/board/op/read/inbox_get", "/admin/setup/status", "/admin/overview", "/admin/accounts", "/admin/runner"];
  await expect.poll(() => paths.filter((path) => !reads.get(path))).toEqual([]);
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await expect(refresh).toBeEnabled();
  // How old the page is belongs to the control that makes it new: its tooltip says so.
  await refresh.hover();
  await expect(page.getByRole("tooltip")).toContainText(/^Updated /);
  const before = new Map(paths.map((path) => [path, reads.get(path)!]));
  await refresh.click();
  await expect.poll(() => paths.filter((path) => reads.get(path)! <= before.get(path)!)).toEqual([]);
});

test("the access box answers no stray key; its key hint shows only while the keys work", async ({ page }) => {
  const soon = new Date(Date.now() + 240_000).toISOString();
  await installFixtures(page, (path) => path === "/admin/insecure-approvals/pending"
    ? { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.test", request_ip: "203.0.113.9", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: soon }] }
    : undefined);
  // The box opens by itself on every page except the Overview, where Needs you answers in place (C-4).
  await page.goto("/admin/hosts");
  const dialog = page.getByRole("dialog", { name: "A host is asking for access" });
  await expect(dialog).toBeVisible();
  // Nobody asked for the box: the focus is on it and not on a button, and the answers wake up after a beat.
  const answer = dialog.getByRole("group", { name: "Answer the access request from build-01.example.test" });
  await expect(dialog).toBeFocused();
  await expect(answer.getByRole("button", { name: "Allow for 8 hours" })).toBeEnabled();
  await expect(answer.getByRole("button")).toHaveText(["Allow for 8 hours", "Deny access", "Allow *.example.test for 8 hours…"]);
  await expect(dialog.getByTestId("access-keys-hint")).toHaveText("Enter allow D deny");
  // The deadline is labelled and counts from the request's own timestamps, never a fixed 5 minutes (P2-1).
  await expect(dialog).toContainText(/Auto-denies in [34] min/);
  await expect(dialog).toContainText("Allowing lets a host fetch the fleet's sign-ins for 8 hours.");
  // On Copy the keys keep Copy's meaning, so no hint.
  await dialog.getByRole("button", { name: "Copy name build-01.example.test" }).focus();
  await expect(dialog.getByTestId("access-keys-hint")).toHaveCount(0);
  // On Deny, Enter denies.
  await dialog.getByRole("button", { name: "Deny access" }).focus();
  await expect(dialog.getByTestId("access-keys-hint")).toHaveText("Enter deny");
  // Everything else about access is one step away, in the sheet every access link opens.
  await dialog.getByRole("button", { name: "Host access…" }).click();
  await expect(page.getByRole("dialog", { name: "Host access" })).toContainText("build-01.example.test");
});

test("a request that arrives while the operator writes is not answered by what they type", async ({ page }) => {
  let requests: Record<string, unknown>[] = [];
  const answers: string[] = [];
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/approvals-ws", (ws) => { ownerStream(ws); emit = (data) => ws.send(data); });
  await installFixtures(page, (path) => {
    if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/approvals-ws" };
    if (path === "/admin/insecure-approvals/pending") return { requests };
    if (/\/admin\/insecure-approvals\/\d+\/(approve|deny)$/.test(path)) { answers.push(path); return {}; }
  });
  await page.goto("/admin/hosts");
  await expect.poll(() => emit !== undefined).toBe(true);
  const search = page.getByRole("textbox", { name: "Search hosts" });
  await search.pressSequentially("build");
  requests = [{ id: 7, host_id: 1, fqdn: "build-01.example.test", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 240_000).toISOString() }];
  emit!(JSON.stringify({ type: "insecure.requested", payload: {}, ts: new Date().toISOString() }));
  const dialog = page.getByRole("dialog", { name: "A host is asking for access" });
  await expect(dialog).toBeFocused();
  // Keys that were on their way to the page land on the box: they answer nothing, at once or after its beat.
  for (const key of ["Enter", "Space", "d"]) await page.keyboard.press(key);
  const allow = dialog.getByRole("button", { name: "Allow for 8 hours" });
  await expect(allow).toBeEnabled();
  for (const key of ["Enter", "Space", "d"]) await page.keyboard.press(key);
  await expect(dialog.getByTestId("access-keys-hint")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  expect(answers).toEqual([]);
  // Turning to the box makes it an answer again.
  await allow.click();
  await expect.poll(() => answers).toEqual(["/admin/insecure-approvals/7/approve"]);
});

test("the keys of the access box wait again when another request takes its place", async ({ page }) => {
  const request = (id: number, fqdn: string) => ({ id, host_id: id, fqdn, status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 240_000).toISOString() });
  let requests = [request(7, "build-01.example.test"), request(8, "build-02.example.test")];
  const answers: string[] = [];
  await installFixtures(page, (path) => {
    if (path === "/admin/insecure-approvals/pending") return { requests };
    const answered = /\/admin\/insecure-approvals\/(\d+)\/(approve|deny)$/.exec(path);
    if (answered) { answers.push(path); requests = requests.filter((row) => row.id !== Number(answered[1])); return {}; }
  });
  await page.goto("/admin/hosts");
  const dialog = page.getByRole("dialog", { name: /asking for access/ });
  const first = dialog.getByRole("group", { name: "Answer the access request from build-01.example.test" }).getByRole("button", { name: "Allow for 8 hours" });
  await expect(first).toBeEnabled();
  await expect(dialog.getByTestId("access-keys-hint")).toHaveCount(0);
  await first.click();
  // Only the other host is left: Enter, still on its way, does not allow it unread.
  await expect(page.getByRole("dialog", { name: "A host is asking for access" })).toBeVisible();
  await page.getByRole("heading", { name: "A host is asking for access" }).click();
  await page.keyboard.press("Enter");
  expect(answers).toEqual(["/admin/insecure-approvals/7/approve"]);
  await expect(dialog.getByTestId("access-keys-hint")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect.poll(() => answers).toEqual(["/admin/insecure-approvals/7/approve", "/admin/insecure-approvals/8/approve"]);
});

test("a key pressed on the page just before the access box opens keeps its shortcuts off", async ({ page }) => {
  let requests: Record<string, unknown>[] = [];
  const answers: string[] = [];
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/approvals-ws", (ws) => { ownerStream(ws); emit = (data) => ws.send(data); });
  await installFixtures(page, (path) => {
    if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/approvals-ws" };
    if (path === "/admin/insecure-approvals/pending") return { requests };
    if (/\/admin\/insecure-approvals\/\d+\/(approve|deny)$/.test(path)) { answers.push(path); return {}; }
  });
  await page.goto("/admin/hosts");
  await expect.poll(() => emit !== undefined).toBe(true);
  // Nobody writes, but a hand is on the keyboard: it scrolls the list.
  await page.keyboard.press("ArrowDown");
  requests = [{ id: 7, host_id: 1, fqdn: "build-01.example.test", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 240_000).toISOString() }];
  emit!(JSON.stringify({ type: "insecure.requested", payload: {}, ts: new Date().toISOString() }));
  const dialog = page.getByRole("dialog", { name: "A host is asking for access" });
  const allow = dialog.getByRole("button", { name: "Allow for 8 hours" });
  await expect(allow).toBeEnabled();
  for (const key of ["Enter", "d"]) await page.keyboard.press(key);
  await expect(dialog.getByTestId("access-keys-hint")).toHaveCount(0);
  expect(answers).toEqual([]);
  // Touching the box says that the next key is for it.
  await dialog.getByRole("heading", { name: "A host is asking for access" }).click();
  await expect(dialog.getByTestId("access-keys-hint")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect.poll(() => answers).toEqual(["/admin/insecure-approvals/7/approve"]);
});

test("Overview answers the only access request and the only short question in place", async ({ page }) => {
  const soon = new Date(Date.now() + 600_000).toISOString();
  const sessions = fixture("/admin/agent-sessions") as { sessions: Record<string, unknown>[] };
  let requests = [{ id: 7, host_id: 1, fqdn: "build-01.example.test", request_ip: "203.0.113.9", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: soon }];
  const asking = { ...sessions.sessions[0], liveness: "live", read_only: false, presence: "listening", relay_ready: true,
    pending_prompt: { id: "p1", version: 3, question: "Merge now?", options: [], choices: [{ label: "Merge", value: "merge" }, { label: "Wait", value: "wait" }], answer_mode: "buttons", created_at: new Date().toISOString() },
    needs_operator: { kind: "question", since: new Date().toISOString(), summary: "Merge now?", prompt_id: "p1", prompt_version: 3, answer_mode: "buttons", choices: ["Merge", "Wait"] } };
  await installFixtures(page, (path) => {
    if (path === "/admin/insecure-approvals/pending") return { requests };
    if (path === "/admin/agent-sessions") return { ...sessions, sessions: [asking] };
    return undefined;
  });
  const approved: string[] = [];
  await page.route("**/admin/insecure-approvals/7/approve", async (route) => {
    approved.push(route.request().postData() ?? "");
    requests = [];
    await route.fulfill({ json: { status: "ok" } });
  });
  const answered: unknown[] = [];
  await page.route("**/admin/agent-sessions/*/prompts/p1/answer", async (route) => {
    answered.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { status: "error", code: "prompt_version_conflict", message: "The question changed" } });
  });
  await page.goto("/admin/dashboard");
  const list = page.getByRole("list", { name: "Needs you" });
  await expect(list).toBeVisible();
  // No automatic access box over the Overview: the row is the one place to answer (C-4).
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const access = list.getByRole("group", { name: "Answer the access request from build-01.example.test" });
  await expect(list).toContainText("from 203.0.113.9");
  await access.getByRole("button", { name: "Allow for 8 hours" }).click();
  await expect.poll(() => approved.length).toBe(1);
  // The one access default, the contract's 480 minutes, sent explicitly (P1-10).
  expect(JSON.parse(approved[0]!)).toMatchObject({ duration_minutes: 480 });
  await expect(access).toHaveCount(0);
  // The question's choices sit under the whole question; a refusal stays beside the row (INT-5).
  const answer = list.getByRole("group", { name: /^Answer / });
  await expect(answer.getByRole("button")).toHaveText(["Merge", "Wait"]);
  await answer.getByRole("button", { name: "Merge", exact: true }).click();
  await expect.poll(() => answered.length).toBe(1);
  expect(answered[0]).toMatchObject({ answer: "merge", version: 3, metadata: { choice_value: "merge" } });
  await expect(list.getByRole("alert")).toContainText("Not sent");
  // The refusal carries its tone's glyph (tone-icons.ts): × for a refusal (C-8).
  await expect(list.getByRole("alert").locator("svg[data-glyph]")).toHaveAttribute("data-glyph", "cross");
});

test("Overview: the Deny question stays with the host it was asked about, and a refusal stays in it", async ({ page }) => {
  const asking = (id: number, fqdn: string) => ({ id, host_id: id, fqdn, request_ip: "203.0.113.9", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString() });
  let requests = [asking(7, "build-01.example.test")];
  await installFixtures(page, (path) => (path === "/admin/insecure-approvals/pending" ? { requests } : undefined));
  const emit = await installOwnerUpdates(page);
  const denied: string[] = [];
  let answered = true;
  await page.route("**/admin/insecure-approvals/*/deny", async (route) => {
    denied.push(new URL(route.request().url()).pathname);
    if (answered) return route.fulfill({ status: 409, json: { status: "error", message: "Request already resolved" } });
    requests = [];
    return route.fulfill({ json: { status: "ok" } });
  });
  await page.goto("/admin/dashboard");
  await page.getByRole("button", { name: "Deny access", exact: true }).click();
  const question = page.getByRole("dialog", { name: "Deny build-01.example.test?" });
  await expect(question).toBeVisible();
  // Somebody else answers that host meanwhile, and another one asks: the row goes on, the question does not.
  requests = [asking(8, "build-02.example.test")];
  await emit("insecure.requested");
  await expect(page.locator("main").getByText("build-02.example.test", { exact: true })).toBeVisible();
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Deny access" }).click();
  await expect(question.getByRole("alert")).toHaveText("Request already resolved");
  expect(denied).toEqual(["/admin/insecure-approvals/7/deny"]);
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Asked about the other host, it carries no old refusal, and its answer goes to that host.
  answered = false;
  await page.getByRole("button", { name: "Deny access", exact: true }).click();
  const next = page.getByRole("dialog", { name: "Deny build-02.example.test?" });
  await expect(next).toBeVisible();
  await expect(next.getByRole("alert")).toHaveCount(0);
  await next.getByRole("button", { name: "Deny access" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(denied.at(-1)).toBe("/admin/insecure-approvals/8/deny");
});

test("Overview says who asks the one project question and takes the answer in its row; of several it names the newest", async ({ page }) => {
  const [first] = boardData().inbox_get.open_for_me as [{ question: Record<string, unknown> }];
  const newest = { ...first, question: { ...first.question, id: "q0000000-0000-4000-8000-000000000009", author_id: "agent:2b8f4c71-9e05-4a6d-8c2e-5d1a7f3b9c22", body_preview: "Merge the **cutover** branch today?" } };
  let open = [first, newest];
  await installFixtures(page, (path) => path === "/admin/board/op/read/inbox_get"
    ? { counts: { open_for_me: open.length, decisions_for_me: 0, waiting_for_you: open.length, new_answers: 0 }, open_for_me: open, decisions_for_me: [], new_answers: [], asked_by_me: [] }
    : undefined);
  const emit = await installOwnerUpdates(page);
  const replies: Record<string, unknown>[] = [];
  let busy = true;
  await page.route("**/admin/board/op/participate/question_reply", async (route) => {
    replies.push(route.request().postDataJSON() as Record<string, unknown>);
    if (busy) return route.fulfill({ status: 503, json: { status: "error", code: "overloaded", message: "The server is busy." } });
    open = [];
    return route.fulfill({ json: { result: {}, replayed: false, dry_run: false, request_id: "fixture-request" } });
  });
  await page.goto("/admin/dashboard");
  const list = page.getByRole("list", { name: "Needs you" });
  await expect(list.getByRole("link")).toHaveText("2 questions wait for your answer");
  await expect(list.getByText("Newest from Kasimir: Merge the cutover branch today?", { exact: true })).toBeVisible();
  await expect(list.getByRole("button")).toHaveCount(0);

  open = [first];
  await emit("project.changed");
  await expect(list.getByRole("link", { name: "Vivien asks", exact: true })).toHaveAttribute("href", "/admin/project-questions");
  await expect(list).toContainText("Rotate now, or wait for the Monday window?");
  const answer = list.getByRole("group", { name: "Answer Vivien" });
  // The one its author recommends stands first.
  await expect(answer.getByRole("button")).toHaveText(["Rotate now recommended", "Wait for Monday"]);
  await answer.getByRole("button", { name: /^Rotate now/ }).click();
  await expect(list.getByRole("alert")).toContainText("Try again: it is not sent twice.");
  busy = false;
  await answer.getByRole("button", { name: /^Rotate now/ }).click();
  // The last row leaves, and the sentence takes its place.
  await expect(page.getByText("Nothing needs you right now.", { exact: true })).toBeVisible();
  await expect(list).toHaveCount(0);
  expect(replies).toHaveLength(2);
  expect(replies[0]).toMatchObject({ question_id: "q0000000-0000-4000-8000-000000000001", choice_id: "now" });
  expect(replies[1]!.request_id).toBe(replies[0]!.request_id);
});

test("Overview shows each engine's quota pace, links to Accounts, counts Too hot in the lead and keeps it out of the Needs you rows (C-16)", async ({ page }, info) => {
  test.setTimeout(90_000);
  const engines = {
    codex: paceExample("hot", { engine: "codex" }),
    claude: paceExample("room"),
    // Counted accounts but no rate yet: the verdict says usage is unavailable.
    grok: { ...paceExample("on_course", { engine: "grok" }), verdict: "unknown", raw_verdict: "unknown", band: null, demand: { per_hour: null, basis: null, recent_per_hour: null, active_sessions: 0, per_agent_per_hour: null },
      text: { headline: "Usage unavailable", sentence: "Usage unavailable: no usage rate yet.", line: "Usage unavailable: no usage rate yet", statusline: "pool ?", right_now: "5 h: no counted account." } },
    kimi: paceExample("on_course", { engine: "kimi" }),
  };
  // Each engine has an account: an engine without one shows no pace (P2-7).
  await installFixtures(page, (path) => path === "/admin/accounts/pace" ? { computed_at: "2026-11-28T12:00:00.000Z", engines }
    : path === "/admin/accounts" ? { accounts: oneAccountPerEngine() } : undefined);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const pace = (engine: string) => page.getByRole("list", { name: "Usage by engine" }).locator(`[data-testid=engine-quota][data-engine="${engine}"]`).getByTestId("engine-pace");
  for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [390, "light"], [390, "dark"], [320, "light"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/admin/dashboard");
    const section = page.locator("section#usage");
    await expect(section.getByRole("heading", { name: "Usage", level: 2 })).toBeVisible({ timeout: 15_000 });
    // The verdict in words (VIS-4) and what the server's headline adds to it.
    await expect(pace("codex")).toContainText("Too hot");
    await expect(pace("codex")).toContainText("all accounts full in 2 d 17 h");
    // Too hot carries its action (D-17).
    await expect(pace("codex").getByTestId("engine-pace-action")).toHaveText("Run about 1-2 fewer agents.");
    await expect(pace("claude")).toContainText("Room to spare");
    await expect(pace("grok")).toContainText("Usage unavailable");
    await expect(pace("kimi")).toContainText("On course");
    await expect(pace("claude").getByRole("link")).toHaveAttribute("href", "/admin/accounts?engine=claude#pace-claude");
    // A Too hot pace is never a Needs you row, but it carries an action (D-17): the lead counts it once
    // and the empty list names it instead of claiming that nothing needs you (C-16), also on a phone,
    // where the verdict keeps only its lead.
    await expect(page.getByTestId("verdict-lead")).toHaveText("1 thing needs you");
    await expect(page.getByTestId("needs-you-pace")).toContainText("Codex's pace runs too hot");
    await expect(page.getByTestId("needs-you-pace").getByRole("link", { name: "Usage" })).toHaveAttribute("href", "#usage");
    await expect(page.getByText("Nothing needs you", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Needs you" })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => {
      const main = document.querySelector("main")!;
      return main.scrollWidth <= main.clientWidth && document.documentElement.scrollWidth <= innerWidth;
    })).toBe(true);
    await expectNoSeriousAxeFindings(page);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`dashboard-pace-${width}-${scheme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await pace("claude").getByRole("link").click();
  await expect(page).toHaveURL(/\/admin\/accounts\?engine=claude#pace-claude$/);
  await expect(page.locator("#pace-claude")).toBeInViewport();
  expect(errors).toEqual([]);
});

test("Overview: a near-quota engine on course explains it once; a stale pace is a polite muted note with Retry", async ({ page }) => {
  let fail = false;
  const near = oneAccountPerEngine(["claude"]).map((account) => ({ ...account, usage: { fetched_at: new Date().toISOString(), stale: false, short_used_percent: 20, short_resets_at: new Date(Date.now() + 3_600_000).toISOString(), weekly_used_percent: 96, weekly_resets_at: new Date(Date.now() + 86_400_000).toISOString() } }));
  await page.route("**/admin/accounts", (route) => route.fulfill({ json: { accounts: near } }));
  await page.route("**/admin/accounts/pace", (route) => fail
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Pace cache unavailable" }) })
    : route.fulfill({ contentType: "application/json", body: JSON.stringify({ computed_at: "2026-11-28T12:00:00.000Z", engines: { claude: paceExample("on_course", { engine: "claude" }) } }) }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/dashboard");
  const section = page.locator("section#usage");
  const row = section.locator('[data-testid=engine-quota][data-engine="claude"]');
  await expect(row.getByTestId("engine-pace")).toContainText("On course", { timeout: 15_000 });
  // The fact by the bars ("Near quota") and one explanation under the pace, never a third line (C-4).
  await expect(row.getByTestId("engine-quota-words")).toHaveText("Near quota");
  await expect(row.getByTestId("pace-explains")).toHaveText("Resets before it runs out");
  await expect(row).not.toContainText(/Near the limit|lasts until the reset/);
  // A failed refresh keeps the last result: polite and muted with Retry, never an alert (C-8).
  fail = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const stale = section.getByTestId("pace-stale");
  await expect(stale).toBeVisible({ timeout: 10_000 });
  await expect(stale).toHaveAttribute("role", "status");
  await expect(stale).toHaveClass(/text-muted-foreground/);
  await expect(stale.locator("svg[data-glyph]")).toHaveAttribute("data-glyph", "info");
  await expect(section.getByRole("alert")).toHaveCount(0);
  fail = false;
  await stale.getByRole("button", { name: "Retry quota pace" }).click();
  await expect(stale).toHaveCount(0);
});

test("Overview Fleet strip: a figure whose refresh failed keeps its last value under a muted note, not an alert (C-8)", async ({ page }) => {
  let fail = false;
  await installFixtures(page);
  await page.route("**/admin/hosts", (route) => (route.request().resourceType() === "document" ? route.fallback()
    : fail ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Hosts unavailable" }) })
    : route.fallback()));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/dashboard");
  await expect(page.getByTestId("health-hosts").getByTestId("figure")).toBeVisible({ timeout: 15_000 });
  fail = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const note = page.getByTestId("fleet-problem-hosts");
  await expect(note).toContainText("Last known; hosts did not refresh.", { timeout: 10_000 });
  await expect(note).toHaveAttribute("role", "status");
  await expect(note).toHaveClass(/text-muted-foreground/);
  await expect(note.locator('svg[data-glyph="info"]')).toHaveCount(1);
  fail = false;
  await note.getByRole("button", { name: "Retry" }).click();
  await expect(note).toHaveCount(0);
});

test("Overview quota pace says it could not load and recovers on Retry", async ({ page }) => {
  let fail = true;
  await page.route("**/admin/accounts", (route) => route.fulfill({ json: { accounts: oneAccountPerEngine(["claude"]) } }));
  await page.route("**/admin/accounts/pace", (route) => fail
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Pace cache unavailable" }) })
    : route.fulfill({ contentType: "application/json", body: JSON.stringify({ computed_at: "2026-11-28T12:00:00.000Z", engines: { claude: paceExample("room") } }) }));
  await page.goto("/admin/dashboard");
  const section = page.locator("section#usage");
  await expect(section.getByRole("alert")).toContainText("Could not load quota pace: Pace cache unavailable", { timeout: 10_000 });
  // Usage stays: a pace failure never blanks the bars.
  await expect(section.getByRole("list", { name: "Usage by engine" })).toBeVisible();
  fail = false;
  await section.getByRole("button", { name: "Retry" }).click();
  await expect(section.locator('[data-testid=engine-quota][data-engine="claude"]').getByTestId("engine-pace")).toContainText("Room to spare");
  await expect(section.getByRole("alert")).toHaveCount(0);
});

test("Overview lists work waiting for a fresh-start approval and stuck wake-ups, only for an operator who may release them (D-12)", async ({ page }) => {
  let capabilities: string[] | null = null;
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status" && capabilities) return { ...fixture(path), capabilities };
    if (path === "/admin/agent-messaging/state") return { ...fixture(path), needs_fresh_start: 2 };
    if (path === "/admin/schedules") return { schedules: [], next_cursor: null, needs_operator: 1 };
  });
  await page.goto("/admin/dashboard");
  const list = page.getByRole("list", { name: "Needs you" });
  await expect(list.getByRole("link", { name: "2 work items wait for a fresh-start approval" })).toHaveAttribute("href", "/admin/agent-messaging?view=deliveries&needs=fresh_start");
  await expect(list.getByRole("link", { name: "1 wake-up is stuck until you act" })).toHaveAttribute("href", "/admin/schedules");
  // A role that may read messaging but not release work sees neither row and no count of them.
  capabilities = ["admin.read", "settings.read", "auth.read_metadata", "agent_messaging.read"];
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", level: 2 }) })).not.toContainText(/fresh-start|wake-up/);
});

test("a role that may read but not act gets neutral words on the Overview and no badge in the rail (D-8)", async ({ page }) => {
  const soon = new Date(Date.now() + 600_000).toISOString();
  const sessions = fixture("/admin/agent-sessions") as { sessions: Record<string, unknown>[] };
  const asking = { ...sessions.sessions[0], liveness: "live", read_only: false, relay_ready: true,
    needs_operator: { kind: "blocker", since: new Date().toISOString(), summary: "Needs a decision" } };
  // The fleet operator's reads, without answering agents or approving access (agent_portal.manage, hosts.activate_insecure).
  const capabilities = ["admin.read", "settings.read", "auth.read_metadata", "hosts.read", "agent_portal.read", "agent_messaging.read"];
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") return { ...fixture(path), capabilities };
    if (path === "/admin/insecure-approvals/pending") return { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.test", status: "pending", live: true, requested_at: new Date().toISOString(), expires_at: soon }] };
    if (path === "/admin/agent-sessions") return { ...sessions, sessions: [asking] };
    if (path === "/admin/runner") return { runner: { configured: true, ready: false, url: "http://runner/verify", detail: "AUTH_RUNNER_SHARED_SECRET missing" } };
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/dashboard");
  const notices = page.getByTestId("needs-you-notices");
  await expect(notices.getByRole("link", { name: "1 host is asking an operator for access" })).toHaveAttribute("href", "/admin/hosts?insecure=1");
  await expect(notices.getByRole("link", { name: "1 agent is waiting for an operator" })).toHaveAttribute("href", "/admin/agents");
  await expect(notices.getByRole("link", { name: "The credential check cannot run until an operator fixes it" })).toBeVisible();
  // No tone, no glyph, no count: the list is calm for this operator and the verdict says so.
  await expect(notices.locator("svg")).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Needs you" })).toHaveCount(0);
  await expect(page.getByText("Nothing needs you right now.")).toBeVisible();
  // A calm lead is not drawn (2026-12-16); whatever lead there is carries no count.
  for (const lead of await page.getByTestId("verdict-lead").allTextContents()) expect(lead).not.toMatch(/\d/);
  await expect(page.getByTestId("health-runner").getByTestId("state-word")).not.toHaveClass(/text-destructive/);
  // No call to action in the shell: no Agents badge, no access alert on another page.
  await page.goto("/admin/hosts");
  await expect(page.getByTestId("agents-nav-badge")).toHaveCount(0);
  await expect(page.getByTestId("hosts-nav-badge")).toHaveCount(0);
  await expect(page.getByText("Access check failed")).toHaveCount(0);
});

test("Overview names a signal it could not read instead of calling the fleet calm", async ({ page }) => {
  await page.route("**/admin/runner", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Runner proxy down" }) }));
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("alert").filter({ hasText: "Could not check the credential runner" })).toBeVisible();
  // The failed read carries the warning glyph of its tone (C-8).
  await expect(page.getByTestId("needs-you-failed").locator("svg[data-glyph]")).toHaveAttribute("data-glyph", "warning");
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
  // The verdict names it too; the credential check figure shows "—" (never 0) and names the failure
  // under it with its own Retry: one line per region, not two.
  await expect(page.getByTestId("verdict-lead")).toHaveText("Could not check the credential runner");
  await expect(page.getByTestId("health-runner").getByTestId("figure")).toHaveText(/^—/);
  await expect(page.getByTestId("fleet-problem-runner")).toHaveCount(0);
  await expect(page.locator("#runner")).toContainText("Could not load runner state: Runner proxy down");
  await page.unroute("**/admin/runner");
  const needsYou = page.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", level: 2 }) });
  await needsYou.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Nothing needs you right now.", { exact: true })).toBeVisible();
});

test("first-run infrastructure can be rechecked after a host repair without leaving setup", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await installFixtures(page, path => path === "/admin/auth/status"
    ? { authenticated: false, enforced: true, user: null, capabilities: [] }
    : undefined);
  let phase: "failing" | "healthy" | "unavailable" = "failing";
  let finishRequest: (() => void) | undefined;
  let delay: Promise<void> | undefined;
  // Check again probes the auth runner first (SETUP-01), then re-reads the checks.
  let probes = 0;
  await page.route("**/admin/setup/runner-health", route => {
    probes += 1;
    return route.fulfill({ json: { status: "ok", data: {} } });
  });
  await page.route("**/admin/setup/status", async route => {
    await delay;
    if (phase === "unavailable") {
      return route.fulfill({ status: 503, json: { status: "error", message: "Readiness temporarily unavailable" } });
    }
    const ok = phase === "healthy";
    return route.fulfill({ json: { status: "ok", data: {
      ...fixture("/admin/setup/status"), owner_created: false, setup_complete: false, critical_complete: ok,
      checks: [{ id: "wrappers", label: "Wrapper artifacts", critical: true, ok, detail: ok ? "Five verified platforms" : "Missing Linux wrapper" }],
      warnings: [], wizard: { last_step: null, completed_at: null, dismissed_at: null, engines: null },
    } } });
  });

  await page.goto("/admin/setup");
  const next = page.getByRole("button", { name: "Continue", exact: true });
  const recheck = page.getByRole("button", { name: "Check again", exact: true });
  await expect(page.getByText("Missing Linux wrapper")).toBeVisible();
  await expect(next).toBeDisabled();
  await expect(recheck).toBeVisible();
  await recheck.focus();
  phase = "healthy";
  delay = new Promise<void>(resolve => { finishRequest = resolve; });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Checking infrastructure" })).toBeVisible();
  await expect(recheck).toBeFocused();
  await expect(next).toBeDisabled();
  finishRequest!();
  await expect(page.getByText("All required checks passed.")).toBeVisible();
  await expect(next).toBeEnabled();
  expect(probes).toBe(1);

  phase = "unavailable";
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "Could not refresh infrastructure checks" })).toBeVisible();
  await expect(next).toBeDisabled();
  await expect(recheck).toBeFocused();
  phase = "healthy";
  await page.keyboard.press("Space");
  await expect(next).toBeEnabled();
  await expect(page.getByText("Readiness temporarily unavailable")).toHaveCount(0);
  // What passed waits folded between the two buttons.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: /^Passed checks/ })).toBeFocused();
  await expect(page.getByText("Five verified platforms")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(page.getByText("Five verified platforms")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(next).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Create the first owner" })).toBeVisible();
});

test("a first-run fleet still enters setup after the background check", async ({ page }) => {
  await installFixtures(page, path => path === "/admin/setup/status" ? {
    ...fixture(path), owner_created: true, hosts: { total: 0, synced: 0 },
    next_actions: [{ id: "first_host", complete: false, label: "Register the first host", href: "/admin/hosts" }],
    wizard: { completed_at: null, dismissed_at: null, last_step: null, engines: null },
  } : undefined);
  await page.goto("/admin/dashboard");
  await expect(page).toHaveURL(/\/admin\/setup$/);
  await expect(page.getByRole("heading", { name: "Set up Iris" })).toBeVisible();
});

test("an existing fleet skips automatic first-run setup without wizard history", async ({ page }) => {
  await installFixtures(page, path => path === "/admin/setup/status" ? {
    ...fixture(path), owner_created: true, hosts: { total: 3, synced: 3 },
    next_actions: [{ id: "auth_claude", complete: false, label: "Seed Claude", href: "/admin/setup?step=auth" }],
    wizard: { completed_at: null, dismissed_at: null, last_step: null, engines: null },
  } : undefined);
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  await page.goto("/admin/setup");
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  // Explicit setup links still work for revisiting an optional step.
  await page.goto("/admin/setup?step=engines");
  await expect(page.getByRole("heading", { name: "Set up Iris" })).toBeVisible();
});

test("a completed fleet returns from a bare setup URL while a new fleet keeps its wizard", async ({ page }) => {
  let total = 130;
  await installFixtures(page, path => path === "/admin/setup/status" ? {
    ...fixture(path), owner_created: true, hosts: { total, synced: total },
    canonical_auth: { codex: true, claude: true, grok: true, kimi: true }, default_engines: ["codex"],
    wizard: { completed_at: total ? "2026-08-03T20:03:33Z" : null, dismissed_at: null, last_step: "host", engines: [] },
  } : undefined);
  await page.goto("/admin/setup");
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  total = 0;
  await page.goto("/admin/setup");
  await expect(page.getByRole("heading", { name: "Add your first host" })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/setup$/);
});

test("failed initial auth status preserves the route instead of opening setup", async ({ page }) => {
  await page.route("**/admin/auth/status", (route) => route.fulfill({ status: 503,
    contentType: "application/json", body: JSON.stringify({ status: "error", message: "Database unavailable" }) }));
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "API unreachable", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/dashboard$/);
  await expect(page.getByRole("heading", { name: "Set up Iris" })).toHaveCount(0);
});

test("daily navigation reaches every page by its name on desktop, in the folded sidebar and on a phone", async ({ page }, info) => {
  await page.goto("/admin/dashboard");
  const primary = page.getByRole("navigation", { name: "Primary navigation" });
  for (const name of ["Overview", "Agents", "Projects", "Hosts", "Accounts", "Workflows", "Wake-ups", "Browser", "Messaging", "Git merges", "Shared files", "Library", "Secrets", "Activity", "Feedback", "Settings"]) {
    await expect(primary.getByRole("link", { name, exact: true })).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath("workspace-desktop.png") });
  const activity = primary.getByRole("link", { name: "Activity", exact: true });
  await activity.click();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  await expect(activity).toHaveAttribute("aria-current", "page");
  await expect(primary.locator("[aria-current]")).toHaveCount(1);
  await page.goto("/admin/activity?type=tools");
  await expect(activity).toHaveAttribute("aria-current", "page");
  await primary.getByRole("link", { name: "Feedback", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Feedback", level: 1 })).toBeVisible();
  await expect(activity).not.toHaveAttribute("aria-current", /.+/);
  await page.goto("/admin/topology");
  await expect(primary.getByRole("link", { name: "Agents", exact: true })).toHaveAttribute("aria-current", "page");

  // The operator folds the sidebar to icons and it stays folded; the names stay with the links.
  const sidebar = page.getByRole("complementary", { name: "Fleet workspace" });
  await sidebar.getByRole("button", { name: "Collapse the sidebar" }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeLessThan(72);
  await expect(primary.getByRole("link", { name: "Hosts", exact: true })).toBeVisible();
  await page.reload();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeLessThan(72);
  await sidebar.getByRole("button", { name: "Expand the sidebar" }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeGreaterThan(200);

  // On a narrow window it is folded by itself; a short one scrolls so the current page is never below the fold.
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto("/admin/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expect(primary.locator("[aria-current]")).toBeInViewport();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/dashboard");
  const mobile = page.getByRole("navigation", { name: "Mobile primary navigation" });
  await expect(mobile.getByRole("link")).toHaveText(["Overview", "Agents", "Projects", "Hosts"]);
  await page.getByRole("button", { name: "More: open navigation menu" }).click();
  await page.screenshot({ path: info.outputPath("workspace-mobile-menu.png") });
  // The menu lists what the tab bar does not, under the sidebar's own headings.
  const sheet = page.getByRole("dialog", { name: "Navigation" });
  await expect(sheet.getByRole("region", { name: "Automation" }).getByRole("link")).toHaveCount(4);
  await expect(sheet.getByRole("region", { name: "Between agents" }).getByRole("link")).toHaveCount(4);
  await expect(sheet.getByRole("region", { name: "System" }).getByRole("link", { name: /^Settings/ })).toBeVisible();
  await expect(sheet.getByRole("link", { name: "Overview", exact: true })).toHaveCount(0);
  await sheet.getByRole("link", { name: /^Activity/ }).click();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
});

test("the Library type filter switches from Skills to Agent rules with a legacy host list", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/admin/library");
  await expect(page.getByRole("heading", { name: "Library", level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Skills", exact: true })).toHaveAttribute("aria-current", "page");

  await page.getByRole("navigation", { name: "Library content type" }).getByRole("link", { name: "Agent rules" }).click();

  await expect(page).toHaveURL(/\/admin\/library\/agent-rules$/);
  // Another tab of the same page: its title stays, the tab is the current one.
  await expect(page.getByRole("heading", { name: "Library", level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Agent rules", exact: true })).toHaveAttribute("aria-current", "page");
  // The host and engine pickers live in the live preview, there is no separate preview button.
  await expect(page.getByRole("button", { name: "Preview effective draft" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Host for rendered AGENTS preview" })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("rendered AGENTS preview is a document and copies its exact Markdown", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/admin/library/agent-rules");
  await expect(page.getByRole("link", { name: "Agent rules", exact: true })).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
  // What always goes in is named, and offers no switch.
  await expect(page.getByText(/^Always: .*Fleet identity/)).toBeVisible();
  await expect(page.getByRole("switch", { name: /Fleet identity/ })).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Security and trust boundaries" })).toBeChecked();
  await page.getByRole("switch", { name: "Security and trust boundaries" }).click();
  await expect(page.getByRole("switch", { name: "Security and trust boundaries" })).not.toBeChecked();

  const dialog = page.getByRole("region", { name: "Live preview" });
  await expect(dialog.getByRole("heading", { name: /^Effective AGENTS\.md for / })).toBeVisible();
  const document = dialog.getByRole("article", { name: "Effective AGENTS.md preview document" });
  await expect(document.getByRole("heading", { name: "Fleet policy", level: 2 })).toBeVisible();
  await expect(document.getByText("Preserve unrelated changes.")).toBeVisible();
  await expect(document.getByRole("region", { name: "Effective AGENTS.md preview content" })).toHaveAttribute(
    "tabindex",
    "0",
  );
  await expect(dialog.getByRole("textbox", { name: "Current rendered AGENTS.md preview" })).toHaveCount(0);
  await expectNoSeriousAxeFindings(page);

  await dialog.getByRole("button", { name: "Copy document" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(RENDERED_AGENTS_CONTENT);
});

test("every setting updates the effective preview without a button press", async ({ page }) => {
  // The render answer embeds the settings it was asked about, so an assertion on
  // the preview text is an assertion that the change actually reached the server
  // and came back — not merely that something re-rendered.
  await installFixtures(page, (pathname, body) => {
    if (pathname !== "/admin/agents/render") return undefined;
    const sent = (body ?? {}) as {
      security_levels?: Record<string, number>;
      composition?: { enabled_modules?: string[]; custom_instructions?: string };
    };
    const autonomy = sent.security_levels?.autonomy ?? "?";
    const modules = sent.composition?.enabled_modules?.length ?? 0;
    const custom = sent.composition?.custom_instructions ?? "";
    return {
      ...fixture(pathname),
      content: `# Fleet policy\n\nautonomy=${autonomy} modules=${modules} custom=${custom}\n`,
    };
  });

  await page.goto("/admin/library/agent-rules");
  const preview = page.getByRole("region", { name: "Effective AGENTS.md preview content" });
  await expect(preview).toContainText("autonomy=3 modules=3", { timeout: 15_000 });

  // A posture slider — the setting that reached no preview at all before.
  await page.getByRole("button", { name: "Set each area", exact: true }).click();
  await page.getByRole("slider", { name: "Working without asking level" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(preview).toContainText("autonomy=4", { timeout: 10_000 });

  // A module switch.
  await page.getByRole("switch", { name: "Security and trust boundaries" }).click();
  await expect(preview).toContainText("modules=2", { timeout: 10_000 });

  // And free text.
  await page.getByRole("textbox", { name: "Custom instructions" }).fill("no reactors");
  await expect(preview).toContainText("custom=no reactors", { timeout: 10_000 });

  // Preview updates are automatic; the shell may separately offer a manual refresh.
  await expect(preview.getByRole("button", { name: "Refresh" })).toHaveCount(0);
});

test("the generation master switch reaches the effective preview without a button press", async ({ page }) => {
  // The mode never travels in the render request — the server reads it from
  // fleet settings — so the fixture holds it the same way, and the preview text
  // is evidence that the POST landed and a fresh render came back for it.
  let mode = "managed";
  await installFixtures(page, (pathname, body) => {
    if (pathname === "/admin/agents-generation-mode") {
      const sent = (body ?? {}) as { mode?: string };
      if (sent.mode) mode = sent.mode;
      return { status: "ok", mode, modes: ["managed", "manual", "off"] };
    }
    if (pathname === "/admin/agents") return { ...fixture(pathname), generation_mode: mode };
    if (pathname !== "/admin/agents/render") return undefined;
    const sent = (body ?? {}) as { composition?: { enabled_modules?: string[] } };
    // Standing in for the server, which composes the draft with no modules at
    // `off` and hands the rest of the document over unchanged.
    const modules = mode === "off" ? 0 : sent.composition?.enabled_modules?.length ?? 0;
    return { ...fixture(pathname), content: `# Fleet policy\n\nmode=${mode} modules=${modules}\n` };
  });

  await page.goto("/admin/library/agent-rules");
  const preview = page.getByRole("region", { name: "Effective AGENTS.md preview content" });
  await expect(preview).toContainText("mode=managed modules=3", { timeout: 15_000 });

  // Generation mode lives behind Advanced.
  await page.getByText("Document generation mode", { exact: true }).click();
  await page.getByRole("button", { name: "Off", exact: true }).click();
  await expect(preview).toContainText("mode=off modules=0", { timeout: 10_000 });
  // The selection is kept and visibly inert, not erased.
  await expect(page.getByRole("switch", { name: "Security and trust boundaries" })).toBeChecked();
  await expect(page.getByRole("switch", { name: "Security and trust boundaries" })).toBeDisabled();

  await page.getByRole("button", { name: "Generated", exact: true }).click();
  await expect(preview).toContainText("mode=managed modules=3", { timeout: 10_000 });
  await expect(page.getByRole("switch", { name: "Security and trust boundaries" })).toBeEnabled();

  // Manual swaps the editor for the raw document, seeded from what is served.
  await page.getByRole("button", { name: "Manual", exact: true }).click();
  const raw = page.getByRole("textbox", { name: "Hand-written Markdown document" });
  await expect(raw).toBeVisible();
  await expect(raw).toHaveValue("## Operating Contract (FAST)\n\nExecute and verify.\n");

  // Preview updates are automatic; the shell may separately offer a manual refresh.
  await expect(preview.getByRole("button", { name: "Refresh" })).toHaveCount(0);
});

test("manual mode stores the bytes in the textarea, not the composed document", async ({ page }) => {
  // The dangerous direction of the switch: the builder is still holding a
  // composition, and Save must not write it over what the operator typed.
  let stored: unknown;
  await installFixtures(page, (pathname, body) => {
    if (pathname === "/admin/agents-generation-mode") return { status: "ok", mode: "manual", modes: ["managed", "manual", "off"] };
    if (pathname === "/admin/agents") return { ...fixture(pathname), generation_mode: "manual" };
    if (pathname !== "/admin/agents/store") return undefined;
    stored = body;
    return { status: "ok", version_id: 56, sha256: "f".repeat(64) };
  });

  await page.goto("/admin/library/agent-rules");
  const raw = page.getByRole("textbox", { name: "Hand-written Markdown document" });
  // Opens on the served base even though the stored version was built.
  await expect(raw).toHaveValue("## Operating Contract (FAST)\n\nExecute and verify.\n", { timeout: 15_000 });
  await expect(page.getByRole("switch", { name: "Security and trust boundaries" })).toHaveCount(0);

  await raw.fill("# House rules\n\nMine, by hand.\n");
  // The canonical pane is "what this editor stores", so it follows the textarea
  // rather than the composition the builder is still holding.
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByRole("combobox", { name: "Host for rendered AGENTS preview" }).click();
  await page.getByRole("option", { name: "Only what is stored here" }).click();
  await expect(page.getByRole("heading", { name: "Stored canonical base" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Generated AGENTS.md base content" })).toContainText("House rules");

  await page.getByRole("button", { name: "Save agent rules", exact: true }).click();
  await expect.poll(() => stored).toEqual({ content: "# House rules\n\nMine, by hand.\n" });
});

test("a preview that cannot render says so once, in the pane, not once per keystroke", async ({ page }) => {
  // Every settings change mints a new query key, so a failing render fails again
  // for each one. As toasts that is a stream of them, and the place the operator
  // is looking would still show a stale document with nothing to explain it.
  let renders = 0;
  await installFixtures(page);
  await page.route("**/admin/agents/render", async (route) => {
    renders += 1;
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
  });

  // Toasts auto-dismiss, so asserting a count of zero after the fact merely
  // waits for them to disappear and always passes. Count them as they arrive.
  await page.addInitScript(() => {
    (window as unknown as { __toasts: number }).__toasts = 0;
    const watch = (): void => {
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            if (node.matches("[data-sonner-toast]") || node.querySelector("[data-sonner-toast]")) {
              (window as unknown as { __toasts: number }).__toasts += 1;
            }
          }
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) watch();
    else document.addEventListener("DOMContentLoaded", watch);
  });

  await page.goto("/admin/library/agent-rules");
  const field = page.getByRole("textbox", { name: "Custom instructions" });
  await expect(field).toBeVisible({ timeout: 15_000 });
  for (const value of ["a", "ab", "abc", "abcd"]) await field.fill(value);

  await expect(page.getByText(/showing the last document that rendered/)).toHaveCount(1, { timeout: 10_000 });
  expect(await page.evaluate(() => (window as unknown as { __toasts: number }).__toasts)).toBe(0);
  // No retry storm either: a failed key is not retried three more times.
  expect(renders).toBeLessThanOrEqual(6);
});

test("a setting and the text it produces are visually linked, both ways", async ({ page }) => {
  await installFixtures(page, (pathname) =>
    pathname === "/admin/agents/render"
      ? {
          ...fixture(pathname),
          content: PROVENANCE_DOC,
          provenance: PROVENANCE_ENTRIES,
          axis_sections: { autonomy: ["hard_stops"], verification_waiver: ["hard_stops"] },
        }
      : undefined,
  );

  await page.goto("/admin/library/agent-rules");
  const preview = page.getByRole("region", { name: "Effective AGENTS.md preview content" });
  await expect(preview.getByRole("heading", { name: "Security and Trust Boundaries" })).toBeVisible({
    timeout: 15_000,
  });

  const active = preview.locator("[data-provenance-active]");
  await expect(active).toHaveCount(0);

  // Setting → text.
  await page.getByRole("group", { name: "Security and trust boundaries" }).hover();
  await expect(preview.locator('[data-provenance="module:security"][data-provenance-active]')).toHaveCount(2);
  await expect(preview.locator('[data-provenance="module:operating_contract"][data-provenance-active]')).toHaveCount(
    0,
  );
  // The separator between two modules belongs to neither of them.
  await expect(preview.locator("hr[data-provenance]")).toHaveCount(0);
  // Nothing is dimmed, and the title above the first block stays unattributed.
  await expect(preview.locator("h1[data-provenance]")).toHaveCount(0);
  await expectNoSeriousAxeFindings(page);

  // An axis names every section it reaches, and says how many.
  await page.getByRole("button", { name: "Set each area", exact: true }).click();
  const axisRow = page.getByRole("group", { name: "Working without asking" });
  await expect(axisRow).toContainText("contributes to 1 block");
  await axisRow.hover();
  await expect(preview.locator('[data-provenance="policy:hard_stops"][data-provenance-active]')).toHaveCount(2);

  // Text → setting: a shared block outlines every axis feeding it, not one.
  await preview.getByRole("heading", { name: "Hard Stop Lines" }).hover();
  await expect(page.getByRole("group", { name: "Working without asking" })).toHaveAttribute("data-linked", "");
  await expect(page.getByRole("group", { name: "Skipping verification" })).toHaveAttribute("data-linked", "");
});

test("the project settings carry the coordination switch and the board switch", async ({ page }) => {
  // The board shipped once with its API, its client functions and its tests all
  // present and NOTHING rendering the switch — so the only way to enable it was
  // SQL, while the MCP error told operators to use the console. Nothing caught
  // that, because every layer below the page was green.
  // The POST has to actually move the stored value, or the optimistic update
  // reverts on the refetch and the assertion below would pass for the wrong
  // reason — or flake.
  let boardOn = false;
  await installFixtures(page, (pathname, body) => {
    if (pathname !== "/admin/project-board/state") return undefined;
    const sent = (body ?? {}) as { enabled?: boolean };
    if (typeof sent.enabled === "boolean") boardOn = sent.enabled;
    return { enabled: boardOn, boards: 7, cards: 6, claimed: 1, updated_at: "2026-08-27T09:00:00Z" };
  });

  await page.goto("/admin/projects");
  // Every switch of this area sits behind the gear, not above the project list.
  await page.getByRole("button", { name: "Project settings" }).click();
  await expect(page.getByLabel("Enable project coordination")).toBeChecked();
  const board = page.getByLabel("Project board");
  await expect(board).toBeVisible();
  await expect(board).not.toBeChecked();
  // Says what turning it off does NOT do, which is the surprising part.
  await expect(page.getByText(/Todos keep working either way/)).toBeVisible();

  await board.click();
  await expect(board).toBeChecked();
  await expect(page.getByText(/6 cards, 1 currently held/)).toBeVisible();
});

test("operator tables use the full workspace and the mobile menu retains all routes", async ({ page }) => {
  await page.goto("/admin/projects");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.getByRole("link", { name: "Fleet console" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: "More: open navigation menu" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("link", { name: /Library/ })).toBeVisible();
  for (const label of ["Accounts", "Messaging", "Wake-ups", "Git merges", "Shared files", "Workflows", "Secrets", "Feedback", "Settings", "My account", "Manual"]) {
    await expect(dialog.getByRole("link", { name: label, exact: true })).toBeVisible();
  }
  await expect(dialog.getByRole("link", { name: /Agent Portal/ })).toHaveCount(0);
  await dialog.getByRole("link", { name: /^Wake-ups/ }).click();
  await expect(page.getByRole("heading", { name: "Wake-ups", exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  // Settings lists every page where something is set: on a phone the index is the menu.
  await page.goto("/admin/settings");
  const main = page.getByRole("main");
  for (const [name, href] of [["Engines", "/admin/engines"], ["Usage limits", "/admin/limits"], ["People", "/admin/people"], ["API keys", "/admin/api-keys"], ["Connectors", "/admin/connectors"], ["External clients", "/admin/external-clients"]]) {
    await expect(main.locator(`a[href="${href}"]`).filter({ hasText: name })).toBeVisible();
  }
});

test("hosts list leads with one verdict sentence and a compact table", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path !== "/admin/hosts") return;
    const data = fixture(path) as { hosts: Array<Record<string, unknown>> };
    return { ...data, hosts: data.hosts.map((host) => ({ ...host, installed: true })) };
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/hosts");
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await expect(page.getByTestId("verdict")).toHaveText("1 of 1 offline");
  await expect(page.getByRole("button", { name: "Add host", exact: true })).toBeVisible();

  const hostRow = page.getByRole("row").filter({ hasText: "console.example.test" });
  await expect(hostRow).toBeVisible();
  const desktopBox = await hostRow.boundingBox();
  expect(desktopBox).not.toBeNull();
  expect(desktopBox!.height).toBeLessThanOrEqual(64);
  await expectNoSeriousAxeFindings(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  // Under 640 px each host is a row of its own instead of a table row. One line above the list holds
  // the search and everything that narrows it, behind one button.
  const hostCard = page.getByRole("main").getByRole("listitem").filter({ hasText: "console.example.test" });
  await expect(hostCard).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Search hosts" })).toBeVisible();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByRole("radiogroup", { name: "Show hosts" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Order" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("neutral configuration template has no serious Axe findings", async ({ page }) => {
  await page.goto("/admin/account#appearance");
  await expect(page.getByRole("heading", { name: "Appearance" })).toBeVisible();
  const themes = page.getByRole("radiogroup", { name: "Theme" });
  for (const theme of ["System", "Light", "Dark"]) await expect(themes.getByText(theme, { exact: true })).toBeVisible();

  await expectNoSeriousAxeFindings(page);
});

test("Claude client settings are rows that show their value and open their editor in place", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/engines#claude-client");
  await expect(page.getByRole("heading", { name: "Engines", level: 1 })).toBeVisible();
  // Permissions stand in the options; what belongs to the file itself is folded into "Expert" at the end.
  const options = page.locator("#claude-client"), client = page.locator("#claude-expert");
  for (const name of ["Permission mode", "Permission rules"]) await expect(options.getByRole("button", { name, exact: true })).toHaveAttribute("aria-expanded", "false");
  await client.getByRole("button", { name: /^Expert/ }).click();
  const row = (name: string) => client.getByRole("button", { name, exact: true });
  for (const name of ["Environment variables", "Hooks", "Status line", "settings.json preview"]) {
    await expect(row(name)).toHaveAttribute("aria-expanded", "false");
  }
  // Closed, a row says what is stored; its editor is only there once it is open.
  await expect(client.locator("#claude-env")).toContainText("1 set");
  await expect(client.getByRole("textbox")).toHaveCount(0);
  await row("Environment variables").click();
  await expect(client.getByRole("textbox", { name: "Name" })).toHaveValue("OPERATIONS_MODE");
  await expect(client.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await row("settings.json preview").click();
  await expect(page.getByText('"OPERATIONS_MODE": "managed"')).toBeVisible();
  await expectNoSeriousAxeFindings(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await client.getByRole("button", { name: /^Expert/ }).click();
  await row("Environment variables").click();
  await expect(client.getByRole("textbox", { name: "Name" })).toHaveValue("OPERATIONS_MODE");
  await expect(client.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("engine policy settings land on the usage limits page", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The section moved off /engines; the old bookmark must land on it.
  await page.goto("/admin/engines#quota-enforcement");
  await expect(page).toHaveURL(/\/admin\/limits#quota-enforcement$/);

  await expect(page.getByRole("heading", { name: "Usage limits", level: 1 })).toBeVisible();
  await expect(page.locator("#quotas")).toBeVisible();
  await expectNoSeriousAxeFindings(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Usage limits", level: 1 })).toBeVisible();
  await expect(page.locator("#quotas")).toBeVisible();
});

test("account sections preserve drafts, deep links and browser history", async ({ page }) => {
  // Low enough that a section has to be scrolled to.
  await page.setViewportSize({ width: 1440, height: 560 });
  await page.goto("/admin/account");
  await expect(page.getByRole("heading", { name: "My account", level: 1 })).toBeVisible();
  // Who is signed in is a header above the sections, not a section of its own.
  await expect(page.getByRole("group", { name: "Signed in as" })).toContainText("Owner");
  await expect(page.getByRole("tab")).toHaveCount(0);
  const devices = page.getByRole("heading", { name: "Companion devices", exact: true });
  await expect(page.getByLabel("Current password")).toHaveCount(0);
  await page.getByRole("button", { name: "Password", exact: true }).click();
  await page.getByLabel("Current password").fill("draft-password");
  await expect(page.getByRole("button", { name: "Operator laptop", exact: true })).toBeVisible();
  await expect(devices).not.toBeInViewport();
  await page.getByRole("button", { name: /Account menu for/ }).click();
  await page.getByRole("menuitem", { name: "Companion devices" }).click();
  await expect(page).toHaveURL(/\/admin\/account#devices$/);
  await expect(devices).toBeInViewport();
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/account$/);
  await expect(page.getByLabel("Current password")).toHaveValue("draft-password");
  await page.goForward();
  await expect(page).toHaveURL(/\/admin\/account#devices$/);
  await expect(devices).toBeInViewport();
  await page.reload();
  await expect(devices).toBeInViewport();
  await expectNoSeriousAxeFindings(page);
  await page.goto("/admin/account/passkeys");
  await expect(page).toHaveURL(/\/admin\/account#security$/);
  await expect(page.getByRole("heading", { name: "Passkeys", exact: true })).toBeInViewport();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const name of ["Passkeys", "Appearance", "Companion devices"]) await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  // A section that does not exist, and the retired profile section, leave the page at its top.
  for (const hash of ["unknown", "profile"]) {
    await page.goto("/admin/dashboard");
    await page.goto(`/admin/account#${hash}`);
    await expect(page.getByRole("group", { name: "Signed in as" })).toBeInViewport();
  }
});

test("the user menu reaches each account section, the manual and the shortcuts", async ({ page }) => {
  await page.goto("/admin/dashboard");
  const sidebar = page.getByRole("complementary", { name: "Fleet workspace" });
  await page.getByRole("button", { name: /Account menu for/ }).click();
  for (const name of ["My account", "Password & passkeys", "Companion devices", "Manual", "Keyboard shortcuts", "Sign out"]) {
    await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
  }
  await page.getByRole("menuitem", { name: "Companion devices" }).click();
  await expect(page).toHaveURL(/\/admin\/account#devices$/);
  await page.getByRole("button", { name: /Account menu for/ }).click();
  await page.getByRole("menuitem", { name: "Manual", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/manual$/);
  // The manual and the appearance have their own visible controls beside the account.
  await page.goto("/admin/dashboard");
  await expect(sidebar.getByRole("link", { name: "Manual", exact: true })).toHaveAttribute("href", "/admin/manual");
  await sidebar.getByRole("button", { name: /^Appearance: / }).click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["Light", "Dark", "System"]);
});

test("project detail and standalone approval keep their task-focused layouts", async ({ page }) => {
  await page.goto("/admin/authoring/agents");
  await expect(page).toHaveURL(/\/admin\/library\/agent-rules$/);
  await expect(page.getByRole("link", { name: "Agent rules", exact: true })).toHaveAttribute("aria-current", "page");

  // A project opens on its board; About and the roster live behind the header button.
  await page.goto("/admin/projects/fleet-console");
  await expect(page).toHaveURL(/\/admin\/projects\/fleet-console\/board$/);
  await expect(page.getByRole("heading", { name: "Fleet console", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "About", exact: true }).click();
  const about = page.getByRole("dialog");
  await expect(about.getByRole("heading", { name: "About", level: 2, exact: true })).toBeVisible();
  await expect(about.getByRole("heading", { name: "Roster", level: 2 })).toBeVisible();
  await expect(about.getByLabel("Title")).toHaveValue("Fleet console");
  await expect(about.getByRole("button", { name: "Save project details", exact: true }).first()).toBeDisabled();
  await expectNoSeriousAxeFindings(page);
});

test("host detail leads with its state and what to do; every setting is a row that shows its value", async ({ page }) => {
  await page.goto("/admin/hosts/1");
  await expect(page.getByRole("heading", { name: "console.example.test", level: 1 })).toBeVisible();
  // The title says where the page belongs, and there are no tabs.
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Hosts", exact: true })).toHaveAttribute("href", "/admin/hosts");
  await expect(page.getByRole("tab")).toHaveCount(0);
  await page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Hosts", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "console.example.test", level: 1 })).toBeVisible();
  // Not installed yet: said once under the name, with the one install action beside the sentence (P2-2).
  await expect(page.getByTestId("page-status")).toContainText("Not installed yet");
  await expect(page.getByTestId("host-needs-you").getByRole("button", { name: /install command/i })).toHaveCount(1);
  await expect(page.getByRole("main").getByRole("button", { name: /install command/i })).toHaveCount(1);
  // The groups an operator looks for stand open; what is rarely touched is one folded line below them.
  const main = page.getByRole("main");
  for (const name of ["Engines", "Access", "How agents work here"]) await expect(main.getByRole("heading", { name, level: 2 })).toBeVisible();
  await expect(main.getByText("DNS name check", { exact: true })).toBeHidden();
  await main.getByRole("button", { name: /^Network, updates and limits/ }).click();
  await expect(main.getByRole("heading", { name: "Network", level: 2 })).toBeVisible();
  await expect(main.getByText("DNS name check", { exact: true })).toBeVisible();
  await expectNoSeriousAxeFindings(page);
});

test("mobile project file errors stay beside Save and preserve the keyboard draft", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const files = "/admin/projects/fleet-console/files";
  const file = { id: 4, stored_name: "docs/rollout.md", description: "Draft", mime_type: "application/octet-stream", content: "YQ==", content_encoding: "base64" };
  await page.route(`**${files}/4`, (route) => route.fulfill({ json: { project: "fleet-console", file } }));
  const submitted: string[] = [];
  let finishValidation!: () => void;
  const validating = new Promise<void>((resolve) => { finishValidation = resolve; });
  await page.route(`**${files}`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { content } = route.request().postDataJSON();
    submitted.push(content);
    if (content === "invalid!") {
      await validating;
      return route.fulfill({ status: 422, json: { status: "error", code: "validation_failed", message: "content is not valid base64", param: "content" } });
    }
    if (submitted.length === 2) return route.fulfill({ status: 503, json: { status: "error", message: "Storage temporarily unavailable" } });
    return route.fulfill({ json: { project: "fleet-console", file: { ...file, content } } });
  });
  await page.goto("/admin/projects/fleet-console/documents?kind=files");
  await page.getByRole("button", { name: file.stored_name, exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit file" });
  const content = dialog.getByLabel("Content (Base64)");
  await expect(content).toHaveValue(file.content);
  await content.fill("invalid!");
  // Past Delete and Cancel.
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  const save = dialog.getByRole("button", { name: "Save file" });
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");

  const pending = dialog.getByRole("button", { name: "Saving…" });
  await expect(pending).toBeFocused();
  await expect(pending).toBeDisabled();
  await page.keyboard.press("Enter");
  finishValidation();

  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText(/content is not valid base64.*Correct it, then save again/);
  await expect(content).toHaveAttribute("aria-invalid", "true");
  await expect(content).toHaveAccessibleDescription(/content is not valid base64/);
  expect(await page.locator("[data-sonner-toast]").count()).toBe(0);
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(save).toBeFocused();
  await expect(content).toHaveValue("invalid!");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+Tab");
  await expect(content).toBeFocused();
  await content.fill("Yg==");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(alert).toHaveText(/Storage temporarily unavailable.*Save not confirmed/);
  await expect(content).not.toHaveAttribute("aria-invalid", "true");
  await expect(content).not.toHaveAttribute("aria-describedby", /.+/);
  await expect(content).toHaveValue("Yg==");
  await expect(save).toBeFocused();
  await save.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("File saved", { exact: true })).toBeVisible();
  expect(submitted).toEqual(["invalid!", "Yg==", "Yg=="]);
});

test("a new project file labels only an identified editable validation field", async ({ page }) => {
  let param: string | undefined = "stored_name";
  await page.route("**/admin/projects/fleet-console/files", (route) => route.request().method() !== "POST"
    ? route.fallback()
    : route.fulfill({ status: 422, json: { status: "error", code: "validation_failed", message: "Validation failed", param } }));
  await page.goto("/admin/projects/fleet-console/documents?kind=files");
  await page.getByRole("button", { name: "New document" }).click();
  await page.getByRole("menuitem", { name: "New file" }).click();
  const dialog = page.getByRole("dialog", { name: "New file" });
  const name = dialog.getByLabel("Stored name");
  const content = dialog.getByLabel("Content", { exact: true });
  const save = dialog.getByRole("button", { name: "Save file" });
  await name.fill("../invalid");
  await content.fill("Local draft");
  await save.click();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription(/Validation failed/);
  await expect(content).not.toHaveAttribute("aria-invalid", "true");
  await name.fill("notes.txt");
  await expect(name).not.toHaveAttribute("aria-invalid", "true");
  for (const field of [undefined, "encoding"]) {
    param = field;
    const response = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith("/files"));
    await save.click();
    await response;
    await expect(dialog.getByRole("alert")).toContainText("Validation failed");
    await expect(dialog.locator("[aria-invalid=true]")).toHaveCount(0);
  }
});

test("project peer views keep records dense, readable, and inspectable", async ({ page }) => {
  // Todos became the board in migration 0026. The old URL is kept as a redirect
  // rather than a 404: it is in browser history and in muscle memory, and a
  // missing page reads as the work having disappeared.
  await page.goto("/admin/projects/fleet-console/todos");
  await expect(page).toHaveURL(/\/admin\/projects\/fleet-console\/board$/);
  await expect(page.getByRole("region", { name: "Backlog" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "#1 Refresh the runner image", level: 4 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "#2 Capture the latency baseline", level: 4 })).toBeVisible();
  // A lane shows the holder of a card and when a disconnected holder's lease ends —
  // what the board exists to make visible that a todo list could not.
  await expect(page.getByText(/^Vivien · code · Hold ends /)).toBeVisible();

  // Notes and files share one Documents list; the old URLs keep their filter.
  await page.goto("/admin/projects/fleet-console/notes");
  await expect(page).toHaveURL(/\/admin\/projects\/fleet-console\/documents\?kind=notes$/);
  await expect(page.getByRole("button", { name: "Rollout note", exact: true })).toBeVisible();

  await page.goto("/admin/projects/fleet-console/files");
  await expect(page).toHaveURL(/\/admin\/projects\/fleet-console\/documents\?kind=files$/);
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.getByText("docs/rollout.md", { exact: true })).toBeVisible();

  await page.goto("/admin/projects/fleet-console/feedback");
  await expect(page).toHaveURL(/\/admin\/projects\/fleet-console\/reports$/);
  await expect(page.getByRole("group", { name: "Show reports" }).getByRole("button", { name: "Open 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /Runner label is stale/ })).toBeVisible();

  await page.goto("/admin/projects/fleet-console/activity");
  // An event reads as a sentence; opened, it says what the server recorded.
  await page.getByRole("button", { name: "To-do #1 updated", exact: true }).click();
  await expect(page.getByText("todo.updated", { exact: true })).toBeVisible();
  await expect(page.getByText("Entity", { exact: true })).toBeVisible();
  await expectNoSeriousAxeFindings(page);
});

function controlAccount(id: number, engine: string, label: string, usage: Record<string, unknown>) {
  const now = new Date().toISOString();
  return {
    id, engine, label, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: now,
    generation: 1, sessions: [], plan: { name: "Pro", source: "chatgpt_usage", observed_at: now, stale: false },
    usage: { supported: true, stale: false, fetched_at: now, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, ...usage },
  };
}

/** Populated provider and fleet fixtures for the operational dashboard. */
function controlFixture(path: string): Record<string, unknown> | undefined {
  const now = new Date().toISOString();
  switch (path) {
    case "/admin/overview":
      return {
        totals: { hosts: 12 }, last_refresh: now,
        versions: { cdx_version_available: "0.125.0", claude_version_available: "2.1.170", cdx_version_checked_at: now, claude_version_checked_at: now },
        version_distribution: { codex: [{ version: "0.125.0", count: 9 }], claude: [{ version: "2.1.170", count: 8 }], install: { both: 6, codex_only: 3, claude_only: 2, neither: 1 } },
      };
    case "/admin/accounts":
      return { accounts: [
        controlAccount(1, "codex", "ChatGPT", { weekly_used_percent: 42, weekly_limit_seconds: 604800, weekly_resets_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }),
        controlAccount(2, "claude", "Claude", { short_used_percent: 27, short_limit_seconds: 18000, weekly_used_percent: 61, weekly_limit_seconds: 604800 }),
      ] };
    case "/admin/runner":
      return { runner: { configured: true, ready: true, detail: "Verification sidecar is available", engines: { codex: { state: "ok", last_check: now, last_ok: now }, claude: { state: "fail", last_check: now, last_error: "Canonical credentials need verification" } } } };
    default:
      return undefined;
  }
}

test("control dashboard is accessible with both engines at desktop and mobile sizes", async ({ page }, info) => {
  test.setTimeout(90_000);
  await installFixtures(page, controlFixture);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [768, "light"], [390, "light"], [390, "dark"]] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/admin/dashboard");
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible({ timeout: 15_000 });
    // One page, no tabs, in one order: what needs you, how much is left, who works, how the fleet stands.
    await expect(page.getByRole("tab")).toHaveCount(0);
    await expect(page.getByRole("main").getByRole("heading", { level: 2 })).toHaveText(["Needs you", "Usage", "Working now", "Fleet"]);
    await expect(page.getByRole("list", { name: "Usage by engine" }).getByRole("meter")).toHaveCount(3);
    // The Fleet figure says only whether the check runs; each engine's result is on Accounts (D-9).
    await expect(page.getByTestId("health-runner").getByTestId("state-word")).toHaveText("Ready");
    await expect(page.getByRole("list", { name: "Credential check by engine" })).toHaveCount(0);
    // The fleet has hosts, so adding one is a matter for Hosts.
    await expect(page.getByRole("link", { name: "Add host" })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => {
      const main = document.querySelector("main")!;
      return main.scrollWidth <= main.clientWidth && document.documentElement.scrollWidth <= innerWidth;
    })).toBe(true);
    await expectNoSeriousAxeFindings(page);
    await page.screenshot({ path: info.outputPath(`dashboard-${width}-${scheme}.png`), fullPage: true });
  }
  expect(errors).toEqual([]);
});

test("Grok account usage shows real periods and follows live updates without inventing zero", async ({ page }) => {
  test.setTimeout(60_000);
  let used = 5;
  let period = "weekly";
  let stale = false;
  let available = true;
  const resetsAt = new Date(Date.now() + 604_800_000).toISOString();
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/grok-usage-ws", ws => { ownerStream(ws); emit = data => ws.send(data); });
  await installFixtures(page, path => {
    if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/grok-usage-ws" };
    if (path === "/admin/accounts") return { accounts: [{
      id: 7, engine: "grok", label: "Personal", state: "enabled", verification_state: "verified", sessions: [],
      usage: { supported: true, fetched_at: new Date().toISOString(), checked_at: new Date().toISOString(),
        stale, error_code: stale ? "provider_http_503" : null,
        short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null,
        current_window: available ? { used_percent: used, period, starts_at: null, resets_at: resetsAt, shared: true } : null,
      },
    }] };
    return controlFixture(path);
  });
  const row = page.getByRole("list", { name: "Usage by engine" }).locator('[data-testid=engine-quota][data-engine="grok"]');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/admin/dashboard");
    await expect(row.getByRole("meter", { name: "Grok Weekly" })).toHaveAttribute("aria-valuenow", "5");
    await expect(row).not.toContainText("Shared across");
    // The reset has its own column next to the bars; with one account there is no other it could mean.
    await expect(row.getByTestId("engine-reset").locator("time")).toHaveAttribute("datetime", resetsAt);
    await expect(row.getByTestId("reset-account")).toHaveCount(0);
    await expect(row).not.toContainText("Short window");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expectNoSeriousAxeFindings(page);
  }
  await expect.poll(() => Boolean(emit)).toBe(true);
  const update = () => emit!(JSON.stringify({ type: "accounts.updated", payload: { account_id: 7 }, ts: new Date().toISOString() }));
  used = 0;
  update();
  await expect(row.getByRole("meter")).toHaveAttribute("aria-valuenow", "0");
  await expect(row.getByTestId("engine-long")).toContainText("0%");
  period = "monthly";
  update();
  // A monthly period is still the long column; its word names it.
  await expect(row.getByRole("meter", { name: "Grok Monthly" })).toBeVisible();
  stale = true;
  update();
  await expect(row).not.toContainText("Last known");
  available = false;
  update();
  await expect(row.getByTestId("engine-short").getByTestId("figure-value")).toHaveText("No quota windows reported");
  await expect(row.getByRole("meter")).toHaveCount(0);
});

test("Grok usage on Accounts retains unknown state and supports dark mode", async ({ page }) => {
  let observed = false;
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 844 });
  await installFixtures(page, path => path === "/admin/accounts" ? { accounts: [{
    id: 7, engine: "grok", label: "Personal", state: "enabled", verification_state: "verified", sessions: [],
    usage: { supported: true, stale: !observed, fetched_at: observed ? new Date().toISOString() : null,
      checked_at: null, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null,
      current_window: observed ? { used_percent: 75, period: null, starts_at: null, resets_at: null, shared: null } : null },
  }] } : undefined);
  await page.goto("/admin/accounts");
  const row = page.getByRole("row", { name: /^Personal/ });
  await expect(row).toContainText("Waiting for usage data");
  await expect(row.getByRole("meter")).toHaveCount(0);
  observed = true;
  await page.reload();
  // Grok reports one period of unknown length: named "Period" in the long column, never "Weekly".
  await expect(row.getByRole("meter", { name: "Period usage" })).toHaveAttribute("aria-valuenow", "75");
  await expect(row).toContainText("no reset time");
  await expect(row).not.toContainText("Weekly");
  // On a phone the window's own name is the label above the bar, said once (C-10).
  await expect(row.getByTestId("usage-window")).toHaveText(["5-hour", "Period"]);
  await expectNoSeriousAxeFindings(page);
});

test("accounts shows one tab per provider", async ({ page }) => {
  let total = 6;
  await installFixtures(page, path => path === "/admin/auth/status" ? { ...fixture(path), capabilities: ["auth.manage"] } : path === "/admin/accounts" ? {
    accounts: Array.from({ length: total }, (_, i) => ({
      id: i + 1, engine: ["codex", "claude", "grok", "kimi"][i % 3], label: `Subscription ${i + 1}`,
      state: i === 5 ? "paused" : "enabled", verification_state: "verified",
      verification_reason: null, verification_checked_at: null, generation: 1, sessions: [],
      usage: { supported: false, fetched_at: null, stale: false, short_used_percent: null,
        short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null },
    })),
  } : undefined);
  // Each engine here has two accounts: its tab counts them and lists them as plain rows.
  const rows = page.getByRole("row", { name: /Subscription/ });
  const tabs = page.getByRole("tablist", { name: "Engines" });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/admin/accounts");
    // Claude has accounts, so it is the default tab.
    await expect(tabs.getByRole("tab", { name: /^Claude/ })).toHaveAttribute("aria-selected", "true");
    await expect(tabs.getByRole("tab", { name: /^Claude/ })).toContainText("2");
    await expect(page.getByRole("heading", { name: "Claude accounts", level: 2 })).toBeVisible();
    await expect(rows).toHaveCount(2);
    await tabs.getByRole("tab", { name: /^Grok/ }).click();
    await expect(page.getByRole("heading", { name: "Grok accounts", level: 2 })).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Subscription 6" })).toContainText("Paused");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expectNoSeriousAxeFindings(page);
  }
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  const engines = page.getByRole("dialog").getByRole("radiogroup", { name: "Engine" });
  // The open tab's engine is chosen already.
  await expect(engines.getByRole("radio", { name: "Grok", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  total = 7;
  await page.goto("/admin/accounts?engine=grok");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Subscription 3" })).toHaveCount(1);
  total = 0;
  await page.reload();
  await expect(page.getByText("No Grok accounts", { exact: true })).toBeVisible();
});

test("host table engine chips show assignments and drop fleet-suspended engines on desktop and mobile", async ({ page }) => {
  let suspended = false;
  await installFixtures(page, path => path === "/admin/engines/state" ? {
    engines: ["codex", "claude", "grok", "kimi"].map(engine => ({
      engine, enabled: !(suspended && engine === "claude"), updated_at: null, updated_by: null, assigned_hosts: 1,
    })),
  } : undefined);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/admin/hosts");
    const row = page.getByRole(width < 640 ? "listitem" : "row").filter({ hasText: "console.example.test" });
    await expect(row).toBeVisible();
    await expect(row.getByRole("img", { name: /^Codex: ready/ }).filter({ visible: true })).toHaveCount(1);
    await expect(row.getByRole("img", { name: /^Claude: ready/ }).filter({ visible: true })).toHaveCount(1);
    // Engines the host does not run get no chip at all.
    await expect(row.getByRole("img", { name: /^Grok:/ })).toHaveCount(0);
    // The engine is its own logo; its state is in the name and the tooltip, never a dot or a colour.
    await expect(row.getByRole("img", { name: /^Codex: ready/ }).filter({ visible: true })).toHaveText("");
    await expect(row.getByRole("img", { name: /^Codex: ready/ }).filter({ visible: true })).toHaveAttribute("title", /^Codex: ready/);
    await expectNoSeriousAxeFindings(page);
  }
  suspended = true;
  await page.reload();
  const row = page.getByRole("listitem").filter({ hasText: "console.example.test" });
  // A switched-off engine is not part of the fleet: the host keeps the assignment, the chip goes.
  await expect(row.getByRole("img", { name: /^Codex: ready/ }).filter({ visible: true })).toHaveCount(1);
  await expect(row.getByRole("img", { name: /^Claude:/ })).toHaveCount(0);
});

test("control usage preserves missing windows and bounds over-limit meter semantics", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/accounts") return { accounts: [
      controlAccount(1, "codex", "ChatGPT", {}),
      controlAccount(2, "claude", "Claude", { short_used_percent: 108, short_limit_seconds: 18000 }),
    ] };
    return controlFixture(path);
  });
  await page.goto("/admin/dashboard");
  const usage = page.getByRole("list", { name: "Usage by engine" });
  await expect(usage.locator('[data-testid=engine-quota][data-engine="codex"]').getByTestId("engine-short").getByTestId("figure-value")).toHaveText("No quota windows reported");
  await expect(usage.getByRole("meter")).toHaveCount(1);
  await expect(usage.getByRole("meter")).toHaveAttribute("aria-valuenow", "100");
  await expect(usage.getByRole("meter")).toHaveAttribute("aria-valuetext", "108% used");
});

test("the credential check is disabled for a role without auth.manage, and names the capability", async ({ page }) => {
  await installFixtures(page, (path) => path === "/admin/auth/status" ? { ...fixture(path), capabilities: ["admin.read", "settings.read", "auth.read_metadata"] } : controlFixture(path));
  await page.goto("/admin/dashboard");
  const run = page.getByRole("button", { name: "Run credential check for every engine" });
  await expect(run).toBeDisabled();
  await expect(run).toHaveAttribute("title", "Read only. Changing this needs auth.manage.");
});

test("one Run credential check checks every switched-on engine in turn and goes on after a failure (P2-4)", async ({ page }) => {
  await installFixtures(page, controlFixture);
  const calls: string[] = [];
  let inFlight = 0, overlapped = false;
  await page.route(/\/admin\/runner\/run(-(claude|grok|kimi))?$/, async (route) => {
    const engine = route.request().url().match(/run-(\w+)$/)?.[1] ?? "codex";
    calls.push(engine);
    if (++inFlight > 1) overlapped = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
    inFlight--;
    // Claude fails; the loop still checks the engines after it.
    await route.fulfill({ json: engine === "claude" ? { status: "fail", engine, reason: "Claude credential rejected" } : { status: "ok", engine } });
  });
  await page.goto("/admin/dashboard");
  // The run button sits beside the credential check's word in the Fleet figures.
  const runner = page.getByTestId("health-runner");
  await expect(runner.getByTestId("state-word")).toHaveText("Ready");
  const engines = 4; // every engine of the control fixture is switched on
  const all = runner.getByRole("button", { name: "Run credential check for every engine" });
  await all.click();
  await expect(runner.getByRole("button", { name: "Checking credentials" })).toBeDisabled();
  await expect.poll(() => calls.length).toBe(engines);
  expect(calls[0]).toBe("codex");
  expect(calls).toContain("claude");
  expect(calls.indexOf("claude")).toBeLessThan(engines - 1);
  expect(overlapped).toBe(false);
  await expect(page.getByText("Claude credential rejected", { exact: true })).toBeVisible();
  await expect(all).toBeEnabled();
});

test("control navigation highlights mobile account destinations", async ({ page }) => {
  await page.goto("/admin/dashboard");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/account#appearance");
  const menu = page.getByRole("button", { name: "More: open navigation menu" });
  await expect(menu).toHaveAttribute("aria-current", "true");
  await menu.click();
  const sheet = page.getByRole("dialog", { name: "Navigation" });
  await expect(sheet.getByRole("link", { name: "My account", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(sheet.getByRole("link", { name: "Manual", exact: true })).toBeVisible();
  // Light and dark are switched in place, without leaving the menu for another page.
  await sheet.getByRole("button", { name: /^Appearance: / }).click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["Light", "Dark", "System"]);
});

test("Agent Messaging uses peer URL-backed operational views", async ({ page }) => {
  await page.goto("/admin/agent-messaging?view=conversations");
  await expect(page.getByRole("heading", { name: "Messaging", level: 1 })).toBeVisible();
  const section = (name: string) => page.getByRole("navigation", { name: "Messaging sections" }).getByRole("link", { name, exact: true });
  await expect(section("Conversations")).toHaveAttribute("aria-current", "page");

  // A conversation leads to its own deliveries, and the address and the filter both say so.
  await page.getByRole("button", { name: "agent:console ↔ agent:review", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Open delivery log", exact: true }).click();
  await expect(page).toHaveURL(/view=deliveries/);
  await expect(page).toHaveURL(/conversation_id=11111111-1111-4111-8111-111111111111/);
  await expect(section("Deliveries")).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Only one conversation", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Filter, 1 set", exact: true }).click();
  await expect(page.getByLabel("Conversation id", { exact: true })).toHaveValue("11111111-1111-4111-8111-111111111111");
  await page.keyboard.press("Escape");

  await section("Addresses").click();
  await expect(page).toHaveURL(/view=addresses/);
  await expect(page.getByRole("table", { name: "Addresses" })).toBeVisible();
  await expect(page.getByRole("button", { name: "agent:console", exact: true })).toBeVisible();
});

test("quota advice settings save centrally and survive reload", async ({ page }) => {
  let stored = { hard_fail: true, limit_percent: 95, week_partition: "off", advice: {
    mode: "ask", high_usage_percent: 85, projected_usage_percent: 100,
    min_pressure_gap: 20, max_age_minutes: 30, remember_day: true,
  } };
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/quota-mode") return undefined;
    if (body) { writes.push(body); stored = body as typeof stored; }
    return stored;
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/engines#quota-enforcement");
  const quotas = page.locator("#quotas"), suggest = page.locator("#quota-advice");
  const open = suggest.getByRole("button", { name: "Engine suggestion", exact: true });
  const age = suggest.getByLabel("Reading no older than (minutes)"), save = suggest.getByRole("button", { name: "Save", exact: true });
  const remember = quotas.getByRole("switch", { name: "Remembered choice", exact: true });
  // Closed, every rule says its value in words; no form lies open and nothing waits to be saved.
  await expect(quotas.getByRole("combobox", { name: "Action at the limit", exact: true })).toHaveText("Refuse new Codex sessions");
  await expect(page.locator("#quota-limit")).toContainText("95%");
  await expect(quotas.getByRole("combobox", { name: "Weekly allowance", exact: true })).toHaveText("Not split");
  await expect(quotas).toContainText("Codex only");
  await expect(suggest).toContainText("At 85% used, or on course for 100% at the reset.");
  await expect(quotas.getByRole("spinbutton")).toHaveCount(0);
  await expect(quotas).not.toContainText("Unsaved changes");
  await quotas.getByRole("button", { name: "About Action at the limit" }).hover();
  await expect(page.getByText("Claude, Grok and Kimi hosts warn")).toBeVisible();
  // A switch saves at once, and every write carries the complete rules.
  await remember.click();
  await expect.poll(() => writes.length).toBe(1);
  await expect(remember).toBeEnabled();
  expect(stored).toEqual({ hard_fail: true, limit_percent: 95, week_partition: "off", advice: {
    mode: "ask", high_usage_percent: 85, projected_usage_percent: 100,
    min_pressure_gap: 20, max_age_minutes: 30, remember_day: false,
  } });
  await open.click();
  await expect(age).toHaveValue("30");
  await expect(save).toBeDisabled();
  await suggest.getByRole("button", { name: "Only a hint", exact: true }).click();
  await suggest.getByLabel("High usage (%)", { exact: true }).fill("90");
  await age.fill("15");
  await expect(suggest).toContainText("Unsaved changes");
  await save.click();
  await expect(suggest).not.toContainText("Unsaved changes");
  await expect(save).toBeDisabled();
  await expect.poll(() => writes.length).toBe(2);
  expect(stored).toEqual({ hard_fail: true, limit_percent: 95, week_partition: "off", advice: {
    mode: "hint", high_usage_percent: 90, projected_usage_percent: 100,
    min_pressure_gap: 20, max_age_minutes: 15, remember_day: false,
  } });
  // A hint asks nothing, so there is no choice to remember.
  await expect(remember).toHaveCount(0);
  await page.reload();
  await expect(suggest).toContainText("Only a hint");
  await expect(suggest).toContainText("At 90% used");
  await page.setViewportSize({ width: 390, height: 844 });
  await open.click();
  await expect(age).toHaveValue("15");
  await suggest.getByRole("button", { name: "Ask", exact: true }).click();
  await save.click();
  await expect(remember).toBeVisible();
  await expect(remember).not.toBeChecked();
  await expect(save).toBeVisible();
  await expectNoSeriousAxeFindings(page);
});


test("the Overview's credential check shows no engine verdicts or Claude sign-in expiry: Accounts owns them (D-9)", async ({ page }) => {
  await installFixtures(page, controlFixture);
  await page.route("**/admin/runner", async (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ runner: { configured: true, ready: true, detail: "configured", engines: {
      claude: { state: "fail", last_check: "2026-09-17T11:00:00.000Z", last_error: "Claude credential rejected", login_expiry: { state: "expiring", expires_at: "2026-09-18T12:00:00.000Z", days_remaining: 3 } },
    } } }),
  }));
  await page.goto("/admin/dashboard");
  const runner = page.getByTestId("health-runner");
  await expect(runner.getByTestId("state-word")).toHaveText("Ready");
  await expect(runner).not.toContainText("Claude sign-in expires");
  await expect(runner).not.toContainText("/login");
  await expect(runner).not.toContainText("Claude credential rejected");
  await expect(runner.getByRole("button", { name: /More for the .* credential check/ })).toHaveCount(0);
});


for (const mode of ["triage", "manage"] as const) {
  test(`host approvals open on connected clients and drain in ${mode} mode`, async ({ page, context }) => {
    const clients = [page, await context.newPage()];
    let requests: Record<string, unknown>[] = [];
    const emitters: ((data: string) => void)[] = [];
    let reads = 0;
    const broadcast = (type: string, payload = {}) => {
      for (const emit of emitters) emit(JSON.stringify({ type, payload, ts: new Date().toISOString() }));
    };
    for (const client of clients) {
      await client.routeWebSocket("**/approvals-ws", (ws) => { ownerStream(ws); emitters.push((data) => ws.send(data)); });
      await installFixtures(client, (path) => {
        if (path === "/admin/hosts/insecure") return { hosts: [], domains: [], domains_active: 0 };
        if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/approvals-ws" };
        if (path === "/admin/insecure-approvals/pending") { reads++; return { requests }; }
        const match = path.match(/\/admin\/insecure-approvals\/(\d+)\/(approve|deny)$/);
        if (match) {
          requests = requests.filter((r) => r.id !== Number(match[1]));
          broadcast(match[2] === "approve" ? "insecure.approved" : "insecure.denied", { request_id: Number(match[1]) });
          return {};
        }
      });
      await client.goto("/admin/engines#defaults");
    }
    await expect.poll(() => emitters.length).toBe(2);
    await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
    const request = (id: number) => ({ id, host_id: id, fqdn: `host${id}.example.test`, status: "pending", live: true,
      requested_at: new Date().toISOString(), expires_at: new Date(Date.now() + 300_000).toISOString() });
    const refresh = async () => {
      const before = reads;
      broadcast("insecure.requested");
      await expect.poll(() => reads).toBeGreaterThanOrEqual(before + 2);
      // Observe the settled render, not only the state before the refetch.
      for (const client of clients) await client.waitForTimeout(200);
    };
    await refresh();
    for (const client of clients) await expect(client.getByRole("dialog")).toBeHidden();
    requests = [{ ...request(1), live: false }];
    await refresh();
    for (const client of clients) await expect(client.getByRole("dialog")).toBeHidden();
    requests = [{ ...request(1), expires_at: new Date(Date.now() - 1000).toISOString() }];
    await refresh();
    for (const client of clients) await expect(client.getByRole("dialog")).toBeHidden();
    // The same request becoming live must now open both clients.
    requests = [request(1)];
    broadcast("insecure.requested");
    for (const client of clients) {
      await expect(client.getByRole("dialog")).toContainText("host1.example.test");
      await client.keyboard.press("Escape");
      await expect(client.getByRole("dialog")).toBeHidden();
    }
    // Replacing an ID without increasing the count must reopen dismissed boxes.
    requests = [request(2)];
    broadcast("insecure.requested");
    for (const client of clients) {
      await expect(client.getByRole("dialog")).toContainText("host2.example.test");
      // "manage" answers the same queue in Host access, which the sidebar and links open.
      if (mode === "manage") {
        await client.keyboard.press("Escape");
        await expect(client.getByRole("dialog")).toBeHidden();
        await client.evaluate(() => window.dispatchEvent(new Event("codex:open-insecure-approvals")));
        await expect(client.getByRole("dialog", { name: "Host access" })).toBeVisible();
      }
    }
    requests = [...requests, request(3)];
    broadcast("insecure.requested");
    for (const client of clients) await expect(client.getByRole("dialog")).toContainText("host3.example.test");
    await page.getByRole("dialog").getByRole("button", { name: "Allow for 8 hours" }).first().click();
    for (const client of clients) await expect(client.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Deny access", exact: true })).toHaveCount(1);
    await page.getByRole("dialog").getByRole("button", { name: "Deny access", exact: true }).click();
    // Deny asks first, naming the host; its confirm says the same words as the button (C-9).
    const confirm = page.getByRole("dialog", { name: "Deny host3.example.test?" });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Deny access", exact: true }).click();
    // Both the approval popup and its denial confirmation must finish closing.
    for (const client of clients) await expect(client.locator('[role="dialog"]:visible')).toHaveCount(0);
    if (mode === "manage") {
      await page.evaluate(() => window.dispatchEvent(new Event("codex:open-insecure-approvals")));
      await expect(page.getByRole("dialog")).toContainText("No host is waiting for access.");
    }
  });
}

test("open access for all hosts stands in the navigation with its end, and leads to the row that closes it (C-12)", async ({ page }) => {
  // 14:30 local today, or one hour ahead if that has passed: the row names a clock time, not a countdown (D-14).
  const end = new Date();
  end.setHours(14, 30, 0, 0);
  if (end.getTime() <= Date.now() + 60_000) end.setTime(Date.now() + 3_600_000);
  const until = end.toISOString();
  await installFixtures(page, (path) => path === "/admin/hosts/insecure"
    ? { count: 0, active: 0, domains: [], domains_active: 0, fleet_window: { open: true, until, opened_at: new Date().toISOString() }, hosts: [] }
    : undefined);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/activity");
  const note = page.getByRole("complementary", { name: "Fleet workspace" }).getByTestId("shell-fleet-access");
  await expect(note).toBeVisible();
  // The browser's own clock words for that instant ("14:30", "02:30 PM"), as the shared time helper
  // writes them; the zone stays in the name. Late in the evening the end falls on the next day and
  // the date joins the time, so only the clock words are pinned.
  const [clock, zoned] = await page.evaluate((at) => [
    new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(at)),
    new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(new Date(at)),
  ], until);
  await expect(note).toContainText(/All hosts open until /);
  await expect(note).toContainText(clock);
  // The title is the contract's sentence with the zone (access.open_fleet, as on Android); the name
  // starts with the visible words (label in name).
  expect(await note.getAttribute("title")).toMatch(/^Open access for all hosts until /);
  expect((await note.getAttribute("title"))!.endsWith(zoned)).toBe(true);
  await expect(note).toHaveAccessibleName(/^All hosts open until .+ Open access for all hosts until /);
  // Plain status, not a warning (C1): no warning or danger tone, and no ticking seconds.
  await expect(note).not.toHaveClass(/warning|destructive|attention/);
  await expect(note).not.toContainText(/\d+m \d{2}s/);
  // It opens Host access at the row for all hosts, Close now in reach without another click.
  await note.click();
  const sheet = page.getByRole("dialog", { name: "Host access" });
  await expect(sheet).toBeVisible();
  const row = sheet.locator("#fleet-window");
  await expect(row).toBeInViewport();
  await expect(row).toContainText("Open until");
  await expect(row.getByRole("button", { name: "Close now" })).toBeEnabled();
  await expect(page).toHaveURL(/\/admin\/hosts$/);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  // Folded, the sidebar keeps the icon with the same name.
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(note).toBeVisible();
  await expect(note).toHaveAccessibleName(/^All hosts open until /);
  // A phone says it in one line above the tab bar.
  await page.setViewportSize({ width: 390, height: 844 });
  const phone = page.getByTestId("shell-fleet-access").locator("visible=true");
  await expect(phone).toHaveCount(1);
  await expect(phone).toContainText(clock);
});

test("open access on a host is plain status: nothing in the navigation; the access link opens Host access on a direct load", async ({ page }) => {
  const until = new Date(Date.now() + 600_000).toISOString();
  await installFixtures(page, (path) => path === "/admin/hosts/insecure"
    ? {
        count: 1, active: 1, domains: [], domains_active: 0, fleet_window: { open: false, until: null, opened_at: null },
        hosts: [{ id: 1, fqdn: "build-01.example.test", active: true, insecure_enabled_until: until, secure: false }],
      }
    : undefined);
  // It closes by itself, so nothing waits on the operator (C1): no row on any route.
  await page.goto("/admin/activity");
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  await expect(page.getByTestId("shell-fleet-access")).toHaveCount(0);
  // A directly loaded access link opens the sheet, then drops the parameter so
  // a reload does not reopen it.
  await page.goto("/admin/hosts?insecure=1");
  const sheet = page.getByRole("dialog", { name: "Host access" });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("No host is waiting for access.");
  await expect(sheet.getByRole("button", { name: "Close access of build-01.example.test" })).toBeEnabled();
  await expect(page).toHaveURL(/\/admin\/hosts$/);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Hosts", level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Host access: open for all hosts, extend or close one host, remove a domain, close everything", async ({ page }) => {
  const posts: Array<[string, unknown]> = [];
  const until = new Date(Date.now() + 600_000).toISOString();
  let fleet = false;
  await installFixtures(page, (path, body) => {
    if (body && /insecure/.test(path)) { posts.push([path, body]); if (path.endsWith("/insecure/window")) fleet = true; return {}; }
    if (path !== "/admin/hosts/insecure") return undefined;
    return {
      count: 1, active: 1, domains: [{ id: 5, domain: "lab.example.test", enabled_until: null }], domains_active: 1,
      fleet_window: fleet ? { open: true, until, opened_at: until } : { open: false, until: null, opened_at: null },
      hosts: [{ id: 1, fqdn: "build-01.example.test", active: true, insecure_enabled_until: until, secure: false }],
    };
  });
  await page.route("**/admin/hosts/1/insecure/disable", (route) => { posts.push(["/admin/hosts/1/insecure/disable", null]); return route.fulfill({ json: { status: "ok", data: {} } }); });
  await page.route("**/admin/insecure-domain-allows/5/revoke", (route) => { posts.push(["/admin/insecure-domain-allows/5/revoke", null]); return route.fulfill({ json: { status: "ok", data: {} } }); });
  await page.route("**/admin/hosts/insecure/disable-all", (route) => { posts.push(["/admin/hosts/insecure/disable-all", null]); return route.fulfill({ json: { status: "ok", data: {} } }); });
  await page.goto("/admin/hosts?insecure=1");
  const sheet = page.getByRole("dialog", { name: "Host access" });
  await sheet.getByRole("button", { name: "Extend", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Duration in minutes" }).fill("90");
  await page.getByRole("button", { name: "Extend", exact: true }).last().click();
  await expect.poll(() => posts.at(-1)).toEqual(["/admin/hosts/1/insecure/enable", { duration_minutes: 90 }]);
  await sheet.getByRole("button", { name: "Close access of build-01.example.test" }).click();
  await expect.poll(() => posts.at(-1)?.[0]).toBe("/admin/hosts/1/insecure/disable");
  await expect(sheet).toContainText("*.lab.example.test");
  await expect(sheet).toContainText("No end");
  await sheet.getByRole("button", { name: "Remove lab.example.test" }).click();
  await expect.poll(() => posts.at(-1)?.[0]).toBe("/admin/insecure-domain-allows/5/revoke");
  // Letting every host in asks once, and a cancel sends nothing (INT-4).
  const question = page.getByRole("dialog", { name: "Open access for all hosts?" });
  const openForAll = async () => {
    await sheet.getByRole("button", { name: "Open for all" }).click();
    await page.getByRole("menuitem", { name: "4 hours" }).click();
    await expect(question).toContainText("gets the fleet's sign-ins without asking, until ");
  };
  await openForAll();
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  expect(posts.at(-1)?.[0]).toBe("/admin/insecure-domain-allows/5/revoke");
  await openForAll();
  await question.getByRole("button", { name: "Open for all" }).click();
  await expect.poll(() => posts.at(-1)).toEqual(["/admin/hosts/insecure/window", { duration_minutes: 240 }]);
  // While every host is let in, closing one would only last until its next request.
  await expect(sheet.getByRole("button", { name: "Close access of build-01.example.test" })).toBeDisabled();
  await sheet.getByRole("button", { name: "Close all access" }).click();
  await expect.poll(() => posts.at(-1)?.[0]).toBe("/admin/hosts/insecure/disable-all");
});

test("Host access says what happened: a failure stays in its popover, an ended access is gone, Extend all counts", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "default" }));
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const open = (id: number, fqdn: string, minutes: number) => ({ id, fqdn, active: true, insecure_enabled_until: inMinutes(minutes), secure: false });
  let extended = 0;
  let requestsFail = false;
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/approvals-ws", (ws) => { ownerStream(ws); emit = (data) => ws.send(data); });
  await installFixtures(page, (path) => {
    if (path === "/admin/ws/info") return { enabled: true, url: "ws://127.0.0.1:4173/approvals-ws" };
    if (path === "/admin/hosts/insecure/extend") return { extended };
    if (path !== "/admin/hosts/insecure") return undefined;
    return {
      count: 3, active: 3, domains: [{ id: 5, domain: "lab.example.test", enabled_until: null }], domains_active: 1, fleet_window: { open: false, until: null, opened_at: null },
      hosts: [open(1, "build-01.example.test", 10), open(2, "build-02.example.test", 20), open(3, "over.example.test", -1)],
    };
  });
  await page.route("**/admin/hosts/1/insecure/enable", (route) => route.fulfill({ status: 409, json: { status: "error", message: "Host is trusted now" } }));
  await page.route("**/admin/insecure-approvals/pending", (route) => requestsFail
    ? route.fulfill({ status: 500, json: { status: "error", message: "The database did not answer in time." } })
    : route.fulfill({ json: { status: "ok", data: { requests: [{ id: 7, host_id: 4, fqdn: "asks.example.test", status: "pending", live: true, requested_at: inMinutes(0), expires_at: inMinutes(5) }] } } }));
  await page.goto("/admin/hosts?insecure=1");
  const sheet = page.getByRole("dialog", { name: "Host access" });
  await expect(sheet).toContainText("build-02.example.test");
  await expect(sheet).not.toContainText("over.example.test");
  await expect(sheet.getByRole("button", { name: "Notify me in the background" })).toBeVisible();

  await sheet.getByRole("button", { name: "Extend", exact: true }).first().click();
  const number = page.getByRole("spinbutton", { name: "Duration in minutes" });
  await number.fill("90");
  await page.getByRole("button", { name: "Extend", exact: true }).last().click();
  await expect(page.getByRole("alert").filter({ hasText: "Host is trusted now" })).toBeVisible();
  await expect(number).toHaveValue("90");
  await page.keyboard.press("Escape");

  await sheet.getByRole("button", { name: "Extend all" }).click();
  await expect(page.getByText("Every host is already open for longer")).toBeVisible();
  extended = 2;
  await sheet.getByRole("button", { name: "Extend all" }).click();
  await expect(page.getByText("Access of 2 hosts extended")).toBeVisible();

  // A failed refresh keeps the request that is waiting, with its answers.
  requestsFail = true;
  emit!(JSON.stringify({ type: "insecure.requested", payload: {}, ts: new Date().toISOString() }));
  await expect(sheet).toContainText("Could not refresh the requests: The database did not answer in time.");
  await expect(sheet.getByRole("group", { name: "Answer the access request from asks.example.test" }).getByRole("button", { name: "Allow for 8 hours" })).toBeEnabled();
});


test("Grok quick defaults honor model-specific effort and persist across reload", async ({ page }) => {
  const defaults = quickDefaults();
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/model-defaults/grok") return;
    if (body) { writes.push(body); Object.assign(defaults.grok, body); }
    return { ...defaults.grok };
  });
  await page.goto("/admin/engines#defaults");
  const grok = page.getByRole("region", { name: "Grok", exact: true });
  await engineTab(page, "Grok");
  const model = defaultChoice(grok, "Default model"), effort = defaultChoice(grok, "Effort");
  await expect(effort).toHaveText("High (default)");
  await chooseOption(effort, "Extra high");
  await defaultSaved(grok, "Effort");
  await chooseOption(model, "Grok 4.5");
  await expect(effort).toHaveText("High (default)");
  await defaultSaved(grok, "Default model");
  expect(await offeredBy(effort)).toEqual(["Low", "Medium", "High (default)"]);
  expect(writes).toEqual([{ model: "grok-4.6", reasoning_effort: "xhigh", context_window: 256_000 }, { model: "grok-4.5", reasoning_effort: "high", context_window: 256_000 }]);
  await page.reload();
  await expect(model).toHaveText("Grok 4.5");
});

test("Access shows the Grok text gateway and issues a scoped client key", async ({ page }) => {
  const writes: Array<{ path: string; body: unknown }> = [];
  await installFixtures(page, (path, body) => {
    if (body && (path.startsWith("/admin/grok/") || path === "/admin/api/surfaces/grok")) {
      writes.push({ path, body });
      if (path === "/admin/grok/keys") return { key: "fake-gateway-token", record: { id: 3, name: "Grok test", is_active: true, created_at: "2026-10-01T00:00:00Z", expires_at: null } };
      if (path.startsWith("/admin/grok/models/")) return { model: "grok-4.5", enabled: false };
      return { disabled: true };
    }
  });
  await page.goto("/admin/api-keys");
  await page.getByRole("button", { name: "Addresses", exact: true }).click();
  await expect(page.locator('[data-endpoint="grok"]').getByText(new URL("/grok/v1", page.url()).href, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Who answers", exact: true }).click();
  await page.getByRole("switch", { name: "Enable /grok/v1", exact: true }).click();
  const grok = page.locator("#grok-proxy");
  await grok.getByRole("button", { name: "Grok", exact: true }).click();
  await expect(grok.getByRole("switch", { name: "Grok 4.7 grok-4.7", exact: true })).toBeChecked();
  await grok.getByRole("switch", { name: "Grok 4.5 grok-4.5", exact: true }).click();
  await expect.poll(() => writes.some(w => w.path === "/admin/grok/models/grok-4.5/toggle")).toBe(true);
  await grok.getByRole("button", { name: "About Grok", exact: true }).focus();
  await expect(page.getByText("Grok cannot read images sent by an app.")).toBeVisible();
  // The filter of the list is the API a new key starts with.
  await page.goto("/admin/api-keys?api=grok");
  await page.getByRole("button", { name: "New key", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("radiogroup", { name: "API", exact: true }).getByRole("radio", { name: "Grok", exact: true })).toBeChecked();
  await dialog.getByRole("button", { name: /^More options/ }).click();
  await dialog.getByRole("radiogroup", { name: "Who answers", exact: true }).getByRole("radio", { name: "Grok", exact: true }).click();
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Grok test");
  await dialog.getByRole("button", { name: "Create key" }).click();
  await expect.poll(() => writes.some(w => w.path === "/admin/grok/keys")).toBe(true);
  expect(writes).toContainEqual({ path: "/admin/api/surfaces/grok", body: { disabled: true } });
  expect(writes).toContainEqual({ path: "/admin/grok/keys", body: { name: "Grok test", source: "emulated", backend_engine: "grok", expires_at: null } });
  expect(writes).toContainEqual({ path: "/admin/grok/models/grok-4.5/toggle", body: { enabled: false } });
});


test("engine deep links open the owning tab and row and scroll to the anchor", async ({ page }) => {
  await page.goto("/admin/engines#claude-client");
  await expect(page.getByRole("tab", { name: "Claude" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#claude-client")).toBeInViewport();
  // The anchor of one row lands on it, opened.
  await page.goto("/admin/engines#claude-status-line");
  await expect(page.getByRole("tab", { name: "Claude" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#claude-status-line").getByRole("button", { name: "Status line", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#claude-status-line")).toBeInViewport();
  await page.goto("/admin/engines?engine=grok");
  await expect(page.getByRole("tab", { name: "Grok" })).toHaveAttribute("aria-selected", "true");
  // The old address of an engine's collapsed Advanced block is the group of its options now, or
  // the "Expert" part of an engine that has no other.
  await page.goto("/admin/engines#kimi-advanced");
  await expect(page.getByRole("tab", { name: "Kimi Code" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#kimi-advanced")).toBeInViewport();
  // Sections that moved off this page keep their old bookmarks.
  await page.goto("/admin/engines#cxx-rollout");
  await expect(page).toHaveURL(/\/admin\/settings\?group=rollout#cxx-rollout$/);
  await expect(page.locator("#cxx-rollout")).toBeVisible();
});

test("engine master switch confirms both edges and reverts on cancel", async ({ page }) => {
  const writes: Array<{ path: string; body: unknown }> = [];
  const state = { grok: true, kimi: true };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/auth/status") return { ...fixture(path), capabilities: ["settings.read", "settings.manage"] };
    if (path === "/admin/engines/state") {
      const base = fixture(path) as { engines: Array<Record<string, unknown>> };
      return { engines: base.engines.map((row) => (row.engine === "grok" ? { ...row, enabled: state.grok } : row)) };
    }
    if (path === "/admin/engines/grok/state" && body) {
      writes.push({ path, body });
      state.grok = (body as { enabled: boolean }).enabled;
      return { ...fixture(path), enabled: state.grok, previous: !state.grok };
    }
  });
  await page.goto("/admin/engines#engine-state");
  await engineTab(page, "Grok");
  const grok = page.getByRole("switch", { name: "Grok (cgx)", exact: true });
  await expect(grok).toBeChecked();

  // Cancel must not leave the switch flipped.
  await grok.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Turn off Grok for the fleet?" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(grok).toBeChecked();
  expect(writes).toEqual([]);

  // Confirm disables, and the Grok section says so while staying editable.
  await grok.click();
  await page.getByRole("dialog").getByRole("button", { name: "Turn off Grok", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ path: "/admin/engines/grok/state", body: { enabled: false } });
  await expect(grok).not.toBeChecked();
  await expect(page.locator("#grok-defaults").getByText("The settings below apply once it is on again.")).toBeVisible();
  await expect(defaultChoice(page.locator("#grok-defaults"), "Default model")).toBeEnabled();
  // Off is said once, in plain text: no warning badge, and no green "Active" on an engine that is on.
  await expect(page.locator("#grok-defaults").getByText("Disabled fleet-wide")).toHaveCount(0);
  await expect(page.locator("#engine-state").getByTestId("engine-off-grok")).toBeVisible();
  await expect(page.locator("#grok-defaults").getByRole("link", { name: "Accounts", exact: true })).toHaveAttribute("href", /accounts\?engine=grok$/);

  // Enabling confirms too.
  await grok.click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Turn on Grok for the fleet?" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Turn on Grok", exact: true }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toEqual({ path: "/admin/engines/grok/state", body: { enabled: true } });
  await expect(grok).toBeChecked();
  await expect(page.locator("#grok-defaults").getByText("Active", { exact: true })).toHaveCount(0);
});

test("host engine switches support all seven combinations and preserve one enabled engine", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown>; overview: unknown };
  const host = { ...detail.host, engines: "grok", engines_list: ["grok"], grok_canonical_digest: "grok-auth", grok_client_version: "1.0.46", grok_wrapper_version: "2.4.0" };
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/hosts/1/engines" && body) {
      writes.push(body);
      const engines = (body as { engines: string[] }).engines;
      host.engines_list = engines; host.engines = engines.join(",");
      return { status: "ok" };
    }
    if (path === "/admin/hosts/1/detail") return { ...detail, host };
  });
  await page.goto("/admin/hosts/1");
  await expect(page.getByRole("switch", { name: "Grok engine", exact: true })).toBeChecked();
  await expect(page.getByRole("switch", { name: "Grok engine", exact: true })).toBeDisabled();
  const all = ["Codex", "Claude", "Grok", "Kimi Code"];
  for (const target of [["Codex", "Grok"], ["Codex"], ["Codex", "Claude"], ["Claude"], ["Claude", "Grok"], all, ["Grok"]]) {
    for (const name of target) { const control = page.getByRole("switch", { name: `${name} engine`, exact: true }); if (!await control.isChecked()) await control.click(); await expect(control).toBeChecked(); }
    for (const name of all.filter(name => !target.includes(name))) {
      const control = page.getByRole("switch", { name: `${name} engine`, exact: true });
      // Turning an engine off ends its agent work now, so it asks first.
      if (await control.isChecked()) { await control.click(); await page.getByRole("dialog").getByRole("button", { name: `Turn off ${name}`, exact: true }).click(); }
      await expect(control).not.toBeChecked();
    }
    if (target.length === 1) await expect(page.getByRole("switch", { name: `${target[0]} engine`, exact: true })).toBeDisabled();
  }
  expect(writes.length).toBeGreaterThanOrEqual(7);
  // An engine's own model and version open under its row.
  await page.getByTestId("host-engine-grok").getByRole("button", { name: /Grok/ }).first().click();
  await expect(page.getByTestId("host-engine-grok").getByRole("combobox", { name: "Model", exact: true })).toBeVisible();
});


test("Grok host provisioning names its missing credentials and opens subscription upload", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown>; overview: unknown };
  const host = {
    ...detail.host, fqdn: "grok-new.example.test", engines: "grok", engines_list: ["grok"],
    last_refresh: null, claude_last_refresh: null, grok_last_refresh: null,
    last_cron_check: null, grok_canonical_digest: null,
  };
  let registered: unknown;
  await installFixtures(page, (path, body) => {
    if (path === "/admin/setup/status") return {
      ...fixture(path), default_engines: ["grok"],
      canonical_auth: { codex: true, claude: true, grok: false, kimi: false },
    };
    if (path === "/admin/hosts/register") {
      registered = body;
      return { host, installer: { command: "printf 'fake Grok installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    }
    if (path === "/admin/hosts/1/detail") return { ...detail, host };
  });
  await page.goto("/admin/hosts?dialog=new-host");
  const sheet = page.getByRole("dialog", { name: "Add host" });
  await expect(sheet.getByRole("checkbox", { name: /^Grok/ })).toBeChecked();
  await sheet.getByLabel("Hostname (FQDN)").fill("grok-new.example.test");
  await sheet.getByRole("button", { name: "Add host", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Host added", exact: true })).toBeVisible();
  expect(registered).toMatchObject({ engines: ["grok"] });
  await expect(page.getByRole("heading", { name: "No Grok account yet" })).toBeVisible();
  await expect(page.getByText("The host can sync once the fleet has one.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add Grok sign-in", exact: true }).click();
  await expect(page.getByText("Grok subscription sign-in JSON", { exact: true })).toBeVisible();
  await expect(page.getByText("ChatGPT session auth JSON", { exact: true })).toHaveCount(0);
});

test("setup saves a Grok-only fleet choice and offers subscription credentials", async ({ page }) => {
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/setup/status") return {
      setup_complete: true, critical_complete: true, owner_created: true, checks: [], next_actions: [],
      canonical_auth: { codex: false, claude: false, grok: false, kimi: false }, default_engines: ["codex"],
      wizard: { engines: null, last_step: "engines", completed_at: null, dismissed_at: null },
    };
    if (path === "/admin/setup/wizard") { writes.push(body); return {}; }
  });
  await page.goto("/admin/setup?step=engines");
  await page.getByRole("checkbox", { name: "Codex", exact: true }).click();
  const grok = page.getByRole("checkbox", { name: "Grok", exact: true });
  await expect(grok).not.toBeChecked();
  await grok.click();
  await expect(grok).toBeChecked();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Add your accounts", exact: true })).toBeVisible();
  await expect(page.getByText("Grok subscription sign-in JSON", { exact: true })).toBeVisible();
  await expect(page.getByText("xAI API key", { exact: true })).toHaveCount(0);
  expect(writes).toContainEqual({ last_step: "auth", engines: ["grok"] });
});

test("setup credentials name each engine's state and show the runner banner only where the runner cannot check", async ({ page }) => {
  await installFixtures(page, path => {
    if (path === "/admin/setup/status") return {
      setup_complete: true, critical_complete: true, owner_created: true, checks: [], next_actions: [], warnings: [],
      canonical_auth: { codex: false, claude: false, grok: true, kimi: false },
      // SETUP-06: a stored credential is not "not added" just because it is not verified.
      credentials: { codex: "failed", claude: "pending", grok: "verified", kimi: "none" },
      // SETUP-01: the runner's own health per engine, independent of the credential verdicts above.
      runner_health: { codex: "ok", claude: "fail", grok: "ok", kimi: "ok" },
      default_engines: ["codex", "claude", "grok", "kimi"],
      wizard: { engines: ["codex", "claude", "grok", "kimi"], last_step: "auth", completed_at: null, dismissed_at: null },
    };
  });
  await page.goto("/admin/setup?step=auth");
  const panel = (engine: string) => page.getByTestId(`setup-auth-${engine}`);
  await expect(panel("codex").getByText("Sign-in failed", { exact: true })).toBeVisible();
  await expect(panel("codex")).toContainText("failed its check with the provider");
  await expect(panel("claude").getByText("Waiting for check", { exact: true })).toBeVisible();
  await expect(panel("grok").getByText("Verified", { exact: true })).toBeVisible();
  await expect(panel("kimi").getByText("Not connected yet", { exact: true })).toBeVisible();
  await expect(page.getByText("Not added yet")).toHaveCount(0);
  // A failed credential is not a runner outage: only Claude, whose runner check is unhealthy, gets the banner.
  await expect(panel("claude").getByText("The auth runner cannot check Claude credentials")).toBeVisible();
  await expect(panel("codex").getByText(/auth runner cannot check/)).toHaveCount(0);
  await expect(page.getByText(/auth runner cannot check/)).toHaveCount(1);
});

test("messaging shows all sixteen engine directions", async ({ page }) => {
  await installFixtures(page, path => {
    if (path !== "/admin/agent-messaging/state") return;
    return { ...fixture(path), directions: ["codex", "claude", "grok", "kimi"].flatMap(source_engine =>
      ["codex", "claude", "grok", "kimi"].map(target_engine => ({ source_engine, target_engine, total: 1, pending: 0, completed: 1, dead: 0, ambiguous: 0 }))) };
  });
  await page.goto("/admin/agent-messaging");
  await page.getByRole("button", { name: "Messaging options", exact: true }).click();
  const matrix = page.getByRole("region", { name: "Traffic by engine" });
  const names: Record<string, string> = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" };
  // Each cell names its direction and says how many messages went that way.
  for (const source of ["codex", "claude", "grok", "kimi"]) for (const target of ["codex", "claude", "grok", "kimi"]) {
    await expect(matrix.getByRole("cell", { name: `${names[source]} → ${names[target]} 1`, exact: true })).toBeVisible();
  }
});

// API keys puts the daily list of app keys first; who answers and the provider keys are tabs of their own.
const appKey = (id: number, name: string) => ({ id, name, key_prefix: `sk-cdx-test${id}`, is_active: true, use_count: 0, created_at: "2026-10-01T00:00:00Z", last_used_at: null, expires_at: null });
const keySearch = (page: Page) => page.getByRole("textbox", { name: "Search app keys" });
/** The API of a new key, in the sheet that makes one. */
const newKeyApi = (page: Page, name: string) => page.getByRole("dialog").getByRole("radiogroup", { name: "API", exact: true }).getByRole("radio", { name, exact: true });

test("Access keeps keys visible, copies endpoints and preserves the vendor filter", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await installFixtures(page, (path, body) => {
    if (body) return;
    if (path === "/admin/openai/keys") return [appKey(1, "CI runner")] as unknown as Record<string, unknown>;
    if (path === "/admin/claude/keys") return [appKey(2, "Docs bot")] as unknown as Record<string, unknown>;
    if (path === "/admin/api/surfaces") {
      const data = fixture(path) as { surfaces: Array<Record<string, unknown>> };
      return { ...data, surfaces: data.surfaces.map(row => row.surface === "openai" || row.surface === "anthropic" ? { ...row, key_count: 1 } : row) };
    }
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/api-keys");
  await expect(page.getByRole("heading", { name: "API keys", exact: true })).toBeInViewport();
  await expect(keySearch(page)).toBeVisible();
  await expect(page.getByRole("switch", { name: /^API traffic/ })).not.toBeVisible();
  const changeRoute = page.getByRole("button", { name: "OpenAI: change who answers /v1", exact: true });
  await expect(changeRoute).not.toBeVisible();
  await page.getByRole("button", { name: "Addresses", exact: true }).click();
  await page.getByRole("button", { name: "Copy /anthropic/v1 URL", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(new URL("/anthropic/v1", page.url()).href);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("tab", { name: "Who answers", exact: true }).click();
  await expect(changeRoute).toBeVisible();
  // The number of its keys leads from an API to the list, narrowed to that API.
  await page.getByRole("button", { name: "1 app key for the Anthropic API", exact: true }).click();
  const narrowed = page.getByRole("button", { name: "Filter, 1 set", exact: true });
  await expect(narrowed).toBeVisible();
  await expect(page.getByRole("button", { name: "Docs bot", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "CI runner", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Who answers", exact: true }).click();
  await expect(changeRoute).toBeVisible();
  await expect(keySearch(page)).not.toBeVisible();
  await page.getByRole("tab", { name: "App keys", exact: true }).click();
  await expect(narrowed).toBeVisible();
  await expect(page.getByRole("button", { name: "CI runner", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "New key", exact: true }).click();
  await expect(newKeyApi(page, "Anthropic")).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 10000 });
  await expectNoSeriousAxeFindings(page);
  await page.screenshot({ path: "test-results/access-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/api-keys");
  await expect(keySearch(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "CI runner", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/access-mobile.png", fullPage: true });
});

test("Access resolves legacy API anchors and the new-key deep link", async ({ page }) => {
  for (const [anchor, target] of [["service-availability", "#api-state-toggle"], ["exposed-apis", "#api-backend-openai"], ["claude-proxy", "#claude-model"], ["grok-proxy", "#grok-proxy-model"]]) {
    await page.goto(`/admin/api-keys#${anchor}`);
    await expect(page).toHaveURL(new RegExp(`/admin/api-keys\\?tab=routing#${anchor}$`));
    await expect(page.locator(target)).toBeVisible();
    await expect(page.getByRole("tab", { name: "Who answers", exact: true })).toHaveAttribute("aria-selected", "true");
  }
  await page.goto("/admin/api-keys?dialog=new&engine=grok");
  await expect(newKeyApi(page, "Grok")).toBeChecked();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page).not.toHaveURL(/dialog=new/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "App keys", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("Access reports disabled and rerouted backends without changing key namespaces", async ({ page }) => {
  await installFixtures(page, (path, body) => {
    if (path === "/admin/openai/keys" && !body) return [appKey(1, "CI runner")] as unknown as Record<string, unknown>;
    if (path === "/admin/api/surfaces") {
      const data = fixture(path) as { surfaces: Array<Record<string, unknown>> };
      return { ...data, surfaces: data.surfaces.map(row => row.surface === "openai" ? { ...row, backend: "grok", key_count: 1 } : row.surface === "anthropic" ? { ...row, disabled: true } : row) };
    }
    if (path === "/admin/engines/state") {
      const data = fixture(path) as { engines: Array<Record<string, unknown>> };
      return { engines: data.engines.map(row => ({ ...row, enabled: row.engine !== "grok" })) };
    }
  });
  await page.goto("/admin/api-keys");
  await page.getByRole("button", { name: "Addresses", exact: true }).click();
  await expect(page.locator('[data-endpoint="openai"]')).toContainText("Default engine off");
  await expect(page.locator('[data-endpoint="anthropic"]').getByText("Off", { exact: true })).toBeVisible();
  await expect(page.locator('[data-endpoint="grok"]')).toContainText("Default engine off");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Grok answers the OpenAI API, and its key is still a key of the OpenAI API.
  await page.getByRole("tab", { name: "Who answers", exact: true }).click();
  await page.getByRole("button", { name: "1 app key for the OpenAI API", exact: true }).click();
  await expect(page).toHaveURL(/[?&]api=openai\b/);
  await expect(page.getByRole("row").filter({ has: page.getByRole("button", { name: "CI runner", exact: true }) }).getByRole("cell", { name: "OpenAI", exact: true })).toBeVisible();
  await installFixtures(page, path => path === "/admin/api/state" ? { disabled: true } : undefined);
  await page.reload();
  await expect(page.getByRole("heading", { name: "All API traffic is off" })).toBeVisible();
  await page.getByRole("button", { name: "Addresses", exact: true }).click();
  await expect(page.locator('[data-endpoint="openai"]')).toContainText("All traffic off");
});

test("Access reports query errors instead of claiming access is enabled", async ({ page }) => {
  await page.route("**/admin/engines/state", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "status unavailable" }) }));
  await page.goto("/admin/api-keys");
  await page.getByRole("button", { name: "Addresses", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not check the APIs" })).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-endpoint="openai"]')).toContainText("Status unavailable");
  await page.route("**/admin/api/surfaces", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "endpoints unavailable" }) }));
  await page.reload();
  await page.getByRole("button", { name: "Addresses", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not load the addresses: endpoints unavailable" })).toBeVisible({ timeout: 15000 });
});

test("Access retains search, toggle and revoke for issued keys", async ({ page }) => {
  let rows = [{ id: 7, name: "CI runner", key_prefix: "sk-cdx-test", is_active: true, use_count: 12, created_at: "2026-10-01T00:00:00Z", last_used_at: null, expires_at: null }];
  const writes: string[] = [];
  await page.route("**/admin/openai/keys**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "POST") { rows[0].is_active = route.request().postDataJSON().active; writes.push(path); }
    if (route.request().method() === "DELETE") { rows = []; writes.push(path); }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(path.endsWith("/keys") ? rows : { status: "ok" }) });
  });
  await page.goto("/admin/api-keys");
  await expect(page.getByRole("cell", { name: /^CI runner/ })).toBeVisible();
  await keySearch(page).fill("nothing");
  await expect(page.getByText("Nothing matches “nothing”")).toBeVisible();
  await keySearch(page).fill("");
  await page.getByRole("button", { name: "Turn off CI runner", exact: true }).click();
  await expect.poll(() => writes).toContain("/admin/openai/keys/7/toggle");
  await expect(page.getByRole("button", { name: "Turn on CI runner", exact: true })).toBeVisible();
  // A refused switch goes back and says so in its row, with the way to try it again.
  let refuse = true;
  await page.route("**/admin/openai/keys/7/toggle", route => refuse ? route.fulfill({ status: 409, json: { status: "error", message: "The key changed on the server." } }) : route.fallback());
  const runner = page.getByRole("row").filter({ hasText: "CI runner" });
  await runner.getByRole("button", { name: "Turn on CI runner", exact: true }).click();
  await expect(runner.getByRole("alert")).toContainText("Could not turn the key on: The key changed on the server.");
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(runner.getByRole("button", { name: "Turn on CI runner", exact: true })).toBeVisible();
  refuse = false;
  await runner.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(runner.getByRole("button", { name: "Turn off CI runner", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  // In the key's sheet the same switch is part of the draft: it is saved with the rest, or discarded.
  await page.getByRole("button", { name: "CI runner", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "CI runner" });
  const before = writes.length;
  await sheet.getByRole("switch", { name: "Apps can use this key" }).click();
  await expect(sheet.getByRole("switch", { name: "Apps can use this key" })).not.toBeChecked();
  expect(writes.length).toBe(before);
  await sheet.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect(writes.slice(before)).toEqual(["/admin/openai/keys/7/toggle"]);
  await expect(page.getByRole("button", { name: "Turn on CI runner", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Revoke CI runner", exact: true }).click();
  await page.getByRole("dialog", { name: "Revoke CI runner?" }).getByRole("button", { name: "Revoke key", exact: true }).click();
  await expect.poll(() => writes).toContain("/admin/openai/keys/7");
  await expect(page.getByText("No app keys yet")).toBeVisible();
});

test("Access configuration saves routing and backend defaults and supports keyboard navigation", async ({ page }) => {
  const writes: Array<{ path: string; body: unknown }> = [];
  await installFixtures(page, (path, body) => {
    if (body && ["/admin/api/surfaces/openai", "/admin/claude/settings", "/admin/grok/settings", "/admin/api/state"].includes(path)) {
      writes.push({ path, body });
      return body as Record<string, unknown>;
    }
    if (path === "/admin/openai/keys" && !body) return [appKey(1, "CI runner")] as unknown as Record<string, unknown>;
    if (path === "/admin/claude/keys" && !body) return [appKey(2, "Docs bot")] as unknown as Record<string, unknown>;
  });
  await page.goto("/admin/api-keys#configuration");
  await page.getByRole("button", { name: "OpenAI: change who answers /v1", exact: true }).click();
  await page.getByRole("dialog").getByRole("radio", { name: "Claude", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect.poll(() => writes).toContainEqual({ path: "/admin/api/surfaces/openai", body: { backend: "claude" } });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  for (const [engine, label, model, option] of [["claude", "Claude", "claude-opus-5-6", "Opus 5.6"], ["grok", "Grok", "grok-4.7", "Grok 4.7"]] as const) {
    const row = page.locator(`#${engine}-proxy`);
    // Grok's row opens for the models apps may use; Claude has only the one choice, in the row itself.
    if (engine === "grok") await row.getByRole("button", { name: label, exact: true }).click();
    await row.getByRole("combobox", { name: `Standard model of ${label}`, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
    await expect.poll(() => writes).toContainEqual({ path: `/admin/${engine}/settings`, body: { default_model: model } });
  }
  await page.getByRole("switch", { name: "API traffic: On" }).click();
  await page.getByRole("dialog", { name: "Turn off all API traffic?" }).getByRole("button", { name: "Turn off API traffic" }).click();
  await expect.poll(() => writes).toContainEqual({ path: "/admin/api/state", body: { disabled: true } });
  // The closing dialog hands focus back to its trigger; let it finish before moving focus.
  await expect(page.getByRole("dialog", { name: "Turn off all API traffic?" })).toHaveCount(0);
  // Arrow keys move between the tabs and select them.
  await page.getByRole("tab", { name: "Who answers", exact: true }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "App keys", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/\/admin\/api-keys$/);
  // The filter works without a mouse as well.
  await page.getByRole("button", { name: "Filter", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("radiogroup", { name: "API", exact: true }).getByRole("radio", { name: "Anthropic", exact: true }).focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Filter, 1 set", exact: true })).toBeFocused();
  await expect(page.getByRole("button", { name: "Docs bot", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "CI runner", exact: true })).toHaveCount(0);
});

test("the appearance is a choice of this browser: it applies at once, survives a reload and is never sent", async ({ page }) => {
  const writes: unknown[] = [];
  const stored = () => page.evaluate(() => localStorage.getItem("codex.theme"));
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await installFixtures(page, (path, body) => {
    if (path !== "/admin/theme") return;
    if (body) writes.push(body);
    // What the server keeps for the fleet does not win over a choice made here.
    return { theme: "auto" };
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/admin/dashboard");
  await expect(page.locator("html")).toHaveClass(/dark/);
  // Light, dark or the system's choice is one visible button at the foot of the sidebar.
  const appearance = page.getByRole("button", { name: /^Appearance: / });
  for (const choice of ["Light", "Dark"]) {
    await appearance.click();
    await expect(page.getByRole("menuitemradio", { name: choice, exact: true })).toBeVisible();
    await page.getByRole("menuitemradio", { name: choice, exact: true }).click();
    await expect.poll(() => page.locator("html").evaluate(el => el.classList.contains("dark"))).toBe(choice === "Dark");
    expect(await stored()).toBe(choice.toLowerCase());
    await expect(appearance).toHaveAccessibleName(`Appearance: ${choice}`);
    await page.reload();
    await expect(appearance).toHaveAccessibleName(`Appearance: ${choice}`);
    await expect.poll(() => page.locator("html").evaluate(el => el.classList.contains("dark"))).toBe(choice === "Dark");
  }
  await page.goto("/admin/account#appearance");
  await expect(page.getByRole("radio", { name: /Dark/ })).toBeChecked();
  await appearance.click();
  await page.getByRole("menuitemradio", { name: "Light", exact: true }).click();
  await expect(page.getByRole("radio", { name: /Light/ })).toBeChecked();
  // Selection updates the theme before the closing menu releases its focus
  // scope. Wait for removal before opening it with the keyboard.
  await expect(page.getByRole("menuitemradio", { name: "Light", exact: true })).toHaveCount(0);
  await appearance.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Light", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemradio", { name: "Dark", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemradio", { name: "System", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("radio", { name: /System/ })).toBeChecked();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.reload();
  await expect(page.getByRole("radio", { name: /System/ })).toBeChecked();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  // The palette's command is the same choice.
  await page.keyboard.press("Control+K");
  await page.getByRole("combobox", { name: "Search fleet and commands" }).fill("Dark theme");
  await page.getByRole("option", { name: /^Dark theme/ }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/dark/);
  expect(writes).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("a browser in which nobody chose an appearance starts with the fleet's, and a viewer may change it", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/theme") return { theme: "dark" };
    if (path === "/admin/auth/status") return { ...fixture(path), roles: ["viewer"], capabilities: ["admin.read"] };
    return undefined;
  });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/admin/account#appearance");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByRole("radio", { name: "Dark", exact: true })).toBeChecked();
  await page.getByRole("radio", { name: "Light", exact: true }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.reload();
  await expect(page.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
});


test("Add host: key 8 (Kimi) and key 9 (Remote starts) stay independent, and Add another starts clean", async ({ page }) => {
  const registrations: Record<string, unknown>[] = [];
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/hosts/register") {
      registrations.push(body as Record<string, unknown>);
      return { host: detail.host, installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    }
  });
  await page.goto("/admin/hosts?dialog=new-host");
  const sheet = page.getByRole("dialog", { name: "Add host" });
  const add = sheet.getByRole("button", { name: "Add host", exact: true });
  const daemon = page.getByRole("switch", { name: "Remote starts", exact: true });
  await expect(daemon).not.toBeChecked();
  await page.getByLabel("Hostname (FQDN)").fill("daemon.example.test");
  await daemon.focus();
  const kimi = page.getByRole("checkbox", { name: /^Kimi/ });
  await expect(kimi).not.toBeChecked();
  await page.keyboard.press("8");
  await expect(kimi).toBeChecked();
  await expect(daemon).not.toBeChecked();
  await page.keyboard.press("9");
  await expect(daemon).toBeChecked();
  await expect(page.getByText("Requires root and enabled Agent Messaging.", { exact: false })).toBeVisible();
  await add.click();
  await expect(page.getByRole("heading", { name: "Host added", exact: true })).toBeVisible();
  expect(registrations[0]).toMatchObject({ daemon_enabled: true, secure: true });
  expect(registrations[0].engines).toContain("kimi");
  await expect(page.getByText("Remote starts are on.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Add another", exact: true }).click();
  await expect(daemon).not.toBeChecked();
  await daemon.click();
  await expect(daemon).toBeChecked();
  await daemon.click();
  await expect(daemon).not.toBeChecked();
  await page.getByLabel("Hostname (FQDN)").fill("regular.example.test");
  await add.click();
  await expect(page.getByRole("heading", { name: "Host added", exact: true })).toBeVisible();
  expect(registrations[1]).toMatchObject({ daemon_enabled: false });
  await expect(page.getByText("Remote starts are on.", { exact: false })).toHaveCount(0);
});


test("Add host: Enter on Cancel cancels, Enter in the name adds", async ({ page }) => {
  const added: unknown[] = [];
  await installFixtures(page);
  await page.route("**/admin/hosts/register", (route) => { added.push(route.request().postDataJSON()); return route.fulfill({ status: 500, json: { status: "error", message: "Not today" } }); });
  await page.goto("/admin/hosts?dialog=new-host");
  const sheet = page.getByRole("dialog", { name: "Add host" });
  const name = sheet.getByRole("textbox", { name: /hostname/i });
  await name.fill("new-01.example.test");
  const cancel = sheet.getByRole("button", { name: "Cancel", exact: true });
  await cancel.focus();
  await cancel.press("Enter");
  await expect(sheet).toHaveCount(0);
  expect(added).toEqual([]);
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await name.fill("new-01.example.test");
  await name.press("Enter");
  await expect.poll(() => added.length).toBe(1);
});

test("Add host refuses a registered name, links the host and sends create_only (D-3)", async ({ page }) => {
  const registrations: Record<string, unknown>[] = [];
  await installFixtures(page);
  await page.route("**/admin/hosts/register", async (route) => {
    registrations.push(route.request().postDataJSON() as Record<string, unknown>);
    // A name the loaded list does not show yet: the server is the guard.
    return route.fulfill({ status: 409, json: { status: "error", code: "host_fqdn_conflict", message: "Host \"late.example.test\" is already registered", host_id: 5, fqdn: "late.example.test" } });
  });
  await page.goto("/admin/hosts?dialog=new-host");
  const name = page.getByLabel("Hostname (FQDN)");
  const submit = page.getByRole("dialog", { name: "Add host" }).getByRole("button", { name: "Add host", exact: true });
  await name.fill(" Console.Example.Test ");
  await expect(page.getByRole("status").filter({ hasText: "is already registered. Open host to renew its key." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open host", exact: true })).toHaveAttribute("href", "/admin/hosts/1");
  await expect(name).toHaveAttribute("aria-describedby", /fqdn-existing/);
  await expect(submit).toBeDisabled();
  await expect(page.getByRole("button", { name: "Replace key and reinstall" })).toHaveCount(0);
  expect(registrations).toHaveLength(0);

  await name.fill("late.example.test");
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => registrations.length).toBe(1);
  expect(registrations[0]).toMatchObject({ fqdn: "late.example.test", create_only: true });
  await expect(page.getByRole("status").filter({ hasText: "is already registered. Open host to renew its key." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open host", exact: true })).toHaveAttribute("href", "/admin/hosts/5");
  await expect(page.getByRole("heading", { name: "Host added" })).toHaveCount(0);
});

test("Renew key on the host page asks for the exact name and shows the new install command (D-3)", async ({ page }) => {
  const renewals: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/hosts/1/rotate-key") {
      renewals.push(body);
      return { host: { id: 1, fqdn: "console.example.test" }, installer: { token: "t", mode: "codex", label: "Codex installer", url: "https://example.org/install/t", command: "printf 'renewed installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    }
  });
  await page.goto("/admin/hosts/1");
  await page.getByRole("button", { name: "More host actions" }).click();
  await page.getByRole("menuitem", { name: "Renew key…" }).click();
  const confirm = page.getByRole("dialog", { name: "Renew the key of this host?" });
  await expect(confirm).toContainText("The current key stops working at once");
  const go = confirm.getByRole("button", { name: "Renew key", exact: true });
  await expect(go).toBeDisabled();
  await confirm.getByRole("textbox").fill("console.example.test");
  await go.click();
  await expect.poll(() => renewals).toEqual([{ fqdn: "console.example.test" }]);
  const dialog = page.getByRole("dialog", { name: "Install command" });
  // The install dialog shows the command in the same live-progress block as Add host (D-22).
  await expect(dialog).toContainText("printf 'renewed installer'");
});

test("a new hostname asks for its name before the result view deletes it", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  await installFixtures(page, (path) => {
    if (path === "/admin/hosts/register") return { host: { ...detail.host, fqdn: "fresh.example.test" }, installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
  });
  await page.goto("/admin/hosts?dialog=new-host");
  await page.getByLabel("Hostname (FQDN)").fill("fresh.example.test");
  await page.getByRole("dialog", { name: "Add host" }).getByRole("button", { name: "Add host", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Host added", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Delete host…", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete fresh.example.test?" });
  await expect(confirm).toContainText("Removes the registration you just created");
  await expect(confirm.getByRole("button", { name: "Delete host", exact: true })).toBeDisabled();
});

test("setup host registration offers the same optional persistent daemon", async ({ page }) => {
  let registered: unknown;
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  // A host that was just added has not reported anything yet.
  const fresh = { ...detail.host, fqdn: "setup-daemon.example.test", last_refresh: null, claude_last_refresh: null, grok_last_refresh: null, kimi_last_refresh: null, last_cron_check: null, installer_used_at: null };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/hosts/register") {
      registered = body;
      return { host: fresh, installer: { command: "printf 'fake installer'", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    }
    if (path === "/admin/hosts/1/detail") return { ...detail, host: fresh };
  });
  await page.goto("/admin/setup?step=host");
  const daemon = page.getByRole("switch", { name: "Remote starts", exact: true });
  await expect(daemon).not.toBeChecked();
  await daemon.click();
  await page.getByLabel("Hostname (FQDN)").fill("setup-daemon.example.test");
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await expect.poll(() => registered).toMatchObject({ daemon_enabled: true, fqdn: "setup-daemon.example.test" });
  await expect(page.getByText("printf 'fake installer'", { exact: false }).first()).toBeVisible();
});
