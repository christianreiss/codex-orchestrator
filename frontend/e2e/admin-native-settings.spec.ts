import { installOwnerUpdates, ownerStream } from "./owner-stream";
import { fixture as adminFixture, installFixtures } from "./admin-fixtures";
import { expect, test, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { chooseOption } from "./select-option";

type Engine = "codex" | "claude" | "grok" | "kimi";
type Config = { status: "ok" | "missing"; revision: string | null; sha256?: string; settings: Record<string, unknown>; content?: string; validation_error?: { code: "validation_failed"; message: string; param?: string } };
const LABEL: Record<Engine, string> = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" };
/** /engines shows one engine per tab; the tab lives in the URL and survives a reload. */
async function selectEngine(page: Page, engine: Engine) {
  const tab = page.getByRole("tab", { name: LABEL[engine] });
  await expect(tab).toBeVisible();
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}
/** Opens a settings row by its name, in place; an open one stays open. */
async function openRow(row: Locator, name: string) {
  const button = row.getByRole("button", { name, exact: true });
  await expect(button).toBeVisible();
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
}
/** Unfolds the "Expert" part at the end of an engine's page. */
async function openExpert(page: Page, engine: Engine) {
  const button = page.locator(`#${engine}-expert`).getByRole("button", { name: /^Expert/ });
  await expect(button).toBeVisible();
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
}
/**
 * The native settings are the last row of an engine's "Expert" part.
 * Opens each listed engine's editor and leaves the first one's tab selected.
 */
async function openNative(page: Page, engines: Engine[] = ["codex"]) {
  for (const engine of [...engines.slice(1), engines[0]!]) {
    await selectEngine(page, engine);
    await openExpert(page, engine);
    await openRow(page.locator(`#${engine}-native-settings`), "Native settings");
  }
}
/** Reaches a button of the editor with the Tab key alone. */
async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 6 && !(await target.evaluate((el) => el === document.activeElement)); step++) await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}
function state() {
  const configs = Object.fromEntries((["codex", "claude", "grok", "kimi"] as Engine[]).map(engine => [engine, {
    status: "ok", revision: "1", sha256: "a".repeat(64), settings: {
      model: `${engine}-current`, native_settings: { language: "en" },
      ...(engine === "claude" ? { effortLevel: "high", statusLine: { type: "command", command: "old", padding: 2 }, hooks: { Stop: [{ hooks: [{ type: "http", url: "https://example.test/hook" }] }] } } : {}),
    },
  }])) as Record<Engine, Config>;
  return { configs, writes: [] as { engine: Engine; body: Record<string, unknown> }[], renders: [] as Engine[], fail: "", storeFail: "", race: false,
    beforeMutation: undefined as ((engine: Engine, operation: "render" | "store") => Promise<void>) | undefined };
}
async function fixture(page: Page, shared: ReturnType<typeof state>, manage = true) {
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/native-settings-ws", ws => { ownerStream(ws); emit = data => ws.send(data); });
  await page.route("**/admin/**", async route => {
    const req = route.request();
    if (!req.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "owner", roles: [manage ? "owner" : "viewer"] }, capabilities: ["admin.read", "settings.read", "content.read", ...(manage ? ["content.manage", "settings.manage"] : [])] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: "2026-10-12T10:00:00Z" } });
    if (path === "/admin/ws/info") return json({ enabled: true, url: new URL("/native-settings-ws", req.url()).href.replace(/^http/, "ws") });
    if (path === "/admin/chatty/status") return json({ visible: false, engines: [] });
    if (path.startsWith("/admin/model-defaults/")) return json({ model: "current", reasoning_effort: null, catalog: [] });
    if (path === "/admin/versions") return json(adminFixture(path));
    const match = path.match(/^\/admin\/(?:(claude|grok|kimi)\/)?config(?:\/(render|store))?$/);
    if (match) {
      const engine = (match[1] ?? "codex") as Engine;
      const current = shared.configs[engine];
      if (!match[2]) return json(current);
      const body = req.postDataJSON();
      await shared.beforeMutation?.(engine, match[2] as "render" | "store");
      if (match[2] === "render") {
        shared.renders.push(engine);
        if ((body.settings.native_settings ?? {}).unknown_saved_option !== undefined) return json({ status: "error", message: "native_settings.unknown_saved_option is unsupported" }, 422);
        if (shared.fail === engine) return json({ status: "error", message: "native_settings.removed_option is deprecated" }, 422);
        if (shared.race) { shared.race = false; current.revision = "99"; }
        return json({ settings: body.settings, content: `${engine} validated configuration`, sha256: "b".repeat(64), profiles: (body.settings.profiles ?? []).map((p: { name: string }) => ({ name: p.name, content: `profile ${p.name}`, sha256: "c".repeat(64) })) });
      }
      if (shared.storeFail === engine) return json({ status: "error", message: "Could not save native settings; try again" }, 503);
      if (body.expected_revision !== current.revision) return json({ status: "error", message: "Configuration changed; reload before saving" }, 409);
      shared.writes.push({ engine, body });
      shared.configs[engine] = { status: "ok", revision: String(Number(current.revision ?? 0) + 1), sha256: "b".repeat(64), settings: body.settings, content: `${engine} saved configuration` };
      return json({ ...shared.configs[engine], change: "updated" });
    }
    return json({});
  });
  return async () => {
    await expect.poll(() => Boolean(emit)).toBe(true);
    emit!(JSON.stringify({ type: "settings.changed", payload: {}, ts: new Date().toISOString() }));
  };
}

for (const operation of ["render", "store"] as const) for (const outcome of ["success", "failure"] as const)
test(`native JSON announces pending ${operation} and recovers from ${outcome}`, async ({ page }, info) => {
  test.setTimeout(60_000);
  const saving = operation === "store", failure = outcome === "failure";
  const phone = saving ? failure : !failure;
  const scheme = saving ? "dark" : "light";
  await page.setViewportSize({ width: phone ? 390 : 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: scheme });
  await info.attach("interaction-context", { body: JSON.stringify({ operation, outcome, viewport: page.viewportSize(), colorScheme: scheme, activation: "keyboard Tab/Enter" }), contentType: "application/json" });
  const shared = state();
  if (failure) {
    if (saving) shared.storeFail = "codex";
    else shared.fail = "codex";
  }
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  shared.beforeMutation = async (engine, next) => {
    if (engine === "codex" && next === operation) { requests++; await gate; }
  };
  await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page);
  const card = page.locator("#codex-native-settings"), editor = card.getByRole("textbox");
  const draft = '{"language":"de"}', pending = saving ? "Saving…" : "Validating…";
  await editor.fill(draft); await editor.focus();
  // Reach and activate the actual action by keyboard; a disabled action must not submit twice.
  const button = card.getByRole("button", { name: saving ? "Save native settings" : "Validate and preview", exact: true });
  await tabTo(page, button);
  try {
    await page.keyboard.press("Enter");
    await expect.poll(() => requests).toBe(1);
    // A status region (polite by definition) says what is running; the draft stays readable meanwhile.
    await expect(card.getByRole("status").filter({ hasText: pending })).toHaveCount(1);
    await expect(card.getByRole("button", { name: saving ? "Save native settings" : pending, exact: true })).toBeDisabled();
    await expect(editor).toBeDisabled(); await expect(editor).toHaveAttribute("aria-busy", "true"); await expect(editor).toHaveValue(draft);
    await expect(card.getByRole("button", { name: saving ? "Validate and preview" : "Save native settings", exact: true })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Undo changes", exact: true })).toBeDisabled();
    await page.keyboard.press("Enter"); await page.keyboard.press("Enter");
    expect(requests).toBe(1); expect(shared.writes).toEqual([]);
    await info.attach("pending-accessibility", { body: await card.ariaSnapshot(), contentType: "text/plain" });
    if (phone) await card.screenshot({ path: info.outputPath(`native-json-${operation}-pending-390-${scheme}.png`) });
  } finally { release(); }
  await expect(editor).toBeEnabled();
  await expect(card.getByRole("status").filter({ hasText: pending })).toHaveCount(0);
  if (failure) {
    await expect(card.getByRole("alert")).toContainText(saving ? "Could not save native settings" : "removed_option is deprecated");
    await expect(editor).toHaveValue(draft); expect(shared.writes).toEqual([]);
    if (phone) await card.screenshot({ path: info.outputPath(`native-json-retained-draft-390-${scheme}.png`) });
    shared.fail = ""; shared.storeFail = "";
    await editor.focus(); await tabTo(page, button);
    await page.keyboard.press("Enter");
    await expect(card.getByRole("alert")).toHaveCount(0);
  }
  if (saving) {
    await expect.poll(() => shared.writes).toHaveLength(1);
    await expect(card.getByRole("status").filter({ hasText: "Saved" })).toHaveCount(1);
    await expect(card.getByRole("button", { name: "Save native settings", exact: true })).toBeDisabled();
    if (phone) {
      await card.getByRole("button", { name: "Validate and preview", exact: true }).click();
      await expect(card).toContainText("codex validated configuration");
      await card.screenshot({ path: info.outputPath("native-json-preview-390-dark.png") });
    }
  } else {
    await expect(card).toContainText("codex validated configuration");
    await expect(editor).toHaveValue(draft); expect(shared.writes).toEqual([]);
    if (phone) await card.screenshot({ path: info.outputPath(`native-json-preview-390-${scheme}.png`) });
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const a11y = await new AxeBuilder({ page }).include("#codex-native-settings").analyze();
  await info.attach("native-json-a11y", { body: JSON.stringify(a11y, null, 2), contentType: "application/json" });
  expect(a11y.violations.filter(v => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
  await info.attach("completed-accessibility", { body: await card.ariaSnapshot(), contentType: "text/plain" });
});

test("native JSON preview survives unchanged refresh and invalidates on saved changes", async ({ page }) => {
  const shared = state(), refresh = await fixture(page, shared);
  await page.goto("/admin/engines"); await openNative(page);
  const card = page.locator("#codex-native-settings"), editor = card.getByRole("textbox");
  const validate = card.getByRole("button", { name: "Validate and preview", exact: true });
  async function refreshConfig() {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/admin/config" && r.request().method() === "GET");
    await refresh(); await (await response).finished();
    // The answer is in; give the page the moment it needs to take it over.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 150)));
    await expect(validate).toBeEnabled();
  }
  await validate.click(); await expect(card).toContainText("codex validated configuration");
  await refreshConfig(); await expect(card).toContainText("codex validated configuration");
  await expect(editor).toHaveValue(/"language": "en"/);
  shared.configs.codex.revision = "2";
  await refreshConfig();
  await expect(card).not.toContainText("codex validated configuration");
  await expect(editor).toHaveValue(/"language": "en"/);
  await validate.click(); await expect(card).toContainText("codex validated configuration");
  shared.configs.codex.revision = "3";
  shared.configs.codex.settings.native_settings = { language: "fr" };
  await refreshConfig();
  await expect(editor).toHaveValue(/"language": "fr"/);
  await expect(card).not.toContainText("codex validated configuration");
});

test("Codex compaction defaults off and saves the toggle without losing concurrent tuning or profiles", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page);
  const toggle = page.getByRole("switch", { name: "Async compaction", exact: true });
  await expect(toggle).not.toBeChecked(); await expect(toggle).toBeEnabled();
  shared.configs.codex.settings.model = "newer-model";
  shared.configs.codex.revision = "2";
  shared.configs.codex.settings.profiles = [{ name: "off", native_settings: { features: { async_compaction: false } } }];
  shared.configs.codex.settings.native_settings = { language: "en", features: { hooks: false, async_compaction: { enabled: false, model_async_compact_threshold_percent: 73 } } };
  shared.configs.codex.revision = "3";
  await toggle.click();
  await expect.poll(() => shared.writes.at(-1)?.body).toMatchObject({ expected_revision: "3", settings: {
    model: "newer-model", native_settings: { features: { hooks: false, async_compaction: { enabled: true, model_async_compact_threshold_percent: 73 } } },
    profiles: [{ name: "off", native_settings: { features: { async_compaction: false } } }],
  } });
  await expect(toggle).toBeChecked();
  await expect(page.locator("#codex-native-settings textarea")).toHaveValue(/"enabled": true/);
  await page.reload(); await openNative(page); await expect(toggle).toBeChecked();
  await toggle.click(); await expect(toggle).not.toBeChecked();
  await expect.poll(() => shared.configs.codex.settings.native_settings).toMatchObject({ features: { async_compaction: { enabled: false, model_async_compact_threshold_percent: 73 } } });
});

test("Codex compaction retains its state after validation and revision failures", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page);
  const row = page.locator("#codex-async-compaction"), toggle = row.getByRole("switch");
  await expect(toggle).toBeEnabled();
  shared.fail = "codex"; await toggle.click();
  await expect(row).toContainText("removed_option is deprecated"); await expect(toggle).not.toBeChecked();
  expect(shared.writes).toEqual([]);
  shared.fail = ""; shared.race = true; await toggle.click();
  await expect(row).toContainText("Configuration changed; reload before saving"); await expect(toggle).not.toBeChecked();
  expect(shared.writes).toEqual([]);
});

test("Codex compaction is read-only without content.manage", async ({ page }) => {
  const shared = state(); await fixture(page, shared, false); await page.goto("/admin/engines"); await openNative(page);
  const toggle = page.getByRole("switch", { name: "Async compaction", exact: true });
  await expect(toggle).not.toBeChecked(); await expect(toggle).toBeDisabled(); expect(shared.writes).toEqual([]);
});

test("the command palette finds Async compaction and lands on its row, from another tab too", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines?engine=claude");
  await selectEngine(page, "claude");
  for (const term of ["compaction", "kompakt"]) {
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Search fleet and commands" }).fill(term);
    await page.getByLabel("Navigation", { exact: true }).getByRole("option", { name: /Codex async compaction/ }).click();
    await expect(page).toHaveURL(/\/engines\?engine=codex#codex-async-compaction$/);
    await expect(page.getByRole("tab", { name: "Codex" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("switch", { name: "Async compaction", exact: true })).toBeInViewport();
    // Leave the section so the second term starts from a different tab again.
    await selectEngine(page, "claude");
  }
});

test("native JSON validates, previews and saves each engine without losing separate settings", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["codex", "claude", "grok", "kimi"]);
  for (const engine of ["codex", "claude", "grok", "kimi"] as Engine[]) {
    await selectEngine(page, engine);
    const card = page.locator(`#${engine}-native-settings`), editor = card.getByRole("textbox");
    await expect(editor).toHaveValue(/"language": "en"/);
    await editor.fill("[]"); await expect(card).toContainText("must be a JSON object"); await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
    await editor.fill('{"language":"de"}');
    await card.getByRole("button", { name: "Validate and preview" }).click(); await expect(card).toContainText(`${engine} validated configuration`);
    shared.configs[engine].settings.model = `${engine}-newer`;
    shared.configs[engine].revision = "2";
    await card.getByRole("button", { name: "Save native settings" }).click();
    await expect.poll(() => shared.writes.at(-1)).toMatchObject({ engine, body: { settings: { native_settings: { language: "de" } } } });
    await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
    expect(shared.writes.at(-1)?.body.expected_revision).toBe("2");
    expect(shared.configs[engine].settings).toMatchObject({ model: `${engine}-newer`, native_settings: { language: "de" } });
    await editor.fill("{}"); await card.getByRole("button", { name: "Save native settings" }).click();
    await expect.poll(() => shared.configs[engine].settings.native_settings).toEqual({});
  }
  await page.reload(); await openNative(page, ["codex"]); await expect(page.locator("#codex-native-settings textarea")).toHaveValue("{}");
});

test("Codex native options preview, save and remove through the existing editor", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["codex"]);
  const card = page.locator("#codex-native-settings"), editor = card.getByRole("textbox");
  await expect(card).toContainText("0.180.0");
  const native = { features: { plugins: false, rollout_budget: { enforce_limit: false } },
    memories: { consolidation_service_tier: "priority" }, tui: { keymap: { global: { select_transcript: "ctrl-s" } } } };
  await editor.fill(JSON.stringify(native));
  await card.getByRole("button", { name: "Validate and preview" }).click();
  await expect(card).toContainText("codex validated configuration");
  shared.configs.codex.settings.model = "newer-model";
  shared.configs.codex.revision = "2";
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.codex.settings.native_settings).toEqual(native);
  expect(shared.configs.codex.settings.model).toBe("newer-model");
  await editor.fill("{}"); await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.codex.settings.native_settings).toEqual({});
});

test("Claude nested namespaces stay opt-in and can be previewed, changed and removed", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["claude"]);
  const card = page.locator("#claude-native-settings"), editor = card.getByRole("textbox");
  await openRow(card, "Values that need a newer Claude Code");
  await expect(card).toContainText("It defaults to false");
  await expect(card).toContainText("escape the sandbox");
  await expect(card).toContainText("Desktop-only sshHostCommands");
  await expect(card.getByRole("link", { name: /^Claude \d+\.\d+\.\d+ settings$/ })).toHaveAttribute("href", "https://code.claude.com/docs/en/settings-reference");
  expect(shared.configs.claude.settings.native_settings).not.toHaveProperty("sandbox");
  for (const allowNestedUserNamespaces of [false, true]) {
    const native = { sandbox: { enabled: true, allowNestedUserNamespaces }, env: { LOCAL_SIBLING: "kept" } };
    await editor.fill(JSON.stringify(native));
    await card.getByRole("button", { name: "Validate and preview" }).click();
    await expect(card).toContainText("claude validated configuration");
    await card.getByRole("button", { name: "Save native settings" }).click();
    await expect.poll(() => shared.configs.claude.settings.native_settings).toEqual(native);
    await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
  }
  await editor.fill(JSON.stringify({ sandbox: { enabled: true }, env: { LOCAL_SIBLING: "kept" } }));
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.claude.settings.native_settings).toEqual({ sandbox: { enabled: true }, env: { LOCAL_SIBLING: "kept" } });
  await page.reload(); await openNative(page, ["claude"]);
  await expect(editor).not.toHaveValue(/allowNestedUserNamespaces/);
});

test("Claude write boundaries preview, save and remove without dropping read restrictions", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["claude"]);
  const card = page.locator("#claude-native-settings"), editor = card.getByRole("textbox");
  await openRow(card, "Values that need a newer Claude Code");
  await expect(card).toContainText("permissions.blockWritesOutsideWorkingDirectories requires Claude Code 2.1.314");
  expect(shared.configs.claude.settings.native_settings).not.toHaveProperty("permissions");
  for (const blockWritesOutsideWorkingDirectories of [false, true]) {
    const native = { permissions: { blockWritesOutsideWorkingDirectories, blockReadsOutsideWorkingDirectories: true }, env: { LOCAL_SIBLING: "kept" } };
    await editor.fill(JSON.stringify(native));
    await card.getByRole("button", { name: "Validate and preview" }).click();
    await expect(card).toContainText("claude validated configuration");
    await card.getByRole("button", { name: "Save native settings" }).click();
    await expect.poll(() => shared.configs.claude.settings.native_settings).toEqual(native);
    await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
  }
  const remaining = { permissions: { blockReadsOutsideWorkingDirectories: true }, env: { LOCAL_SIBLING: "kept" } };
  await editor.fill(JSON.stringify(remaining));
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.claude.settings.native_settings).toEqual(remaining);
  await page.reload(); await openNative(page, ["claude"]);
  await expect(editor).not.toHaveValue(/blockWritesOutsideWorkingDirectories/);
  await expect(editor).toHaveValue(/blockReadsOutsideWorkingDirectories/);
});

test("Claude unattended permissions preview, save and remove while preserving siblings", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["claude"]);
  const card = page.locator("#claude-native-settings"), editor = card.getByRole("textbox");
  await openRow(card, "Values that need a newer Claude Code");
  await expect(card).toContainText("permissions.denyInsteadOfPrompting requires Claude Code 2.1.319");
  await expect(card).toContainText("False does not override true from another settings scope");
  expect(shared.configs.claude.settings.native_settings).not.toHaveProperty("permissions");
  for (const denyInsteadOfPrompting of [false, true]) {
    const native = { permissions: { denyInsteadOfPrompting, blockReadsOutsideWorkingDirectories: true }, env: { LOCAL_SIBLING: "kept" } };
    await editor.fill(JSON.stringify(native));
    await card.getByRole("button", { name: "Validate and preview" }).click();
    await expect(card).toContainText("claude validated configuration");
    await card.getByRole("button", { name: "Save native settings" }).click();
    await expect.poll(() => shared.configs.claude.settings.native_settings).toEqual(native);
    await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
  }
  const remaining = { permissions: { blockReadsOutsideWorkingDirectories: true }, env: { LOCAL_SIBLING: "kept" } };
  await editor.fill(JSON.stringify(remaining));
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.claude.settings.native_settings).toEqual(remaining);
  await page.reload(); await openNative(page, ["claude"]);
  await expect(editor).not.toHaveValue(/denyInsteadOfPrompting/);
  await expect(editor).toHaveValue(/blockReadsOutsideWorkingDirectories/);
});

test("dirty drafts survive remote changes, validation failure and a store revision race", async ({ page }) => {
  const shared = state(); const refresh = await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page);
  const card = page.locator("#codex-native-settings"), editor = card.getByRole("textbox");
  await expect(editor).toHaveValue(/"en"/); await editor.fill('{"language":"de"}');
  shared.fail = "codex"; await card.getByRole("button", { name: "Save native settings" }).click();
  await expect(card).toContainText("removed_option is deprecated"); expect(shared.writes).toEqual([]); await expect(editor).toHaveValue('{"language":"de"}');
  shared.fail = ""; shared.race = true; await card.getByRole("button", { name: "Save native settings" }).click();
  await expect(card).toContainText("Configuration changed; reload before saving"); expect(shared.writes).toEqual([]);
  shared.configs.codex.settings.native_settings = { language: "fr" }; await refresh();
  await expect(card.getByRole("alert")).toContainText("Saved values changed elsewhere. Your draft is kept"); await expect(editor).toHaveValue('{"language":"de"}');
  await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
  await card.getByRole("button", { name: "Undo changes" }).click(); await expect(editor).toHaveValue(/"fr"/);
});

test("missing config creation sends an explicit null revision", async ({ page }) => {
  const shared = state(); shared.configs.grok = { status: "missing", revision: null, settings: {} };
  await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["grok"]);
  const card = page.locator("#grok-native-settings");
  await expect(card).toContainText("No fleet configuration saved yet"); await card.getByRole("textbox").fill('{"ui":{"timestamps":true}}');
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.writes.length).toBe(1); expect(shared.writes[0].body.expected_revision).toBeNull();
});

test("Claude form preserves richer hooks and native settings while saving a changed field", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["claude"]);
  await openRow(page.locator("#claude-hooks"), "Hooks");
  await expect(page.locator("#claude-hooks")).toContainText("These hooks contain additional types or options");
  await expect(page.locator("#claude-hooks").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  const form = page.locator("#claude-status-line");
  await openRow(form, "Status line");
  await form.getByLabel("Command", { exact: true }).fill("new-status");
  shared.configs.claude.settings.model = "newer-model";
  shared.configs.claude.settings.native_settings = { language: "fr" };
  shared.configs.claude.revision = "3";
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => shared.writes.length).toBe(1);
  expect(shared.configs.claude.settings).toMatchObject({ model: "newer-model", native_settings: { language: "fr" }, statusLine: { command: "new-status", padding: 2 }, hooks: { Stop: [{ hooks: [{ type: "http", url: "https://example.test/hook" }] }] } });
  expect(shared.writes[0].body.expected_revision).toBe("3");
});

test("the Expert part is folded, says what is in it and keeps a draft while folded", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines?engine=claude");
  const expert = page.locator("#claude-expert"), fold = expert.getByRole("button", { name: /^Expert/ });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(fold).toContainText("hooks, status line, 1 native setting");
  for (const id of ["claude-env", "claude-hooks", "claude-status-line", "claude-settings-json", "claude-native-settings"]) await expect(page.locator(`#${id}`)).toBeHidden();
  await expect(page.locator("#claude-client").getByRole("button", { name: "Permission mode", exact: true })).toBeVisible();
  await openNative(page, ["claude"]);
  const editor = page.locator("#claude-native-settings").getByRole("textbox");
  await editor.fill('{"language":"de"}');
  await fold.click();
  await expect(editor).toBeHidden();
  await expect(fold).toContainText("Unsaved changes");
  await fold.click();
  await expect(editor).toHaveValue('{"language":"de"}');
  expect(shared.writes).toEqual([]);
});

test("Claude's memory and its questions are switches that save at once", async ({ page }) => {
  const stored: Record<string, boolean> = { "claude-own-memory": true, "claude-feedback-survey": false };
  const writes: [string, unknown][] = [];
  await installFixtures(page, (path, body) => {
    const id = path.replace("/admin/", "");
    if (!Object.hasOwn(stored, id)) return undefined;
    if (body) { writes.push([id, body]); stored[id] = (body as { enabled: boolean }).enabled; }
    return { enabled: stored[id] };
  });
  await page.goto("/admin/engines#claude-own-memory");
  const memory = page.getByRole("switch", { name: "Claude's own memory" }), questions = page.getByRole("switch", { name: "Feedback questions from Claude" });
  await expect(memory).toBeInViewport();
  await expect(memory).toBeChecked();
  await expect(questions).not.toBeChecked();
  await memory.click();
  await expect(memory).not.toBeChecked();
  await questions.click();
  await expect(questions).toBeChecked();
  expect(writes).toEqual([["claude-own-memory", { enabled: false }], ["claude-feedback-survey", { enabled: true }]]);
});

test("read-only operators can view native settings but cannot edit or save", async ({ page }) => {
  const shared = state(); await fixture(page, shared, false); await page.goto("/admin/engines"); await openNative(page, ["codex", "claude", "grok", "kimi"]);
  for (const engine of ["codex", "claude", "grok", "kimi"] as Engine[]) {
    await selectEngine(page, engine);
    const card = page.locator(`#${engine}-native-settings`);
    await expect(card.getByRole("textbox")).toHaveAttribute("readonly", "");
    await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
  }
  await selectEngine(page, "claude");
  // The stored version is there to read; changing it and asking the provider need settings.manage.
  const fleet = versionRow(page, "claude", "Fleet version");
  await openRow(fleet, "Fleet version");
  await expect(fleet).toContainText("settings.manage");
  await expect(fleet.getByRole("button", { name: "Pinned", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Check for updates" })).toHaveCount(0);
  for (const [id, name] of [["claude-permission-mode", "Permission mode"], ["claude-permissions", "Permission rules"], ["claude-env", "Environment variables"], ["claude-status-line", "Status line"]] as const) {
    const row = page.locator(`#${id}`);
    await openRow(row, name);
    await expect(row).toContainText("content.manage");
    await expect(row.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    // Nothing in the row can be edited: fields sit in one disabled block, the mode is a disabled choice.
    for (const field of await row.locator("input, textarea, [role=combobox]").all()) await expect(field).toBeDisabled();
  }
  expect(shared.writes).toEqual([]);
});


test("Codex profiles create, preview and remove sidecars separately from root settings", async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page);
  const card = page.locator("#codex-profile-settings"), editor = card.getByRole("textbox");
  await openRow(card, "Profiles");
  await expect(editor).toHaveValue("[]");
  await editor.fill('[{"name":"review","model":"gpt-6.1-sol","model_reasoning_effort":"high","native_settings":{"service_tier":"priority"}}]');
  await card.getByRole("button", { name: "Validate and preview" }).click();
  await expect(card).toContainText("review.config.toml");
  await card.getByRole("button", { name: "Save profiles", exact: true }).click();
  await expect.poll(() => shared.configs.codex.settings.profiles).toMatchObject([{ name: "review", model: "gpt-6.1-sol", native_settings: { service_tier: "priority" } }]);
  expect(shared.configs.codex.settings.native_settings).toEqual({ language: "en" });
  await editor.fill("[]");
  await card.getByRole("button", { name: "Save profiles", exact: true }).click();
  await expect.poll(() => shared.configs.codex.settings.profiles).toEqual([]);
});

test("Grok native defaults preserve false values, argument arrays and removal", async ({ page }) => {
  const shared = state(); shared.configs.grok.settings.native_settings = {};
  await fixture(page, shared); await page.goto("/admin/engines"); await openNative(page, ["grok"]);
  const card = page.locator("#grok-native-settings"), editor = card.getByRole("textbox");
  await expect(card.getByRole("link", { name: /^Grok \d+\.\d+\.\d+ settings$/ })).toHaveAttribute("href", "https://docs.grok.com/build/settings/reference");
  const value = { keys: { vim: "off" }, features: { worktree_inherits_main_approvals: false }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo", args: ["login", "--background"] }] }] }, ui: { notifications: { program_status: { children: false } } } };
  await editor.fill(JSON.stringify(value));
  await card.getByRole("button", { name: "Validate and preview" }).click();
  await expect(card).toContainText("grok validated configuration");
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.grok.settings.native_settings).toEqual(value);
  await page.reload(); await openNative(page, ["grok"]);
  await expect(editor).toHaveValue(/"children": false/);
  await editor.fill("{}"); await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.configs.grok.settings.native_settings).toEqual({});
});

for (const engine of ["codex", "claude", "grok", "kimi"] as Engine[]) test(`${engine} invalid saved native settings remain editable and recover without dropping values`, async ({ page }) => {
  const shared = state();
  const native = { unknown_saved_option: "preserve this authored value" };
  shared.configs[engine].settings.native_settings = native;
  shared.configs[engine].validation_error = { code: "validation_failed", message: "native_settings.unknown_saved_option is unsupported", param: "native_settings.unknown_saved_option" };
  await fixture(page, shared); await page.goto(`/admin/engines?engine=${engine}`); await selectEngine(page, engine);
  await expect(page.getByText("Saved configuration needs correction", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review native settings" }).click();
  const card = page.locator(`#${engine}-native-settings`), editor = card.getByRole("textbox");
  await expect(editor).toHaveValue(JSON.stringify(native, null, 2));
  await expect(card).toContainText("Saved configuration is invalid");
  await card.getByRole("button", { name: "Validate and preview" }).click();
  await expect(card.getByRole("alert")).toContainText("unknown_saved_option is unsupported");
  await expect(editor).toHaveValue(JSON.stringify(native, null, 2));
  expect(shared.writes).toEqual([]);
  await editor.fill("{}");
  await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.writes.at(-1)?.body).toMatchObject({ expected_revision: "1", sha256: "a".repeat(64), settings: { native_settings: {}, model: `${engine}-current` } });
  await expect(card).not.toContainText("Saved configuration is invalid");
  await expect(page.getByRole("button", { name: "Review native settings" })).toHaveCount(0);
  await page.reload(); await openNative(page, [engine]); await expect(editor).toHaveValue("{}");
});

test("malformed saved native JSON remains visible without becoming an edited draft", async ({ page }) => {
  const shared = state(); shared.configs.codex.settings.native_settings = [];
  shared.configs.codex.validation_error = { code: "validation_failed", message: "native_settings must be an object", param: "native_settings" };
  await fixture(page, shared); await page.goto("/admin/engines");
  await page.getByRole("button", { name: "Review native settings" }).click();
  const card = page.locator("#codex-native-settings"), editor = card.getByRole("textbox");
  await expect(editor).toHaveValue("[]");
  // Nothing to undo: what is on screen is what is saved.
  await expect(card.getByRole("button", { name: "Undo changes" })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Validate and preview" })).toBeDisabled();
  await editor.fill("{}"); await card.getByRole("button", { name: "Save native settings" }).click();
  await expect.poll(() => shared.writes).toHaveLength(1);
  await expect(card).not.toContainText("Saved configuration is invalid");
  await expect(card.getByRole("button", { name: "Save native settings" })).toBeDisabled();
  await expect(editor).toHaveValue("{}");
});

/** One row of the engine's Version group, by its name. */
const versionRow = (page: Page, engine: Engine, name: string) => page.locator(`#${engine}-version [data-row]`).filter({ has: page.getByText(name, { exact: true }) }).first();

const codexVersionCases = [
  { name: "no target", stored: null, lock: null, exact: false, text: "Not set" },
  { name: "legacy exact lock", stored: null, lock: "0.151.0", exact: true, text: "Pinned to 0.151.0" },
  { name: "latest channel", stored: "latest", lock: null, exact: false, text: "Latest" },
] as const;

for (const entry of codexVersionCases) {
  test(`Codex version reads ${entry.name} independently from host reports and releases`, async ({ page }, info) => {
    await installFixtures(page, path => path === "/admin/versions" ? {
      ...adminFixture(path),
      available_client: { version: "0.155.0" },
      versions: {
        client_version: entry.stored,
        client_version_lock: entry.lock,
        client_version_enforce_exact: entry.exact,
      },
    } : undefined);
    await page.goto("/admin/engines?engine=codex");
    const fleet = versionRow(page, "codex", "Fleet version"), installed = versionRow(page, "codex", "Installed");
    await expect(fleet.getByText(entry.text, { exact: true })).toBeVisible();
    await expect(versionRow(page, "codex", "Newest release").getByText("0.155.0", { exact: true })).toBeVisible();
    await expect(installed.getByText("On 2 of 2 hosts", { exact: true })).toBeVisible();
    await openRow(fleet, "Fleet version");
    const field = fleet.getByLabel("Version", { exact: true });
    if (entry.exact) await expect(field).toHaveValue(entry.lock); else await expect(field).toHaveCount(0);
    await expect(fleet.getByRole("button", { name: "Latest", exact: true })).toHaveAttribute("aria-pressed", String(entry.stored === "latest"));
    await page.locator("#codex-version").screenshot({ path: info.outputPath("codex-version-state.png") });
    // What the hosts report is its own row and leads to the hosts that report it.
    await openRow(installed, "Installed");
    const reported = installed.getByRole("list", { name: "Installed Codex versions" }).getByRole("link", { name: "0.125.0" });
    await expect(reported).toHaveAttribute("href", "/admin/hosts?q=0.125.0");
    await reported.click();
    await expect(page).toHaveURL(/\/admin\/hosts\?q=0\.125\.0$/);
  });
}

test("the providers are asked once per press of the button, whatever else changes meanwhile", async ({ page }) => {
  let checks = 0, reads = 0;
  let known = { version: "2.1.358", fetched_at: new Date(Date.now() - 25 * 60_000).toISOString() };
  const answer = (cached: boolean) => ({ ...adminFixture("/admin/versions"), claude_available_client: { ...known, cached, stale: false } });
  await installFixtures(page, path => {
    if (path === "/admin/versions") { reads++; return answer(true); }
    if (path !== "/admin/versions/check") return;
    checks++;
    known = { version: "2.1.360", fetched_at: new Date().toISOString() };
    return answer(false);
  });
  // What a check finds is stored like a setting, so the server announces it as a change of the settings.
  const announce = await installOwnerUpdates(page);
  const settingsChanged = async () => {
    const before = reads;
    await announce("control_state.changed", { tables: ["versions"], authorization_mode_changed: false });
    await expect.poll(() => reads).toBeGreaterThan(before);
  };
  await page.goto("/admin/engines?engine=claude");
  const newest = versionRow(page, "claude", "Newest release");
  await expect(newest).toContainText("Checked 25 minutes ago");
  await settingsChanged();
  await expect(newest).toContainText("Checked 25 minutes ago");
  expect(checks).toBe(0);

  await newest.getByRole("button", { name: "Check for updates" }).click();
  await expect(newest).toContainText("2.1.360");
  await expect(newest).toContainText(/Checked \d+ seconds? ago/);
  await settingsChanged();
  await settingsChanged();
  await expect(newest).toContainText(/Checked \d+ seconds? ago/);
  expect(checks).toBe(1);
});

test("a check without an answer says so and keeps the release it had", async ({ page }) => {
  const at = new Date(Date.now() - 25 * 60_000).toISOString();
  const known = { ...adminFixture("/admin/versions"), claude_available_client: { version: "2.1.358", fetched_at: at, cached: true, stale: false }, kimi_available_client: null };
  await installFixtures(page, path => path.startsWith("/admin/versions") ? known : undefined);
  await page.goto("/admin/engines?engine=claude");
  const newest = versionRow(page, "claude", "Newest release");
  await expect(newest).toContainText("Checked 25 minutes ago");
  await newest.getByRole("button", { name: "Check for updates" }).click();
  await expect(newest).toContainText("Found 25 minutes ago; the last check got no answer");
  await expect(newest).toContainText("2.1.358");
  // A source that never answered: nothing is known, before the check and after it.
  await selectEngine(page, "kimi");
  const kimi = versionRow(page, "kimi", "Newest release");
  await expect(kimi).toContainText("Not checked yet");
  await kimi.getByRole("button", { name: "Check for updates" }).click();
  await expect(kimi).toContainText("The check got no answer");
});

/** What the hosts report, as `/admin/overview` sends it; without counts the server sent no distribution at all. */
const overview = (hosts: number, counts: Partial<Record<Engine, number>> | null, versions: Partial<Record<Engine, { version: string; count: number }[]>> = {}) => ({
  ...adminFixture("/admin/overview"), totals: { hosts },
  version_distribution: counts && {
    codex: [], claude: [], grok: [], kimi: [], ...versions, engine_counts: counts, install_combinations: [],
    install: { both: 0, codex_only: 0, claude_only: 0, neither: 0 },
  },
});

test("Claude auto-compact: current models stand open, older ones wait behind one line until they have a window", async ({ page }) => {
  let stored: { mode: string; models: Record<string, number> } = { mode: "per_model", models: { "claude-opus-5-6": 400_000 } };
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/auth/status") return { ...adminFixture(path), capabilities: ["admin.read", "settings.read", "settings.manage", "content.read"] };
    if (path === "/admin/model-policy/claude") return { engine: "claude", latest_only: false, latest_models: ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"], replacements: {} };
    if (path === "/admin/claude-auto-compact") {
      if (body) { writes.push(body); stored = body as typeof stored; }
      return stored;
    }
  });
  await page.goto("/admin/engines?engine=claude#claude-auto-compact");
  const row = page.locator("#claude-auto-compact"), windowOf = (model: string) => row.getByRole("combobox", { name: model, exact: true });
  await expect(row.getByRole("combobox")).toHaveCount(4);
  await expect(windowOf("Opus 5.6")).toContainText("400k tokens");
  const older = row.getByRole("button", { name: /^Older models/ });
  await expect(older).toContainText("All on Auto");
  await older.click();
  await chooseOption(windowOf("Opus 4.8"), "300k tokens");
  // A choice does not move the model away under the pointer; the closed line says that one is set.
  await expect(windowOf("Opus 4.8")).toContainText("300k tokens");
  await older.click();
  await expect(older).toContainText("1 set");
  await expect(row.getByRole("combobox")).toHaveCount(4);
  await row.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => writes).toEqual([{ mode: "per_model", models: { "claude-opus-5-6": 400_000, "claude-opus-4-8": 300_000 } }]);
  // Saved, it stands with the others.
  await expect(row.getByRole("combobox")).toHaveCount(5);
  await expect(windowOf("Opus 4.8")).toContainText("300k tokens");
  await expect(older).toContainText("All on Auto");
});

test("installed counts come from the server per engine: a zero reads as zero, a missing answer never does", async ({ page }) => {
  let answer = overview(130, { codex: 121, claude: 30, grok: 0 }, { codex: [{ version: "0.180.0", count: 100 }, { version: "0.151.0", count: 21 }, { version: "unknown", count: 9 }] });
  await installFixtures(page, path => path === "/admin/overview" ? answer : undefined);
  const installed = (engine: Engine) => versionRow(page, engine, "Installed");
  await page.goto("/admin/engines?engine=codex");
  await expect(installed("codex")).toContainText("On 121 of 130 hosts");
  await openRow(installed("codex"), "Installed");
  const versions = installed("codex").getByRole("list", { name: "Installed Codex versions" }).getByRole("listitem");
  // Hosts without a report are the rest up to 130, not a version of their own.
  await expect(versions).toHaveCount(2);
  await expect(versions.nth(0)).toContainText(/0\.180\.0.*100 hosts/s);
  await expect(versions.nth(1)).toContainText(/0\.151\.0.*21 hosts/s);
  await selectEngine(page, "claude");
  await expect(installed("claude")).toContainText("On 30 of 130 hosts");
  await selectEngine(page, "grok");
  await expect(installed("grok")).toContainText("On 0 of 130 hosts");
  // Nobody reports a version, so there is nothing to call current and nothing to open.
  await expect(installed("grok")).not.toContainText(/up to date|behind|version/);
  await expect(installed("grok").getByRole("button")).toHaveCount(0);
  await selectEngine(page, "kimi");
  await expect(installed("kimi")).toContainText("Not available");

  answer = overview(130, { codex: 130, claude: 0, grok: 0, kimi: 0 });
  await page.goto("/admin/engines?engine=codex");
  await expect(installed("codex")).toContainText("On 130 of 130 hosts");
  await selectEngine(page, "claude");
  await expect(installed("claude")).toContainText("On 0 of 130 hosts");

  answer = overview(0, { codex: 0, claude: 0, grok: 0, kimi: 0 });
  await page.goto("/admin/engines?engine=codex");
  await expect(installed("codex")).toContainText("No hosts yet");

  answer = overview(130, null);
  await page.goto("/admin/engines?engine=codex");
  await expect(installed("codex")).toContainText("Not available");
  await expect(installed("codex")).not.toContainText(/\d/);
});

/** Overview reads that fail while `down` is true. */
async function overviewOutage(page: Page) {
  const server = { down: false };
  await page.route("**/admin/overview", route => route.fulfill(server.down
    ? { status: 503, json: { status: "error", message: "Snapshot temporarily unavailable" } }
    : { json: overview(12, { codex: 9, claude: 8, grok: 0, kimi: 0 }, { codex: [{ version: "0.180.0", count: 9 }] }) }));
  const row = versionRow(page, "codex", "Installed");
  return { server, row, alert: row.getByRole("alert"), retry: row.getByRole("button", { name: "Retry installed versions", exact: true }) };
}

// No live stream here: its start reads everything again and would answer before the button does.
test("a failed read of the installed versions is named once and retried", async ({ page }) => {
  await installFixtures(page);
  const { server, row, alert, retry } = await overviewOutage(page);
  server.down = true;
  await page.goto("/admin/engines?engine=codex");
  await expect(alert).toContainText("Could not load the installed versions: Snapshot temporarily unavailable", { timeout: 15_000 });
  await expect(page.getByText("Snapshot temporarily unavailable")).toHaveCount(1);
  await expect(row).toContainText("Not available");
  server.down = false;
  await retry.click();
  await expect(row).toContainText("On 9 of 12 hosts");
  await expect(alert).toHaveCount(0);
  await selectEngine(page, "claude");
  await expect(versionRow(page, "claude", "Installed")).toContainText("On 8 of 12 hosts");
});

test("a failed refresh of the installed versions keeps the counts", async ({ page }) => {
  await installFixtures(page);
  const { server, row, alert, retry } = await overviewOutage(page);
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/engines?engine=codex");
  await expect(row).toContainText("On 9 of 12 hosts");
  server.down = true;
  await emit("host.updated", { id: 1 });
  await expect(alert).toContainText("Could not refresh the installed versions: Snapshot temporarily unavailable", { timeout: 15_000 });
  await expect(row).toContainText("On 9 of 12 hosts");
  server.down = false;
  await retry.click();
  await expect(alert).toHaveCount(0);
  await expect(row).toContainText("On 9 of 12 hosts");
});
