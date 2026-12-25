import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { CAPABILITIES } from "../src/lib/auth/capabilities";
import { fixture, PROVIDER_KEYS_FIXTURE } from "./admin-fixtures";

/**
 * Provider keys (one tab per provider on `/admin/api-keys`): the real provider
 * API keys a gateway API spends while a provider API key answers it, with an
 * optional monthly API credit per key. A stateful stub stands in for the server
 * so every write is recorded and later reads reflect it.
 */
type Key = Record<string, unknown> & { id: number; provider: string; label: string; sort_order: number; state: string; verification_state: string };
type Write = { method: string; path: string; body: unknown };
type Failure = { status: number; code?: string; message: string; required_capability?: string };
type Options = {
  capabilities?: readonly string[];
  disabledEngines?: readonly string[];
  keys?: Key[];
  sources?: Partial<Record<string, "emulated" | "upstream">>;
  /** Providers whose API falls back to the subscription. */
  fallbacks?: Partial<Record<string, "emulated" | "credit_drain">>;
  /** The stored key in use per provider; the stub answers like the server's effective value. */
  current?: Partial<Record<string, number>>;
  /** How `GET /admin/provider-keys` answers; `fail-after-first` serves one list, then fails. */
  list?: "ok" | "hold" | "deny" | "fail" | "fail-after-first";
  createError?: Failure;
  /** What a verification returns for the key. */
  verdict?: { verification_state: string; verification_reason: string | null };
};

const BASE = PROVIDER_KEYS_FIXTURE.keys[0] as unknown as Key;
function makeKey(id: number, provider: string, label: string, sort_order: number, extra: Partial<Key> = {}): Key {
  return { ...BASE, id, provider, label, sort_order, key_hint: `sk-…${String(id).padStart(4, "0")}`, base_url: null, ...extra };
}
const OPENAI_KEYS = () => [
  makeKey(1, "openai", "Primary", 0),
  makeKey(2, "openai", "Backup", 1, { state: "paused" }),
  makeKey(3, "openai", "Old project", 2, { verification_state: "invalid", verification_reason: "HTTP 401" }),
  makeKey(4, "anthropic", "Claude team", 0, { verification_state: "unverified", verification_checked_at: null, last_used_at: null }),
];

async function providerKeys(page: Page, options: Options = {}) {
  const keys = (options.keys ?? OPENAI_KEYS()).map((k) => ({ ...k }));
  const writes: Write[] = [];
  const control = { list: options.list ?? "ok", lists: 0 };
  let releaseList: (() => void) | undefined;
  let nextId = 100;
  const disabled = new Set(options.disabledEngines ?? []);
  const current: Record<string, number | undefined> = { ...options.current };
  const preferred: Record<string, number | null> = {};
  const usableKey = (k: Key) => k.state === "active" && k.verification_state !== "invalid";
  type Credit = { exhausted: boolean; next_reset_at: string } | null | undefined;
  const creditOf = (k: Key) => k.credit as Credit;
  /** The server's request order: credit left by reset, plain keys from the key in use, used-up credits. */
  const keyOrder = (provider: string) => {
    const usable = keys.filter((k) => k.provider === provider && usableKey(k)).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    const left = usable.filter((k) => creditOf(k) && !creditOf(k)!.exhausted).sort((a, b) => Date.parse(creditOf(a)!.next_reset_at) - Date.parse(creditOf(b)!.next_reset_at));
    const plain = usable.filter((k) => !creditOf(k));
    const start = Math.max(0, plain.findIndex((k) => k.id === current[provider]));
    const used = usable.filter((k) => creditOf(k)?.exhausted);
    const order = [...left, ...plain.slice(start), ...plain.slice(0, start), ...used].map((k) => k.id);
    // The preferred key leads while its credit is not used up.
    const lead = keys.find((k) => k.id === preferred[provider] && usableKey(k) && !creditOf(k)?.exhausted);
    return lead ? [lead.id, ...order.filter((id) => id !== lead.id)] : order;
  };
  const providers = () =>
    PROVIDER_KEYS_FIXTURE.providers.map((p) => {
      const own = keys.filter((k) => k.provider === p.provider);
      const active = own.filter((k) => k.state === "active");
      return {
        ...p,
        engine_enabled: !disabled.has(p.engine),
        source: options.sources?.[p.provider] ?? p.source,
        fallback: options.fallbacks?.[p.provider] ?? null,
        counts: { total: own.length, active: active.length, usable: active.filter((k) => k.verification_state !== "invalid").length },
        key_order: keyOrder(p.provider),
        current_key_id: keyOrder(p.provider)[0] ?? null,
        preferred_key_id: preferred[p.provider] ?? null,
        preferred_leads: keys.some((k) => k.id === preferred[p.provider] && usableKey(k) && !creditOf(k)?.exhausted),
      };
    });

  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!request.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const method = request.method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const fail = (failure: Failure) => json({ status: "error", ...failure }, failure.status);
    let body: unknown;
    try {
      body = request.postDataJSON();
    } catch {
      body = undefined;
    }

    if (path === "/admin/auth/status") return json({ ...fixture(path), capabilities: [...(options.capabilities ?? CAPABILITIES)] });
    if (path === "/admin/engines/state") {
      const rows = (fixture(path) as { engines: Array<{ engine: string }> }).engines;
      return json({ engines: rows.map((row) => ({ ...row, enabled: !disabled.has(row.engine) })) });
    }
    if (path === "/admin/provider-keys" && method === "GET") {
      control.lists += 1;
      if (control.list === "hold") await new Promise<void>((resolve) => { releaseList = resolve; });
      if (control.list === "deny") return fail({ status: 403, message: "Missing capability", required_capability: "auth.read_metadata" });
      if (control.list === "fail" || (control.list === "fail-after-first" && control.lists > 1)) return fail({ status: 503, code: "unavailable", message: "Database unavailable" });
      return json({ providers: providers(), keys });
    }
    if (path.startsWith("/admin/provider-keys")) {
      writes.push({ method, path, body });
      const payload = (body ?? {}) as Record<string, unknown>;
      const id = Number(path.split("/")[3]);
      const record = keys.find((k) => k.id === id);
      if (path === "/admin/provider-keys" && method === "POST") {
        if (options.createError) return fail(options.createError);
        const created = makeKey(nextId++, String(payload.provider), String(payload.label), keys.filter((k) => k.provider === payload.provider).length, {
          base_url: (payload.base_url as string | undefined) ?? null,
          verification_state: "unverified",
          verification_checked_at: null,
          last_used_at: null,
        });
        keys.push(created);
        return json(created, 201);
      }
      if (path === "/admin/provider-keys/preferred") {
        const target = payload.key_id === null ? null : keys.find((k) => k.id === payload.key_id);
        if (target && !usableKey(target)) return fail({ status: 409, code: "provider_key_not_usable", message: "Only an active key that is not invalid can be the preferred key" });
        preferred[String(payload.provider)] = target ? target.id : null;
        return json({ provider: payload.provider, preferred_key_id: preferred[String(payload.provider)] });
      }
      if (path === "/admin/provider-keys/order") {
        const ids = payload.ids as number[];
        ids.forEach((kid, index) => { const k = keys.find((entry) => entry.id === kid); if (k) k.sort_order = index; });
        return json({ keys: keys.filter((k) => k.provider === payload.provider) });
      }
      if (!record) return fail({ status: 404, code: "provider_key_not_found", message: "Provider key not found" });
      if (path.endsWith("/verify")) {
        Object.assign(record, options.verdict ?? { verification_state: "valid", verification_reason: null }, { verification_checked_at: "2026-11-26T10:00:00Z" });
        return json(record);
      }
      if (path.endsWith("/credit")) {
        const credit = record.credit as Record<string, unknown> & { amount_cents: number };
        const spent = typeof payload.spent_cents === "number" ? payload.spent_cents : credit.amount_cents - Number(payload.remaining_cents);
        record.credit = { ...credit, spent_cents: spent, remaining_cents: Math.max(0, credit.amount_cents - spent), exhausted: spent >= credit.amount_cents, adjusted_at: "2026-12-04T12:00:00Z" };
        return json(record);
      }
      if (path.endsWith("/current")) {
        if (record.credit) return fail({ status: 409, code: "provider_key_credit_ordered", message: "A key with a monthly credit is used in reset order" });
        if (!usableKey(record)) return fail({ status: 409, code: "provider_key_not_usable", message: "Only an active key that is not invalid can be the current key" });
        current[record.provider] = record.id;
        return json({ provider: record.provider, current_key_id: record.id });
      }
      if (path.endsWith("/state")) {
        record.state = String(payload.state);
        return json(record);
      }
      if (method === "PATCH") {
        if (typeof payload.label === "string") record.label = payload.label;
        if (typeof payload.base_url === "string") record.base_url = payload.base_url || null;
        if (typeof payload.key === "string") Object.assign(record, { key_hint: "sk-…new1", verification_state: "unverified" });
        if (payload.credit_cents === null) record.credit = null;
        else if (typeof payload.credit_cents === "number") record.credit = makeCredit(payload.credit_cents, Number(payload.credit_reset_day ?? 1));
        return json(record);
      }
      if (method === "DELETE") {
        keys.splice(keys.indexOf(record), 1);
        return json({ id });
      }
    }
    return json(fixture(path));
  });
  return { writes, keys, control, releaseList: () => releaseList?.() };
}

function makeCredit(amount_cents: number, reset_day: number, extra: Record<string, unknown> = {}) {
  return {
    amount_cents, reset_day, period_start: "2026-11-12T00:00:00.000Z", next_reset_at: `2026-12-${String(reset_day).padStart(2, "0")}T00:00:00.000Z`,
    spent_cents: 0, remaining_cents: amount_cents, exhausted: false, provider_refused_at: null, unmetered_requests: 0, unpriced_model: null, adjusted_at: null, ...extra,
  };
}

const PAGE = "/admin/api-keys?tab=openai";
const tabPage = (provider: string) => `/admin/api-keys?tab=${provider}`;
const region = (page: Page, label: string) => page.getByRole("region", { name: `${label} keys` });
const rowOf = (page: Page, label: string) => page.locator("tr[data-key-id]").filter({ hasText: label });
async function rowAction(page: Page, label: string, action: string) {
  await page.getByRole("button", { name: `Actions for ${label}`, exact: true }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}
const mutating = (writes: Write[]) => writes.filter((w) => w.method !== "GET");

test("lists each provider's keys in failover order with their verdicts", async ({ page }) => {
  await providerKeys(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1, name: "API keys" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "OpenAI keys" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tablist", { name: "API keys sections" }).getByRole("tab")).toHaveText(["Gateway keys", "Routing", "OpenAI keys", "Anthropic keys", "xAI keys", "Moonshot AI keys"]);
  // One provider per tab: never two providers' keys in one view.
  await expect(page.getByRole("heading", { level: 2, name: "OpenAI", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Anthropic", exact: true })).toHaveCount(0);

  const openai = region(page, "OpenAI");
  await expect(openai.locator("tr[data-key-id]")).toHaveText([/Primary/, /Backup/, /Old project/]);
  await expect(rowOf(page, "Primary")).toContainText("Verified");
  await expect(rowOf(page, "Primary")).toContainText("In use");
  await expect(page.locator("#provider-openai")).toContainText("Requests go to Primary.");
  await expect(rowOf(page, "Primary")).toContainText("No monthly credit");
  await expect(rowOf(page, "Backup")).toContainText("Paused");
  await expect(rowOf(page, "Backup")).toContainText("Not tried while paused");
  await expect(rowOf(page, "Old project")).toContainText("Rejected");
  await expect(rowOf(page, "Old project")).toContainText("Skipped in failover");
  // The reason and the endpoint sit in the row's detail.
  await page.getByRole("button", { name: "Details for Old project", exact: true }).click();
  await expect(page.getByTestId("provider-key-detail")).toContainText("Rejected: HTTP 401.");
  await expect(page.getByTestId("provider-key-detail")).toContainText("https://api.openai.com/v1");
  await expect(page.locator("#provider-openai")).toContainText("1 of 3 keys usable");
  await expect(page.locator("#provider-openai").getByRole("link", { name: "Change under Routing" })).toHaveAttribute("href", "/admin/api-keys?tab=routing#exposed-apis");

  const axe = await new AxeBuilder({ page }).include("main").analyze();
  expect(axe.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? ""))).toEqual([]);

  await page.getByRole("tab", { name: "Anthropic keys" }).click();
  await expect(page).toHaveURL(/\?tab=anthropic$/);
  await expect(rowOf(page, "Claude team")).toContainText("Unchecked");
  await expect(region(page, "Anthropic").locator("tr[data-key-id]")).toHaveText([/Claude team/]);

  // An empty provider says what a key is for and offers to add one; xAI has no credit column.
  await page.getByRole("tab", { name: "xAI keys" }).click();
  await expect(page.locator("#provider-xai")).toContainText("No xAI keys");
  await expect(page.getByRole("button", { name: "Add xAI key", exact: true })).toBeVisible();
  await expect(page.locator("#provider-xai")).toContainText("/grok/v1 answered by:");
  await expect(page.getByRole("columnheader", { name: "Monthly credit" })).toHaveCount(0);
  // Each provider names the surface it answers: Moonshot AI is the /kimi/v1 key path.
  await page.getByRole("tab", { name: "Moonshot AI keys" }).click();
  await expect(page.locator("#provider-moonshot")).toContainText("/kimi/v1 answered by: Subscription");
});

test("an upstream API without a usable key warns beside its table", async ({ page }) => {
  await providerKeys(page, { sources: { openai: "upstream" }, keys: [makeKey(3, "openai", "Old project", 0, { verification_state: "invalid" })] });
  await page.goto(PAGE);
  const section = page.locator("#provider-openai");
  await expect(section).toContainText("Provider API key");
  await expect(section.getByRole("status")).toContainText("/v1 is answered by a provider API key, but no OpenAI key is usable: its requests fail (503)");
});

test("a fallback API without a usable key says the subscription answers instead", async ({ page }) => {
  await providerKeys(page, { sources: { openai: "upstream" }, fallbacks: { openai: "emulated" }, keys: [makeKey(1, "openai", "Primary", 0)] });
  await page.goto(PAGE);
  const section = page.locator("#provider-openai");
  await expect(section).toContainText("Provider API key, then subscription");
  await rowAction(page, "Primary", "Pause key");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("/v1 is answered by Provider API key, then subscription, so a subscription answers its requests instead, spending subscription quota");
  await expect(dialog).not.toContainText("503");
});

test("the retired /admin/provider-keys URL and Provider keys tab open the provider's tab", async ({ page }) => {
  await providerKeys(page);
  await page.goto("/admin/provider-keys#provider-xai");
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=xai$/);
  await expect(page.locator("#provider-xai")).toBeVisible();
  await page.goto("/admin/provider-keys");
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=openai$/);
  await expect(page.getByRole("tab", { name: "OpenAI keys" })).toHaveAttribute("aria-selected", "true");
  await page.goto("/admin/api-keys?tab=provider-keys#provider-anthropic");
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=anthropic#provider-anthropic$/);
  await expect(page.getByRole("tab", { name: "Anthropic keys" })).toHaveAttribute("aria-selected", "true");
});

test("shows loading, then a denial without retry", async ({ page }) => {
  const state = await providerKeys(page, { list: "hold" });
  await page.goto(PAGE);
  await expect(page.getByRole("status", { name: "Loading" })).toBeVisible();
  state.control.list = "deny";
  state.releaseList();
  await expect(page.getByText("No access", { exact: true })).toBeVisible();
  await expect(page.getByText("You need the auth.read_metadata capability. An owner or admin can grant it.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
});

test("a load failure offers retry and recovers", async ({ page }) => {
  const state = await providerKeys(page, { list: "fail" });
  await page.goto(PAGE);
  await expect(page.getByRole("alert")).toContainText("Could not load provider keys: Database unavailable");
  state.control.list = "ok";
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(rowOf(page, "Primary")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a failed refresh keeps the loaded keys and says so", async ({ page }) => {
  await providerKeys(page, { list: "fail-after-first" });
  await page.goto(PAGE);
  await expect(rowOf(page, "Primary")).toBeVisible();
  await rowAction(page, "Primary", "Verify key");
  await expect(page.getByRole("alert").filter({ hasText: "Refresh failed. Showing previously loaded keys." })).toBeVisible({ timeout: 10_000 });
  await expect(rowOf(page, "Primary")).toBeVisible();
});

test("without keys.manage the page is read-only", async ({ page }) => {
  const state = await providerKeys(page, { capabilities: CAPABILITIES.filter((c) => c !== "keys.manage") });
  await page.goto(PAGE);
  await expect(rowOf(page, "Primary")).toBeVisible();
  await expect(page.getByText("Read-only: adding, changing, ordering and deleting provider keys requires the keys.manage capability.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add key", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Actions for / })).toHaveCount(0);
  await page.goto(tabPage("xai"));
  await expect(page.locator("#provider-xai")).toContainText("No xAI keys");
  await expect(page.getByRole("button", { name: "Add xAI key" })).toHaveCount(0);
  expect(mutating(state.writes)).toEqual([]);
});

test("a switched-off engine hides its provider's tab and a link to it says why", async ({ page }) => {
  await providerKeys(page, { disabledEngines: ["claude"] });
  await page.goto(PAGE);
  await expect(rowOf(page, "Primary")).toBeVisible();
  await expect(page.getByRole("tab", { name: "Anthropic keys" })).toHaveCount(0);
  await page.goto(tabPage("anthropic"));
  await expect(page.getByText("Claude is switched off", { exact: true })).toBeVisible();
  await expect(page.getByText("1 stored key is kept.", { exact: false })).toBeVisible();
  await expect(rowOf(page, "Claude team")).toHaveCount(0);
});

test("reflows at 320 px without horizontal overflow", async ({ page }) => {
  await providerKeys(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE);
  await expect(rowOf(page, "Primary")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const actions = page.getByRole("button", { name: "Actions for Primary", exact: true });
  await actions.scrollIntoViewIfNeeded();
  await expect(actions).toBeInViewport();
  await page.getByRole("button", { name: "Add key", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("API key")).toBeVisible();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("adding a key chains a verification and shows its verdict", async ({ page }) => {
  const state = await providerKeys(page, { verdict: { verification_state: "valid", verification_reason: "restricted (HTTP 403)" } });
  await page.goto(tabPage("xai"));
  await page.getByRole("button", { name: "Add key", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("xAI · its key answers /grok/v1");
  // xAI has no price table: no credit fields.
  await expect(dialog.getByLabel("Monthly API credit (optional)")).toHaveCount(0);
  await dialog.getByLabel("Name").fill("Grok research");
  const keyField = dialog.getByLabel("API key");
  await expect(keyField).toHaveAttribute("type", "password");
  await keyField.fill("xai-0123456789abcdef0123");
  await dialog.getByRole("button", { name: "Add key", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved and verified: xAI accepted the key with limited rights (restricted (HTTP 403))." })).toBeVisible();
  expect(mutating(state.writes)).toEqual([
    { method: "POST", path: "/admin/provider-keys", body: { provider: "xai", label: "Grok research", key: "xai-0123456789abcdef0123" } },
    { method: "POST", path: "/admin/provider-keys/100/verify", body: {} },
  ]);
  await expect(dialog.getByRole("button", { name: "Verify again" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(region(page, "xAI").locator("tr[data-key-id]")).toHaveText([/Grok research/]);
});

test("a rejected key can be verified again from the dialog", async ({ page }) => {
  const state = await providerKeys(page, { verdict: { verification_state: "invalid", verification_reason: "HTTP 401" } });
  await page.goto(tabPage("xai"));
  await page.getByRole("button", { name: "Add xAI key", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Wrong key");
  await dialog.getByLabel("API key").fill("xai-0123456789abcdef0123");
  await dialog.getByRole("button", { name: "Add key", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved, but xAI rejected the key (HTTP 401). It is skipped in failover until you replace it." })).toBeVisible();
  await dialog.getByRole("button", { name: "Verify again", exact: true }).click();
  await expect.poll(() => mutating(state.writes).map((w) => w.path)).toEqual(["/admin/provider-keys", "/admin/provider-keys/100/verify", "/admin/provider-keys/100/verify"]);
});

test("field errors stay beside their field and keep the draft", async ({ page }) => {
  const state = await providerKeys(page, { createError: { status: 400, code: "gateway_key_not_allowed", message: "key is a gateway key" } });
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Add key", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Add key", exact: true }).click();
  await expect(dialog).toContainText("Name the key, for example the account or project it belongs to.");
  await expect(dialog).toContainText("Paste the API key.");
  expect(mutating(state.writes)).toEqual([]);

  await dialog.getByLabel("Name").fill("Pasted the wrong thing");
  await dialog.getByLabel("API key").fill("sk-cdx-0123456789abcdef0123");
  await dialog.getByLabel("Base URL (optional)").fill("ftp://example.com");
  await dialog.getByRole("button", { name: "Add key", exact: true }).click();
  await expect(dialog).toContainText("Enter a full URL that starts with https://.");
  expect(mutating(state.writes)).toEqual([]);

  await dialog.getByLabel("Base URL (optional)").fill("");
  await dialog.getByRole("button", { name: "Add key", exact: true }).click();
  await expect(dialog.getByLabel("API key")).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toContainText("This is a gateway key issued by this orchestrator, not a provider API key.");
  await expect(dialog.getByLabel("Name")).toHaveValue("Pasted the wrong thing");
  // A refused save is never followed by a verification.
  expect(mutating(state.writes).map((w) => w.path)).toEqual(["/admin/provider-keys"]);
});

test("editing sends only the changed fields and never prefills the key", async ({ page }) => {
  const state = await providerKeys(page);
  await page.goto(PAGE);
  await rowAction(page, "Primary", "Edit key");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Edit Primary" })).toBeVisible();
  await expect(dialog.getByLabel("Name")).toHaveValue("Primary");
  await expect(dialog.getByLabel("New API key")).toHaveValue("");
  await expect(dialog.getByLabel("New API key")).toHaveAttribute("type", "password");
  await expect(dialog.getByRole("button", { name: "Save key", exact: true })).toBeDisabled();

  // A rename is not a new credential: no verification follows.
  await dialog.getByLabel("Name").fill("Primary account");
  await dialog.getByRole("button", { name: "Save key", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(mutating(state.writes)).toEqual([{ method: "PATCH", path: "/admin/provider-keys/1", body: { label: "Primary account" } }]);
  await expect(rowOf(page, "Primary account")).toBeVisible();

  // A new base URL is checked again.
  await rowAction(page, "Primary account", "Edit key");
  await dialog.getByLabel("Base URL (optional)").fill("https://eu.api.openai.com/v1");
  await dialog.getByRole("button", { name: "Save key", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved and verified: OpenAI accepted the key." })).toBeVisible();
  expect(mutating(state.writes).slice(1)).toEqual([
    { method: "PATCH", path: "/admin/provider-keys/1", body: { base_url: "https://eu.api.openai.com/v1" } },
    { method: "POST", path: "/admin/provider-keys/1/verify", body: {} },
  ]);
});

test("closing a dirty dialog asks before discarding", async ({ page }) => {
  await providerKeys(page);
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Add key", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Half typed");
  const prompts: string[] = [];
  page.once("dialog", async (prompt) => { prompts.push(prompt.message()); await prompt.dismiss(); });
  await page.keyboard.press("Escape");
  await expect(dialog.getByLabel("Name")).toHaveValue("Half typed");
  expect(prompts).toEqual(["Discard this provider key?"]);
});

test("Move up and Move down reorder by posting the full order", async ({ page }) => {
  const state = await providerKeys(page);
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Actions for Primary", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Move up", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await rowAction(page, "Backup", "Move up");
  await expect(region(page, "OpenAI").locator("tr[data-key-id]")).toHaveText([/Backup/, /Primary/, /Old project/]);
  expect(mutating(state.writes)).toEqual([{ method: "POST", path: "/admin/provider-keys/order", body: { provider: "openai", ids: [2, 1, 3] } }]);
  await expect(page.getByText("Backup moved to position 1 of the keys without a credit")).toBeAttached();
});

test("deleting names the failover consequence before it runs", async ({ page }) => {
  const state = await providerKeys(page, {
    sources: { openai: "upstream" },
    keys: [makeKey(1, "openai", "Primary", 0), makeKey(5, "openai", "Second", 1)],
  });
  await page.goto(PAGE);
  await rowAction(page, "Primary", "Delete key");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Delete Primary?" })).toBeVisible();
  await expect(dialog).toContainText("The OpenAI key sk-…0001 is removed from this server.");
  await expect(dialog).toContainText("It is the key in use. The next key, Second, takes over.");
  await dialog.getByRole("button", { name: "Delete key", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rowOf(page, "Primary")).toHaveCount(0);

  await rowAction(page, "Second", "Delete key");
  await expect(dialog).toContainText("It is the last usable OpenAI key. /v1 is answered by Provider API key, so its requests fail (503)");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(rowOf(page, "Second")).toBeVisible();
  expect(mutating(state.writes)).toEqual([{ method: "DELETE", path: "/admin/provider-keys/1", body: null }]);
});

test("uses a chosen key first and stops on request", async ({ page }) => {
  const state = await providerKeys(page, {
    keys: [makeKey(1, "openai", "Primary", 0), makeKey(5, "openai", "Second", 1), makeKey(6, "openai", "Paused one", 2, { state: "paused" })],
  });
  await page.goto(PAGE);
  const inUse = region(page, "OpenAI").getByText("In use", { exact: true });
  await expect(inUse).toHaveCount(1);
  await expect(rowOf(page, "Primary")).toContainText("In use");

  // A paused key cannot be chosen.
  await page.getByRole("button", { name: "Actions for Paused one", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Use this key first", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await rowAction(page, "Second", "Use this key first");
  await expect(rowOf(page, "Second")).toContainText("In use");
  await expect(rowOf(page, "Second")).toContainText("Preferred");
  await expect(rowOf(page, "Primary")).not.toContainText("In use");
  await expect(page.locator("#provider-openai")).toContainText("Requests go to Second, then Primary.");
  await expect(page.getByTestId("preferred-summary")).toContainText("Second is used first, ahead of this order. When the provider refuses it, the next key takes over until it works again.");
  await expect(page.getByRole("tabpanel", { name: "OpenAI keys" }).getByRole("status").filter({ hasText: "Second is now used first" })).toBeAttached();

  // Deleting a key that is not in use says nothing changes for traffic.
  await rowAction(page, "Primary", "Delete key");
  await expect(page.getByRole("dialog")).toContainText("It is not the key in use, so requests still go to Second");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();

  await rowAction(page, "Second", "Stop using this key first");
  await expect(rowOf(page, "Second")).not.toContainText("Preferred");
  await expect(rowOf(page, "Primary")).toContainText("In use");
  await expect(page.getByTestId("preferred-summary")).toHaveCount(0);
  expect(mutating(state.writes)).toEqual([
    { method: "POST", path: "/admin/provider-keys/preferred", body: { provider: "openai", key_id: 5 } },
    { method: "POST", path: "/admin/provider-keys/preferred", body: { provider: "openai", key_id: null } },
  ]);
});

test("pausing the last usable key of an upstream API asks first", async ({ page }) => {
  const state = await providerKeys(page, { sources: { openai: "upstream" }, keys: [makeKey(1, "openai", "Primary", 0)] });
  await page.goto(PAGE);
  await rowAction(page, "Primary", "Pause key");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Pause Primary?" })).toBeVisible();
  await expect(dialog).toContainText("its requests fail (503)");
  expect(mutating(state.writes)).toEqual([]);
  await dialog.getByRole("button", { name: "Pause key", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rowOf(page, "Primary")).toContainText("Paused");
  expect(mutating(state.writes)).toEqual([{ method: "POST", path: "/admin/provider-keys/1/state", body: { state: "paused" } }]);
});

test("the verify row action shows the provider's verdict in the row", async ({ page }) => {
  const state = await providerKeys(page, { verdict: { verification_state: "invalid", verification_reason: "HTTP 401" } });
  await page.goto(tabPage("anthropic"));
  await rowAction(page, "Claude team", "Verify key");
  await expect(rowOf(page, "Claude team")).toContainText("Rejected");
  await expect(page.getByText("Claude team: Rejected, HTTP 401")).toBeAttached();
  expect(mutating(state.writes)).toEqual([{ method: "POST", path: "/admin/provider-keys/4/verify", body: {} }]);
});

test("a key's monthly credit: bar, reset order, no pointer, and a correction", async ({ page }) => {
  const state = await providerKeys(page, {
    keys: [
      makeKey(1, "anthropic", "Team org", 0, { credit: makeCredit(20_000, 20, { spent_cents: 5_700, remaining_cents: 14_300 }) }),
      makeKey(2, "anthropic", "Max plan", 1, { credit: makeCredit(20_000, 12) }),
      makeKey(3, "anthropic", "Pay as you go", 2),
    ],
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(tabPage("anthropic"));
  // Credit left by soonest reset first, then the key without a credit.
  await expect(region(page, "Anthropic").locator("tr[data-key-id]")).toHaveText([/Max plan/, /Team org/, /Pay as you go/]);
  await expect(page.locator("#provider-anthropic")).toContainText("Requests go to Max plan, then Team org, then Pay as you go.");
  await expect(rowOf(page, "Max plan")).toContainText("In use");
  await expect(rowOf(page, "Team org")).toContainText("$143 of $200 left · resets 20 Dec");
  // The meter's name carries what it shows and that the figure is this server's estimate.
  await expect(rowOf(page, "Team org").getByRole("button", {
    name: "Monthly credit of Team org: 72% $143 of $200 left · resets 20 Dec (00:00 UTC), an estimate by this server",
    exact: true,
  })).toBeVisible();
  await expect(rowOf(page, "Pay as you go")).toContainText("No monthly credit");

  // A key with a credit is used in reset order: it cannot be moved, only chosen to go first.
  await page.getByRole("button", { name: "Actions for Team org", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Use this key first", exact: true })).toHaveCount(1);
  await expect(page.getByRole("menuitem", { name: "Move up", exact: true })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Correct credit left…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("This server estimates $143 of $200 left until 20 Dec.");
  await dialog.getByLabel("Amount (USD)").fill("50");
  await dialog.getByRole("button", { name: "Save correction", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rowOf(page, "Team org")).toContainText("$50 of $200 left");
  expect(mutating(state.writes)).toEqual([{ method: "POST", path: "/admin/provider-keys/1/credit", body: { remaining_cents: 5_000 } }]);

  const axe = await new AxeBuilder({ page }).include("main").analyze();
  expect(axe.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? ""))).toEqual([]);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`an API that drains the monthly credit says what is left, who answers and which keys it does not use (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    const state = await providerKeys(page, {
      sources: { anthropic: "upstream" }, fallbacks: { anthropic: "credit_drain" },
      keys: [
        makeKey(1, "anthropic", "Team org", 0, { credit: makeCredit(20_000, 20, { spent_cents: 5_700, remaining_cents: 14_300 }) }),
        makeKey(2, "anthropic", "Max plan", 1, { credit: makeCredit(20_000, 12, { spent_cents: 20_000, remaining_cents: 0, exhausted: true }) }),
        makeKey(3, "anthropic", "Pay as you go", 2),
      ],
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(tabPage("anthropic"));
    const section = page.locator("#provider-anthropic");
    const summary = page.getByTestId("drain-summary");
    await expect(section).toContainText("Monthly credit, then subscription");
    await expect(summary).toHaveText("$143 of $400 monthly credit left across 2 keys. Team org answers /anthropic/v1 now; when the credit is used up, a subscription does. The next renewal is on 12 Dec (00:00 UTC).");
    await expect(section).toContainText("Requests go to Team org, then to a subscription.");
    await expect(rowOf(page, "Team org")).toContainText("In use");
    await expect(rowOf(page, "Max plan")).toContainText("Not used until the credit renews");
    await expect(rowOf(page, "Pay as you go")).toContainText("Not used by /anthropic/v1: no monthly credit");
    await page.screenshot({ path: `test-results/credit-drain-table-${colorScheme}.png`, fullPage: true });
    const axe = await new AxeBuilder({ page }).include("main").analyze();
    expect(axe.violations.filter((v) => ["critical", "serious"].includes(v.impact ?? ""))).toEqual([]);

    // A paid key may be preferred, but this API still does not use it.
    await rowAction(page, "Pay as you go", "Use this key first");
    await expect(rowOf(page, "Pay as you go")).toContainText("Preferred, on hold");
    await expect(rowOf(page, "Team org")).toContainText("In use");
    await expect(page.getByTestId("preferred-summary")).toContainText("it has no monthly credit");

    // The last credit goes: the subscription answers now, no key is in use.
    Object.assign(state.keys.find((k) => k.id === 1)!, { credit: makeCredit(20_000, 20, { spent_cents: 20_000, remaining_cents: 0, exhausted: true }) });
    await page.reload();
    await expect(summary).toContainText("The monthly credit is used up: a subscription answers /anthropic/v1 now.");
    await expect(section.getByText("In use", { exact: true })).toHaveCount(0);
  });
}

test("a preferred key whose credit is used up is on hold and the normal order applies", async ({ page }) => {
  const state = await providerKeys(page, {
    keys: [
      makeKey(1, "anthropic", "Team org", 0, { credit: makeCredit(20_000, 20, { spent_cents: 18_652, remaining_cents: 0, exhausted: true, provider_refused_at: "2026-12-07T11:19:31Z" }) }),
      makeKey(2, "anthropic", "Max plan", 1, { credit: makeCredit(20_000, 12) }),
    ],
  });
  await page.goto(tabPage("anthropic"));
  await expect(rowOf(page, "Max plan")).toContainText("In use");
  await rowAction(page, "Team org", "Use this key first");
  await expect(rowOf(page, "Team org")).toContainText("Preferred, on hold");
  await expect(rowOf(page, "Max plan")).toContainText("In use");
  await expect(page.getByTestId("preferred-summary")).toContainText(
    "Team org is chosen to be used first, but its credit is used up: the order above applies until it can be used again.",
  );
  expect(mutating(state.writes)).toEqual([{ method: "POST", path: "/admin/provider-keys/preferred", body: { provider: "anthropic", key_id: 1 } }]);
});

test("entering a credit in the key dialog sends cents and the reset day", async ({ page }) => {
  const state = await providerKeys(page);
  await page.goto(PAGE);
  await rowAction(page, "Primary", "Edit key");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Renews on day")).toBeDisabled();
  await dialog.getByLabel("Monthly API credit (optional)").fill("200");
  await dialog.getByRole("button", { name: "Save key", exact: true }).click();
  await expect(dialog).toContainText("Enter the day of the month the credit renews");
  await dialog.getByLabel("Renews on day").fill("12");
  await dialog.getByRole("button", { name: "Save key", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(mutating(state.writes)).toEqual([{ method: "PATCH", path: "/admin/provider-keys/1", body: { credit_cents: 20_000, credit_reset_day: 12 } }]);
  await expect(rowOf(page, "Primary")).toContainText("$200 of $200 left · resets 12 Dec");
});
