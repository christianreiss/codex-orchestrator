/**
 * What the console matrix captures: the route list, the state variants and the
 * demo answers that make a variant. Everything here is neutral demo data
 * (example.net, Ada-style names, the fixed clock of the README fleet).
 */
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { adminFixture, DEMO_TIME, setupStatus } from "../readme-shots/fixtures.ts";

export const HOLD = Symbol("hold");
export interface Reply { status?: number; body: unknown }
/** `base()` answers the demo fleet's own reading (of this path, or of another one given), for a variant that changes one field of it. */
export type Respond = (path: string, method: string, search: URLSearchParams, base: (path?: string) => unknown) => Reply | typeof HOLD | undefined;

export interface Variant {
  id: string;
  /** Base routes it applies to; without it the variant is generic (every route not excluded). */
  only?: string[];
  except?: string[];
  /** Replaces the route's URL (deep link to a step, a token, ...). */
  url?: string;
  signedOut?: boolean;
  /** The variant exists only up to this window width (the mobile menu). */
  maxWidth?: number;
  respond?: Respond;
  /** Drive the page after it loaded. */
  act?: (page: Page) => Promise<void>;
  /** A claim about the screen; a false answer lands in the report as "state not reached". */
  reached?: (page: Page) => Promise<boolean>;
}

const NOW = Date.parse(DEMO_TIME);
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
const ahead = (s: number) => new Date(NOW + s * 1000).toISOString();

/** Every route of the design sweep (e2e/design-routes.json) plus its own variants and a few demo-fleet deep links. */
export function routes(): string[] {
  const listed = (JSON.parse(readFileSync("e2e/design-routes.json", "utf8")) as { path: string }[]).map((r) => r.path);
  const variants = [
    "/admin/library?type=commands", "/admin/library?type=output-styles", "/admin/library?type=memories",
    "/admin/library/subagents/design-fixture", "/admin/library/commands/design-fixture", "/admin/library/output-styles/design-fixture",
    "/admin/agents?view=graph", "/admin/agent-messaging?view=addresses", "/admin/agent-messaging?view=groups",
    "/admin/agent-messaging?view=deliveries",
    // The demo fleet is richer than the e2e fixtures here.
    "/admin/accounts?engine=claude", "/admin/projects/checkout-v2/board",
  ];
  return [...new Set([...listed, ...variants])].sort();
}

/** Signed-out surfaces: signed in, /admin/login would forward to Overview. */
export const SIGNED_OUT = new Set(["/admin/login", "/admin/password/reset"]);
/** Answers the shell needs whatever state a page is in. */
const SHELL = new Set(["/admin/auth/status", "/admin/theme", "/admin/ws/info", "/admin/setup/status"]);
const STATIC_ROUTES = ["/admin/login", "/admin/password/reset", "/admin/setup", "/admin/manual", "/admin/manual/accounts", "/admin"];

const failing = (status: number, body: Record<string, unknown>): Respond => (path, method) =>
  method === "GET" && !SHELL.has(path) && !path.startsWith("/admin/manual") ? { status, body: { status: "error", ...body } } : undefined;

export const unauthenticated: Reply = { body: { authenticated: false, enforced: true, user: null, roles: [], capabilities: [] } };

function loginReady(methods: string[], extra?: Respond): Respond {
  return (path, method, search, base) => {
    if (path === "/admin/auth/login/method") return { body: { methods } };
    return extra?.(path, method, search, base);
  };
}

async function toPassword(page: Page) {
  await page.locator("#username").fill("ada");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.locator("#password").waitFor({ timeout: 5000 });
}

/**
 * The Overview's signal list on the demo clock, with every one of its nine kinds waiting: access
 * request, waiting agent, a board question for you (the board fixture's inbox), fresh-start approval,
 * credential check down, account sign-in, banked reset worth using, stopped session and stuck wake-up. Needs you shows at most one row per kind and its
 * cap (`NEEDS_YOU_LIMIT`) equals the number of kinds, so this is the fullest the list can be.
 */
function manySignals(): Respond {
  const base = adminFixture("/admin/agent-sessions", new URLSearchParams()) as { sessions: Record<string, unknown>[] };
  const asking = {
    ...base.sessions[0], liveness: "live", read_only: false,
    pending_prompt: { id: "p1", version: 1, question: "Merge now?", options: [], created_at: ago(120) },
    needs_operator: { kind: "question", since: ago(120), summary: "Merge now?", prompt_id: "p1", prompt_version: 1, answer_mode: "both", choices: [] },
  };
  const usage = (short: number, weekly: number, resets: number) => ({ fetched_at: null, stale: false, short_used_percent: short, short_resets_at: null, weekly_used_percent: weekly, weekly_resets_at: ahead(resets) });
  const account = (id: number, engine: string, patch: Record<string, unknown>) => ({
    id, engine, label: `${engine}-${id}`, state: "enabled", verification_state: "verified", verification_reason: null, refresh_state: "idle",
    verification_checked_at: null, generation: 1, sessions: [], usage: usage(10, 10, 70 * 3600), ...patch,
  });
  const banked = ahead(8 * 86_400 + 45_000);
  const useNow = { state: "use_now", from: null, until: null, gain_hours: 7, text: "Use it now on claude-3: it saves about 7 h without capacity." };
  const grant = (key: string, ends: string, advice: unknown = null) => ({ grant_key: key.repeat(64), label: "One full limit reset", kind: "weekly", state: "usable", resets_total: 1, resets_left: 1, starts_at: null, ends_at: ends, clears: ["seven_day"], percent_used: {}, paused: false, usable_now: true, use_requires_limit: false, unavailable_reason: null, advice });
  return (path, _method, search, base) => {
    switch (path) {
      case "/admin/insecure-approvals/pending":
        return { body: { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.net", status: "pending", live: true, requested_at: ago(60), expires_at: ahead(600) }] } };
      case "/admin/hosts/insecure":
        return { body: { count: 1, active: 1, domains: [], domains_active: 0, fleet_window: { open: false, until: null, opened_at: null }, hosts: [{ id: 2, fqdn: "build-02.example.net", active: true, insecure_enabled_until: ahead(600), secure: false }] } };
      case "/admin/agent-sessions":
        return { body: { ...base, sessions: [asking] } };
      case "/admin/runner":
        return { body: { runner: { configured: true, ready: false, url: "http://runner.example.net", detail: "The verification runner did not answer", engines: { codex: { state: "fail" }, claude: { state: "ok" } } } } };
      case "/admin/feedback/summary":
        return { body: { open: 3, in_progress: 1, blocked: 0 } };
      case "/admin/quota-stops":
        return { body: { stops: [], open_count: 2, actionable_count: 2 } };
      case "/admin/agent-messaging/state":
        return { body: { ...(base("/admin/agent-messaging/state") as Record<string, unknown>), needs_fresh_start: 1 } };
      case "/admin/schedules":
        return search.get("limit") === "1" ? { body: { schedules: [], next_cursor: null, needs_operator: 1 } } : undefined;
      case "/admin/accounts":
        return { body: { accounts: [
          account(1, "codex", { refresh_state: "login_required" }),
          account(2, "claude", { usage: usage(92, 40, 20 * 3600) }),
          account(3, "claude", { sessions: [{ id: "s1", host_id: 2, expires_at: "2099-01-01T00:00:00Z" }], banked_resets: { checked_at: ago(0), eligible_at: null, source: "host", eligible: true, ineligible_reason: null, cooldown_until: null, available: 2, usable: 2, used: 0, next_expiry_at: banked, likely_new_grant: null, grants: [grant("a", banked, useNow), grant("b", ahead(40 * 86_400))] } }),
          account(4, "grok", { usage: { fetched_at: null, stale: false, short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, current_window: { used_percent: 95, period: "weekly", starts_at: null, resets_at: ahead(30 * 3600), shared: true } } }),
        ] } };
      default:
        return undefined;
    }
  };
}

const allClear: Respond = (path) => {
  switch (path) {
    case "/admin/agent-sessions": {
      const base = adminFixture(path, new URLSearchParams()) as { sessions: Record<string, unknown>[] };
      return { body: { ...base, sessions: base.sessions.map((s) => ({ ...s, pending_prompt: null, needs_operator: null })) } };
    }
    case "/admin/insecure-approvals/pending": return { body: { requests: [] } };
    case "/admin/hosts/insecure": return { body: { count: 0, active: 0, domains: [], domains_active: 0, fleet_window: { open: false, until: null, opened_at: null }, hosts: [] } };
    case "/admin/feedback/summary": return { body: { open: 0, in_progress: 0, blocked: 0 } };
    case "/admin/board/op/read/inbox_get": return { body: { counts: { open_for_me: 0, decisions_for_me: 0, waiting_for_you: 0, new_answers: 0 }, open_for_me: [], decisions_for_me: [], new_answers: [], asked_by_me: [] } };
    default: return undefined;
  }
};

/** Setup status for a fresh installation: infrastructure red, no owner. */
function freshSetup(failed: boolean): Respond {
  return (path) => {
    if (path === "/admin/auth/status") return unauthenticated;
    if (path !== "/admin/setup/status") return undefined;
    const status = setupStatus(false);
    if (!failed) return { body: { ...status, owner_created: false, setup_complete: false } };
    const checks = status.checks.map((c, i) => (i === 1 ? { ...c, ok: false, detail: "3 of 64 migrations are pending." } : i === 5 ? { ...c, ok: false, detail: "The verification runner did not answer." } : c));
    return { body: { ...status, checks, critical_complete: false, owner_created: false, setup_complete: false,
      next_actions: [{ id: "migrations", label: "Apply the pending migrations", href: null }] } };
  };
}

/** One access request waiting on a host (the auto-opening triage box); nothing else changes. */
const accessRequest: Respond = (path) => {
  if (path === "/admin/insecure-approvals/pending")
    return { body: { requests: [{ id: 7, host_id: 1, fqdn: "build-01.example.net", status: "pending", live: true, requested_at: ago(60), expires_at: ahead(600) }] } };
  return undefined;
};

const installer = (fqdn: string) => ({
  token: "demo-install-token-0001", mode: "install", label: "Install command", expires_at: ahead(900),
  url: `https://orchestrator.example.net/install/demo-install-token-0001`,
  command: `curl -fsSL https://orchestrator.example.net/install/demo-install-token-0001 | sh  # ${fqdn}`,
});

/** The last step of setup after its host has synced: the commands that start an agent, or the first agent that came. */
const firstHost = (agentThere: boolean): Pick<Variant, "respond" | "act" | "reached"> => ({
  respond: (path, method, _search, base) => {
    const detail = () => base("/admin/hosts/1/detail") as { host: Record<string, unknown> };
    const synced = () => ({ ...detail().host, engines: "codex,claude", engines_list: ["codex", "claude"], last_refresh: ago(20), claude_last_refresh: ago(20) });
    if (path === "/admin/setup/status") return { body: { ...setupStatus(false), hosts: { total: 1, synced: 1 }, configured_engines: ["codex", "claude"], canonical_auth: { codex: true, claude: true, grok: false, kimi: false } } };
    if (method === "POST" && path === "/admin/hosts/register") return { body: { host: synced(), installer: installer("build-01.example.net") } };
    if (path === "/admin/hosts/1/detail") return { body: { ...detail(), host: synced() } };
    if (path !== "/admin/agent-sessions") return undefined;
    const all = base() as { sessions: Record<string, unknown>[] };
    return { body: { ...all, sessions: agentThere ? all.sessions.map((row) => ({ ...row, host_id: 1 })) : [] } };
  },
  act: async (page) => {
    await page.getByLabel("Hostname (FQDN)").fill("build-01.example.net");
    await page.getByRole("button", { name: "Add host", exact: true }).click();
    await page.waitForTimeout(700);
  },
  reached: (page) => page.getByRole("button", { name: agentThere ? "Open the conversation" : "Open the console", exact: true }).isVisible(),
});

const dialogShown = (title: string | RegExp) => async (page: Page) => page.getByRole("dialog").filter({ hasText: title }).first().isVisible();

const SETUP_STEPS = ["infrastructure", "owner", "engines", "auth", "defaults", "policy", "modules", "collaboration", "host"];

export /** Two agents wait for an app key, one of them with an expiry. */
const keyRequests: Variant["respond"] = (path, method) => (method === "GET" && path === "/admin/api-key-requests" ? { body: { requests: [
  { id: "5b2f7a10-3c1d-4e8a-9a55-0c4b6f0d2a31", api: "anthropic", name: "Kitchen assistant", purpose: "Answers spoken questions in the kitchen. Runs all day on the home server.", secret_slug: "api-key.kitchen-assistant", expires_at: null, replaces: null, agent_name: "Hanna", host_id: 1, fqdn: "ws01.example.org", created_at: ago(240), answer_by: ahead(6 * 86_400) },
  { id: "6c3f8b21-4d2e-4f9b-8b66-1d5c7a1e3b42", api: "openai", name: "Release notes", purpose: "Writes a draft of the release notes from the merged changes.", secret_slug: "api-key.release-notes", expires_at: ahead(30 * 86_400), replaces: null, agent_name: "Karl", host_id: 2, fqdn: "build02.example.org", created_at: ago(7200), answer_by: ahead(6 * 86_400) },
  { id: "7d4a9c32-5e3f-4a0c-9c77-2e6d8b2f4c53", api: "openai", name: "Invoice reader", purpose: "The key stands in a commit of the public repository since yesterday.", secret_slug: "invoice-reader.key", expires_at: null, replaces: { key_prefix: "sk-cdx-4f19c02ab...", last_used_at: ago(300) }, agent_name: "Magda", host_id: 1, fqdn: "ws01.example.org", created_at: ago(120), answer_by: ahead(6 * 86_400) },
] } } : undefined);

const VARIANTS: Variant[] = [
  // Generic: any page, with every non-shell read failing or held.
  { id: "error-500", except: STATIC_ROUTES, respond: failing(500, { message: "The database did not answer in time." }) },
  { id: "denied-403", except: STATIC_ROUTES, respond: failing(403, { message: "Forbidden", required_capability: "settings.read" }) },
  { id: "loading", except: STATIC_ROUTES, respond: (path, method) => (method === "GET" && !SHELL.has(path) && !path.startsWith("/admin/manual") ? HOLD : undefined) },

  // Sign-in phases.
  { id: "password", only: ["/admin/login"], signedOut: true, respond: loginReady(["password"]), act: toPassword },
  { id: "passkey", only: ["/admin/login"], signedOut: true, respond: loginReady(["passkey", "password"]), act: async (page) => {
    await page.locator("#username").fill("ada");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("button", { name: /Sign in with passkey/ }).waitFor({ timeout: 5000 });
  } },
  { id: "wrong-password", only: ["/admin/login"], signedOut: true,
    respond: loginReady(["password"], (path, method) => (path === "/admin/auth/login" && method === "POST" ? { status: 401, body: { status: "error", message: "Invalid username or password." } } : undefined)),
    act: async (page) => {
      await toPassword(page);
      await page.locator("#password").fill("not-the-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("alert").first().waitFor({ timeout: 5000 });
    } },
  { id: "reset-request", only: ["/admin/login"], signedOut: true, respond: loginReady(["password"]), act: async (page) => {
    await toPassword(page);
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await page.getByRole("button", { name: "Send reset link" }).waitFor({ timeout: 5000 });
  } },
  { id: "reset-sent", only: ["/admin/login"], signedOut: true, respond: loginReady(["password"]), act: async (page) => {
    await toPassword(page);
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await page.getByRole("button", { name: "Send reset link" }).click();
    await page.getByText("a reset link has been sent", { exact: false }).waitFor({ timeout: 5000 });
  } },

  // Password reset by token.
  { id: "token-form", only: ["/admin/password/reset"], signedOut: true, url: "/admin/password/reset?token=demo-token-0001" },
  { id: "token-expired", only: ["/admin/password/reset"], signedOut: true, url: "/admin/password/reset?token=demo-token-0001",
    respond: (path, method) => (method === "POST" && path.includes("password/reset") ? { status: 409, body: { status: "error", code: "reset_token_invalid", message: "Reset token is invalid or expired" } } : undefined),
    act: async (page) => {
      await page.locator('input[type="password"]').first().fill("a-long-demo-passphrase");
      await page.locator('input[type="password"]').nth(1).fill("a-long-demo-passphrase");
      await page.getByRole("button", { name: /Reset password|Save|Set/i }).first().click();
      await page.getByRole("alert").first().waitFor({ timeout: 5000 });
    } },
  { id: "token-done", only: ["/admin/password/reset"], signedOut: true, url: "/admin/password/reset?token=demo-token-0001",
    act: async (page) => {
      await page.locator('input[type="password"]').first().fill("a-long-demo-passphrase");
      await page.locator('input[type="password"]').nth(1).fill("a-long-demo-passphrase");
      await page.getByRole("button", { name: /Reset password|Save|Set/i }).first().click();
      await page.getByText("Your password has been reset", { exact: false }).waitFor({ timeout: 5000 });
    } },

  // Setup wizard: one capture per step on a fresh installation, plus a red infrastructure check.
  ...SETUP_STEPS.map((step): Variant => ({
    id: `step-${step}`, only: ["/admin/setup"], url: `/admin/setup?step=${step}`,
    signedOut: step === "infrastructure" || step === "owner", respond: freshSetup(false),
  })),
  { id: "infrastructure-failing", only: ["/admin/setup"], url: "/admin/setup?step=infrastructure", signedOut: true, respond: freshSetup(true) },
  { id: "host-ready", only: ["/admin/setup"], url: "/admin/setup?step=host", ...firstHost(false) },
  { id: "host-agent", only: ["/admin/setup"], url: "/admin/setup?step=host", ...firstHost(true) },

  // App keys agents ask for: the section above the keys, and its two answers.
  { id: "key-requests", only: ["/admin/api-keys"], respond: keyRequests, reached: (page) => page.getByRole("heading", { name: "Asked for by agents" }).isVisible() },
  { id: "key-request-allow", only: ["/admin/api-keys"], respond: keyRequests, act: async (page) => {
    await page.getByRole("button", { name: "Allow…" }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Create key" }).waitFor({ timeout: 5000 });
  } },
  { id: "key-request-replace", only: ["/admin/api-keys"], respond: keyRequests, act: async (page) => {
    await page.getByRole("button", { name: "Replace…" }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Replace key" }).waitFor({ timeout: 5000 });
  } },
  { id: "key-request-decline", only: ["/admin/api-keys"], respond: keyRequests, act: async (page) => {
    await page.getByRole("button", { name: "Decline…" }).first().click();
    await page.getByRole("dialog").getByLabel("Reason (optional)").waitFor({ timeout: 5000 });
  } },

  // Project board (card #3): the card sheet with a question for you, and the list view.
  { id: "card-sheet", only: ["/admin/projects/checkout-v2/board"], url: "/admin/projects/checkout-v2/board?card=3",
    reached: (page) => page.getByRole("dialog").getByText("Waiting for you").isVisible() },
  { id: "list", only: ["/admin/projects/checkout-v2/board"], url: "/admin/projects/checkout-v2/board?view=list",
    reached: (page) => page.getByRole("table", { name: "Cards by lane" }).isVisible() },

  // Overview.
  { id: "all-clear", only: ["/admin/dashboard"], respond: allClear,
    reached: (page) => page.getByText("Nothing needs you right now.", { exact: true }).isVisible() },
  // On the Overview a waiting access request opens no triage box: Needs you answers it in place.
  { id: "many-signals", only: ["/admin/dashboard"], respond: manySignals(),
    reached: async (page) => (await page.getByRole("list", { name: "Needs you" }).getByRole("listitem").count()) === 9 },
  // One engine failed, three never checked. The Overview's Fleet strip says only whether the check
  // service runs (D-9), so the engine verdict is captured where it is shown: on Accounts, whose
  // first tab is Claude.
  { id: "credential-partial", only: ["/admin/accounts"],
    respond: (path) => (path === "/admin/runner"
      ? { body: { runner: { configured: true, ready: true, url: "http://runner.example.net", detail: "", engines: { claude: { state: "fail", last_check: ago(600), last_fail: ago(600), last_error: "Claude 1 failed its check: invalid_grant" } } } } }
      : undefined),
    reached: async (page) => (await page.locator('[data-testid="summary-credential-check"][data-state="Failed"]').count()) > 0 },

  // Open access for all hosts: one quiet line for the whole console, at the foot of the sidebar or above
  // the phone's tabs, with the contract's sentence as its title (C-12), and the hosts that inherit it.
  { id: "fleet-open", only: ["/admin/hosts", "/admin/activity"],
    respond: (path, _method, _search, base) => (path === "/admin/hosts/insecure"
      ? { body: { ...(base() as Record<string, unknown>), fleet_window: { open: true, until: ahead(3 * 3600), opened_at: ago(600) } } }
      : undefined),
    reached: (page) => page.getByTestId("shell-fleet-access").filter({ visible: true }).first().isVisible() },

  // Overlays that have no route of their own, in their main states.
  { id: "add-host-sheet", only: ["/admin/hosts"], url: "/admin/hosts?add=1", reached: dialogShown("Add host") },
  { id: "add-host-registered", only: ["/admin/hosts"], url: "/admin/hosts?add=1",
    respond: (path, method) => (method === "POST" && path === "/admin/hosts/register"
      ? { body: { host: { id: 9, fqdn: "demo-01.example.net" }, installer: installer("demo-01.example.net") } } : undefined),
    act: async (page) => {
      await page.locator("#new-fqdn").fill("demo-01.example.net");
      await page.getByRole("dialog").getByRole("button", { name: "Add host", exact: true }).click();
      await page.getByRole("dialog").filter({ hasText: "Host added" }).first().waitFor({ timeout: 5000 });
    },
    reached: dialogShown("Host added") },
  { id: "install-dialog", only: ["/admin/hosts/1"],
    respond: (path, method, _search, base) => {
      if (method !== "POST" || path !== "/admin/hosts/1/installer") return undefined;
      const detail = base("/admin/hosts/1/detail") as { host: unknown };
      return { body: { host: detail.host, installer: installer("build-01.example.net") } };
    },
    act: async (page) => {
      // Not installed yet: the line at the top holds the one install action; a host seen before has it in the More menu.
      const direct = page.getByRole("button", { name: /^Show install command/ }).filter({ visible: true }).first();
      if (await direct.count()) await direct.click();
      else {
        await page.getByRole("button", { name: /^More/ }).filter({ visible: true }).first().click();
        await page.getByRole("menuitem", { name: /install/i }).first().click();
      }
      await page.getByRole("dialog").waitFor({ timeout: 5000 });
      await page.waitForTimeout(400);
    },
    reached: dialogShown("Install command") },
  { id: "start-agent-sheet", only: ["/admin/agents"],
    act: async (page) => {
      // On a phone the list's one "+" menu starts agents (P2-16); wider, the page button does.
      const direct = page.getByRole("button", { name: "Start agent", exact: true }).filter({ visible: true }).first();
      if (await direct.count()) await direct.click();
      else {
        await page.getByRole("button", { name: "Start an agent or a conversation" }).click();
        await page.getByRole("menuitem", { name: "Start agent" }).click();
      }
      await page.getByRole("dialog").waitFor({ timeout: 5000 });
      await page.waitForTimeout(400);
    },
    reached: dialogShown("Start agent") },
  // The triage box opens by itself on every page but the Overview, where Needs you answers in place.
  { id: "access-request", only: ["/admin/hosts"], respond: accessRequest,
    act: async (page) => { await page.getByRole("dialog").first().waitFor({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(300); },
    reached: async (page) => (await page.getByRole("dialog").count()) > 0 },
  { id: "command-palette", only: ["/admin/dashboard"],
    act: async (page) => { await page.keyboard.press("Control+k"); await page.getByRole("dialog").first().waitFor({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(300); },
    reached: async (page) => (await page.getByRole("dialog").count()) > 0 },
  { id: "search-modal", only: ["/admin/dashboard"],
    act: async (page) => { await page.keyboard.press("/"); await page.getByRole("dialog").first().waitFor({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(300); },
    reached: async (page) => (await page.getByRole("dialog").count()) > 0 },
  { id: "shortcuts-modal", only: ["/admin/dashboard"],
    act: async (page) => {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("codex:open-shortcuts")));
      await page.getByRole("dialog").first().waitFor({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
    },
    reached: async (page) => (await page.getByRole("dialog").count()) > 0 },
  { id: "mobile-menu", only: ["/admin/dashboard"], maxWidth: 767,
    act: async (page) => { await page.getByRole("button", { name: /^More: open navigation menu/ }).click(); await page.getByRole("dialog").first().waitFor({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(300); },
    reached: async (page) => (await page.getByRole("dialog").count()) > 0 },

  // Host detail with the host gone quiet. The console reads contact from `last_contact_at` and
  // `presence` (hostStatusKind), not from `last_refresh`, so both must say quiet.
  { id: "offline", only: ["/admin/hosts/1"], respond: (path, _method, _search, base) => {
    if (path !== "/admin/hosts/1/detail") return undefined;
    const detail = base() as { host: Record<string, unknown> };
    const quiet = ago(3 * 86_400);
    return { body: { ...detail, host: { ...detail.host, status: "offline", presence: "offline", presence_source: null, presence_heartbeat_at: null, last_contact_at: quiet, last_refresh: quiet, claude_last_refresh: quiet } } };
  },
  reached: (page) => page.getByText("Offline", { exact: true }).first().isVisible() },
  // Host detail for a host that never made contact: one install sentence and one button, the warning pill (C-7).
  { id: "not-installed", only: ["/admin/hosts/1"], respond: (path, _method, _search, base) => {
    if (path !== "/admin/hosts/1/detail") return undefined;
    const detail = base() as { host: Record<string, unknown> };
    return { body: { ...detail, host: { ...detail.host, status: "active", presence: "offline", presence_source: null, presence_heartbeat_at: null, presence_observed_at: null, last_contact_at: null, last_refresh: null, claude_last_refresh: null, grok_last_refresh: null, kimi_last_refresh: null } } };
  },
  reached: (page) => page.getByText("Not installed yet", { exact: true }).first().isVisible() },
];

/** Known holes: states this first pass did not build. Listed in the report verbatim. */
export const NOT_REACHED = [
  "Login: a refused address (429), the locked-out account, the autofocus passkey wait.",
  "Setup: per-step failure variants beyond infrastructure; engines/auth steps with a partly authenticated engine.",
  "Host detail: IP mismatch, install pending, daemon error and communicator panel variants (only the offline status and the install-command dialog are built).",
  "Hosts list: attention variants side by side (offline, IP mismatch, daemon error).",
  "Agents list with every state word at once (Busy, Paused, Sleeping, Offline, Ended); StopAgentDialog phases; the start-agent sheet's failure and no-host states.",
  "Project documents, reports, changelog, slop and activity: no rich demo data, they render the e2e fleet-console fixtures.",
  "Dashboard onboarding notice and capacity notice.",
  "Per-tab error/denied states on tab-backed pages (accounts, settings, people, api-keys): the generic variants fail every read of the page together.",
  "Overlays without a route that are still missing: Chatty dock modes, confirm dialogs, toasts (the add-host sheet, install dialog, start-agent sheet, access-request box, command palette, search, shortcuts and mobile Menu are built).",
  "Transfers, accounts with drain/pay-as-you-go/login-attention rows: thin or e2e-only data.",
];

export function variantsFor(route: string): Variant[] {
  return VARIANTS.filter((v) => (v.only ? v.only.includes(route) : !v.except?.includes(route)));
}
