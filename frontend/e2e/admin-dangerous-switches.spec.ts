/**
 * D-2: a change that widens trust or ends running work asks once; cancelling
 * leaves the control as it was, and the way back is one click.
 */
import { expect, test, type Page } from "@playwright/test";
import { fixture, installFixtures, pick } from "./admin-fixtures";

type Write = { path: string; method: string; body: unknown };

async function serve(page: Page, state: Record<string, unknown>, writes: Write[]) {
  await installFixtures(page, (path, body) => {
    if (body != null) writes.push({ path, method: "POST", body });
    return state[path] as Record<string, unknown> | undefined;
  });
}

test("API traffic: Off asks once and says the console stops; the open tab turns it back on in one click", async ({ page }) => {
  const writes: Write[] = [];
  const state: Record<string, unknown> = { "/admin/api/state": { disabled: false } };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/api/state" && body != null) {
      writes.push({ path, method: "POST", body });
      state[path] = { disabled: (body as { disabled: boolean }).disabled };
    }
    return state[path] as Record<string, unknown> | undefined;
  });
  await page.goto("/admin/api-keys#configuration");
  const traffic = page.getByRole("switch", { name: "API traffic: On" });
  await expect(traffic).toBeChecked();
  await traffic.click();
  const ask = page.getByRole("dialog", { name: "Turn off all API traffic?" });
  await expect(ask).toContainText("This console and sign-in stop too.");
  await expect(ask).toContainText("Stay on this page");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(traffic).toBeChecked();
  expect(writes).toEqual([]);

  await traffic.click();
  await ask.getByRole("button", { name: "Turn off API traffic" }).click();
  await expect.poll(() => writes.map((w) => w.body)).toEqual([{ disabled: true }]);
  // Now every request but the switch's own answers 503, code chunks included, as the server's kill switch does.
  await page.route("**/admin/**", (route) =>
    new URL(route.request().url()).pathname === "/admin/api/state"
      ? route.fallback()
      : route.fulfill({ status: 503, json: { status: "error", code: "api_disabled", message: "API disabled by administrator" } }));
  const off = page.getByRole("switch", { name: "API traffic: Off" });
  await expect(off).not.toBeChecked();
  // A background session recheck (here: the tab becoming visible) fails with 503 and must not take the switch away.
  const statusReads = page.waitForResponse((response) => new URL(response.url()).pathname === "/admin/auth/status");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  expect((await statusReads).status()).toBe(503);
  await expect(off).toBeEnabled();
  await off.click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => writes.map((w) => w.body)).toEqual([{ disabled: true }, { disabled: false }]);
  await expect(page.getByRole("switch", { name: "API traffic: On" })).toBeChecked();
});

test("trusting a host asks once; taking trust away is one click", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown>; overview: unknown };
  let secure = false;
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/hosts/1/secure") {
      writes.push(body);
      secure = (body as { secure: boolean }).secure;
      return { host: { ...detail.host, secure } };
    }
    if (path === "/admin/hosts/1/detail") return { ...detail, host: { ...detail.host, secure } };
  });
  await page.goto("/admin/hosts/1");
  const trusted = page.getByRole("switch", { name: "Trusted host", exact: true });
  await expect(trusted).not.toBeChecked();
  await trusted.click();
  const ask = page.getByRole("dialog", { name: "Trust console.example.test?" });
  await expect(ask).toContainText("may fetch the fleet's credentials at any time");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(trusted).not.toBeChecked();
  expect(writes).toEqual([]);
  await trusted.click();
  await ask.getByRole("button", { name: "Trust host" }).click();
  await expect.poll(() => writes).toEqual([{ secure: true }]);
  await expect(trusted).toBeChecked();
  await trusted.click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => writes).toEqual([{ secure: true }, { secure: false }]);
});

test("role checks back to compatible is one click", async ({ page }) => {
  const writes: Write[] = [];
  await serve(page, { "/admin/authorization": { mode: "strict", updated_at: null, would_deny: [] } }, writes);
  await page.goto("/admin/settings?group=agents");
  await pick(page, page.getByRole("combobox", { name: "Role checks mode" }), /^Compatible/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => writes.filter((w) => w.path === "/admin/authorization").map((w) => w.body)).toEqual([{ mode: "compatible" }]);
});

test("checking DNS names asks once, because it can lock hosts out; off is one click", async ({ page }) => {
  let enabled = false, fail = true;
  const writes: unknown[] = [];
  await installFixtures(page);
  await page.route("**/admin/reverse-dns", (route) => {
    if (route.request().method() === "POST") {
      if (fail) return route.fulfill({ status: 503, json: { status: "error", message: "Save unavailable" } });
      const body = route.request().postDataJSON() as { enabled: boolean };
      writes.push(body);
      enabled = body.enabled;
    }
    return route.fulfill({ json: { status: "ok", data: { enabled } } });
  });
  await page.goto("/admin/settings#reverse-dns");
  const names = page.getByRole("switch", { name: "DNS name check", exact: true });
  const ask = page.getByRole("dialog", { name: "Check the DNS name of every host?" });
  await expect(names).not.toBeChecked();
  await names.press("Space");
  await expect(ask).toContainText("That can lock out hosts that work today. Hosts with open access are not checked.");
  await ask.getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(ask).toHaveCount(0);
  // Cancelled: the switch shows what is stored, and the keyboard is back on it.
  await expect(names).not.toBeChecked();
  await expect(names).toBeFocused();
  expect(writes).toEqual([]);
  await names.press("Space");
  await ask.getByRole("button", { name: "Turn on the check" }).click();
  await expect(ask).toContainText("Could not turn on the check: Save unavailable");
  await expect(names).not.toBeChecked();
  fail = false;
  await ask.getByRole("button", { name: "Turn on the check" }).click();
  await expect(ask).toHaveCount(0);
  await expect(names).toBeChecked();
  await expect(names).toBeFocused();
  await names.click();
  await expect(names).not.toBeChecked();
  await expect(ask).toHaveCount(0);
  expect(writes).toEqual([{ enabled: true }, { enabled: false }]);
});

test("raising an external client to operator asks once; lowering it saves directly", async ({ page }) => {
  const client = (trust: string) => ({ id: "a", name: "bot-a", description: "", trust, enabled: true, key_prefix: "ka", project_repository_key: null, address: null, last_poll_at: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
  let trust = "trusted";
  const patches: unknown[] = [];
  await installFixtures(page, (path) => (path === "/admin/external-clients" ? { clients: [client(trust)] } : undefined));
  await page.route("**/admin/external-clients/a", (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const body = route.request().postDataJSON() as { trust: string };
    patches.push(body.trust);
    trust = body.trust;
    return route.fulfill({ json: { status: "ok", data: { client: client(trust) } } });
  });
  await page.goto("/admin/external-clients");
  const edit = () => page.getByRole("button", { name: "bot-a", exact: true }).click();
  const choose = (level: string) => page.getByRole("radiogroup", { name: "Trust", exact: true }).getByRole("radio", { name: level, exact: true }).click();
  await edit();
  await choose("Operator");
  await page.getByRole("button", { name: "Save changes" }).click();
  const ask = page.getByRole("dialog", { name: "Give bot-a operator trust?" });
  await expect(ask).toContainText("like instructions from their own human user");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(patches).toEqual([]);
  await page.getByRole("button", { name: "Save changes" }).click();
  await ask.getByRole("button", { name: "Give operator trust" }).click();
  await expect.poll(() => patches).toEqual(["operator"]);

  await expect(page.getByRole("dialog")).toHaveCount(0);
  await edit();
  await choose("Peer");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => patches).toEqual(["operator", "peer"]);
});

test("turning the secrets store off asks once; on is one click", async ({ page }) => {
  let state = { enabled: true, count: 3, updated_at: null };
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/secrets/state" && body != null) {
      writes.push(body);
      state = { ...state, enabled: (body as { enabled: boolean }).enabled };
    }
    if (path === "/admin/secrets/state") return state;
    if (path === "/admin/secrets") return { secrets: [] };
  });
  await page.goto("/admin/secrets");
  const store = page.getByRole("switch", { name: "Fleet secrets store" });
  // The switch sits behind the page's options; a dialog closes them again.
  const showSwitch = async () => { if (!(await store.isVisible())) await page.getByRole("button", { name: "Secrets options", exact: true }).click(); };
  await showSwitch();
  await expect(store).toBeChecked();
  await store.click();
  const ask = page.getByRole("dialog", { name: "Turn off the secrets store?" });
  await expect(ask).toContainText("agent work that needs a stored credential fails");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  await showSwitch();
  await expect(store).toBeChecked();
  expect(writes).toEqual([]);
  await store.click();
  await ask.getByRole("button", { name: "Turn off secrets store" }).click();
  await expect.poll(() => writes).toEqual([{ enabled: false }]);
  await expect(ask).toHaveCount(0);
  await showSwitch();
  await expect(store).not.toBeChecked();
  await store.click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => writes).toEqual([{ enabled: false }, { enabled: true }]);
});

test("turning agent sessions off asks once with the queued count; on is one click", async ({ page }) => {
  let state = { enabled: true, active_sessions: 2, queued_messages: 3, dead_messages: 0 };
  const writes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/agent-portal/state" && body != null) {
      writes.push(body);
      state = { ...state, enabled: (body as { enabled: boolean }).enabled };
    }
    if (path === "/admin/agent-portal/state") return state;
  });
  await page.goto("/admin/settings#agent-sessions");
  const sessions = page.getByRole("switch", { name: "Agent sessions", exact: true });
  await expect(sessions).toBeChecked();
  await sessions.click();
  const ask = page.getByRole("dialog", { name: "Turn off agent sessions?" });
  await expect(ask).toContainText("3 queued inputs are cancelled and console relays to active sessions end at once.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(sessions).toBeChecked();
  expect(writes).toEqual([]);
  await sessions.click();
  await ask.getByRole("button", { name: "Turn off agent sessions" }).click();
  await expect.poll(() => writes).toEqual([{ enabled: false }]);
  await expect(sessions).not.toBeChecked();
  await sessions.click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => writes).toEqual([{ enabled: false }, { enabled: true }]);
});
