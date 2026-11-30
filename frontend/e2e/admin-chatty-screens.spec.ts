import { test, expect, type Page } from "@playwright/test";
import { ANSWER, BUSY_STARTERS, HOST, PREVIEWS, READY_STATUS, SWITCH_REQUEST, chattyFixtures, engineChange, type ChattyScenario } from "./chatty-fixtures";

/**
 * Design-review captures of the Chatty panel (PLAN §6). Not part of the gate:
 * it runs only with CHATTY_SCREENS_DIR set, e.g.
 *   CHATTY_SCREENS_DIR=../../wt/chatty-analysis/design-rounds/round-a npx playwright test e2e/admin-chatty-screens.spec.ts
 */
const dir = process.env.CHATTY_SCREENS_DIR;
test.skip(!dir, "set CHATTY_SCREENS_DIR to capture the Chatty design-review screenshots");

const at = (minute: number) => `2026-11-29T14:${String(minute).padStart(2, "0")}:10Z`;
const MENTION_HOSTS = { hosts: [{ id: 8, fqdn: HOST, status: "offline" }, { id: 9, fqdn: "web012.example.org", status: "online" }, { id: 3, fqdn: "build-web01", status: "offline" }] };
const accountCard = { type: "card", kind: "account", kicker: "Account · Claude", title: "Claude Max (ops)", status: { label: "Signed in", tone: "success" },
  updated: { label: "Usage read", at: at(1) }, fields: [{ label: "Login", value: "Signed in" }, { label: "Leases", value: "3 hosts" }],
  meters: [{ label: "5-hour", percent: 62, resets_at: "2026-11-29T16:00:00Z" }, { label: "Weekly", percent: 91, resets_at: "2026-12-02T08:00:00Z" }], path: "/accounts", link_label: "Open accounts" };
const hostCard = { type: "card", kind: "host", kicker: "Host", title: HOST, status: { label: "Offline", tone: "danger" }, updated: { label: "Last contact", at: "2026-11-29T12:01:00Z" },
  fields: [{ label: "Engines", value: "Codex, Claude" }, { label: "Version", value: "cxx 0.9.231" }, { label: "Access", value: "Needs temporary access", tone: "warning" }, { label: "VIP", value: "No" }],
  meters: [], path: "/hosts/8", link_label: "Open host" };
const runCard = { type: "card", kind: "workflow_run", kicker: "Workflow run", title: "Nightly release check", status: { label: "Running", tone: "neutral" }, updated: { label: "Last update", at: at(1) },
  fields: [{ label: "Started", value: "2026-11-29T13:01:00Z", at: "2026-11-29T13:01:00Z" }, { label: "Tasks", value: "3 of 5 done" }], meters: [], path: "/workflows/runs/7c1d", link_label: "Open run" };
const PROPOSAL = "v1.bGVnYWN5.enable.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ACTION_ANSWER = [
  { id: 1, kind: "user", runId: "run", createdAt: at(2), body: { text: `Can ${HOST} also run Claude?` } },
  { id: 2, kind: "answer", runId: "run", createdAt: at(2), body: { text: `Yes. ${HOST} runs Codex only; Claude has a free account. I can enable it for you.`, engine: "claude", model: "claude-test", sources: [],
    elements: [{ type: "action", action: "host.engine.enable", risk: "confirm", label: `Enable Claude on ${HOST}`, params: { host: 8, engine: "claude" }, proposal: PROPOSAL, expires_at: at(17) }] } },
];
const VERIFIED = { available: true, action: "host.engine.enable", risk: "confirm", label: `Enable Claude on ${HOST}`, title: `Enable Claude on ${HOST}?`, summary: [`${HOST} gets Claude at its next sync.`, "Running Codex sessions keep going."],
  confirm_label: "Enable Claude", confirm_text: null, target: { kind: "host", id: 8, name: HOST }, plan: { host_id: 8, engine: "claude", engines_before: ["codex"], engines_after: ["codex", "claude"] }, params: {}, expires_at: at(17) };
type Verify = "hold" | "ok" | "fail";
async function verifyAs(page: Page, mode: Verify) {
  await page.route("**/admin/chatty/proposals/verify", (route) => mode === "hold" ? new Promise(() => {})
    : mode === "fail" ? route.fulfill({ status: 503, json: { status: "error", error: { message: "Service unavailable", code: "unavailable" } } })
    : route.fulfill({ json: { status: "ok", data: VERIFIED } }));
}
const openAction = async (p: Page) => { await p.getByRole("button", { name: new RegExp(`Enable Claude on ${HOST.replace(/\./g, "\\.")}`) }).click(); };
const scenarios: Record<string, () => ChattyScenario> = {
  empty: () => ({ events: [] }),
  answer: () => ({ events: ANSWER }),
  running: () => ({ events: [...ANSWER, ...SWITCH_REQUEST], active: { id: "run", status: "running", generation: 1, steps: 2, phase: "tool", started_at: at(2), pending_action_id: null } }),
  confirm: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(32))], active: { id: "run", status: "waiting_confirmation", generation: 1, steps: 3, phase: "waiting_confirmation", started_at: at(2), pending_action_id: "act-engines" } }),
  applied: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(32)),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "approved", outcome: "approved", summary: [] } },
    { id: 6, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "succeeded", outcome: "applied", summary: PREVIEWS.host_engines_remove!.done, href: "/admin/hosts/8" } },
    { id: 7, kind: "answer", runId: "run", createdAt: at(3), body: { text: `Done. ${HOST} picks this up at its next sync.`, engine: "claude", model: "claude-test", elements: [{ type: "suggestion", text: `Show ${HOST}'s sessions` }] } }] }),
  rejected: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(32)),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "rejected", outcome: "rejected", summary: [`Not carried out: Remove Codex from ${HOST} — you declined it.`], note: "Only after the nightly build" } },
    { id: 7, kind: "answer", runId: "run", createdAt: at(3), body: { text: "Okay, I left it unchanged. Ask me again after the nightly build and I'll prepare it fresh.", engine: "claude", model: "claude-test" } }] }),
  error: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(32)),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "approved", outcome: "approved" } },
    { id: 6, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "failed", outcome: "refused", summary: [`Not carried out: Remove Codex from ${HOST}`, "The host changed since the proposal. Ask again to prepare a fresh change."] } },
    { id: 8, kind: "status", runId: "run", createdAt: at(3), body: { status: "failed", text: "Chatty request failed. Check availability and retry after inspecting completed receipts." } }],
    status: { ...READY_STATUS, ready: false, engines: READY_STATUS.engines.map((e) => ({ ...e, ready: false, reason: "runner_unavailable" })) } }),
  approved: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(32)),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "approved", outcome: "approved", summary: [] } }],
    active: { id: "run", status: "running", generation: 1, steps: 4, phase: "tool", started_at: at(2), pending_action_id: null } }),
  starters: () => ({ events: [], starters: BUSY_STARTERS }),
  quiet: () => ({ events: [] }),
  offline: () => ({ events: [], status: { ...READY_STATUS, ready: false, engines: READY_STATUS.engines.map((e) => ({ ...e, ready: false, reason: "runner_unavailable" })) } }),
  mention: () => ({ events: ANSWER, handle: (path) => (path === "/admin/hosts" ? MENTION_HOSTS : undefined) }),
  cards: () => ({ events: [{ id: 1, kind: "user", runId: "r", createdAt: at(1), body: { text: "How are web01, the Claude account and the nightly run doing?" } },
    { id: 2, kind: "status", runId: "r", createdAt: at(1), body: { activity: { kind: "read", label: `Read host ${HOST}` } } },
    { id: 3, kind: "answer", runId: "r", createdAt: at(2), body: { text: `**${HOST}** has been offline for two hours. The Claude account is fine for now but close to its weekly limit, and the nightly run is past halfway.`,
      engine: "claude", model: "claude-test", sources: [], elements: [hostCard, accountCard, runCard] } }] }),
  action: () => ({ events: ACTION_ANSWER, handle: (path) => (path === "/admin/hosts/8/engines" ? { host: { id: 8, fqdn: HOST } } : undefined) }),
  expired: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(3))] }),
  nondanger: () => ({ events: [{ id: 1, kind: "user", runId: "run", createdAt: at(2), body: { text: `Make ${HOST} a VIP host` } },
    { id: 3, kind: "action", runId: "run", createdAt: at(2), body: { id: "act-vip", tool: "host_vip", description: "Turn VIP on or off.", arguments: PREVIEWS.host_vip_on!.arguments, before: PREVIEWS.host_vip_on!.before, status: "pending", expires_at: at(32), href: "/admin/hosts/8", preview: PREVIEWS.host_vip_on!.preview } }],
    active: { id: "run", status: "waiting_confirmation", generation: 1, steps: 2, phase: "waiting_confirmation", started_at: at(2), pending_action_id: "act-vip" } }),
  clientexpired: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(3))],
    active: { id: "run", status: "waiting_confirmation", generation: 1, steps: 3, phase: "waiting_confirmation", started_at: at(2), pending_action_id: "act-engines" } }),
  unknown: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending", at(32)),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "unknown", outcome: "unknown", summary: [`Outcome unknown: Remove Codex from ${HOST}`, "The connection dropped while the change was applied. Check the host before you try again."] } },
    { id: 8, kind: "status", runId: "run", createdAt: at(3), body: { status: "unknown", text: "Execution was interrupted. Completed receipts remain valid; inspect the target before retrying." } }] }),
  question: () => ({ events: [{ id: 1, kind: "user", runId: "run", createdAt: at(2), body: { text: "Turn on VIP for the build hosts" } },
    { id: 2, kind: "status", runId: "run", createdAt: at(2), body: { text: "Searched hosts", activity: { kind: "read", label: "Searched hosts: build" } } },
    { id: 3, kind: "question", runId: "run", createdAt: at(3), body: { text: "I found two build hosts: **build01** and **build02**. Should I turn VIP on for both?", engine: "claude", model: "claude-test" } }],
    active: { id: "run", status: "waiting_input", generation: 1, steps: 2, phase: "waiting_input", started_at: at(2), pending_action_id: null } }),
  longname: () => ({ events: [{ id: 1, kind: "user", runId: "run", createdAt: at(2), body: { text: "Remove Codex from build-runner-07.eu-central-1.ci.internal.example.org" } },
    { id: 3, kind: "action", runId: "run", createdAt: at(2), body: { ...engineChange("act-engines", "pending", at(32)).body,
      preview: { ...PREVIEWS.host_engines_remove!.preview, title: "Remove Codex from build-runner-07.eu-central-1.ci.internal.example.org", confirm_label: "Remove Codex from build-runner-07.eu-central-1.ci.internal.example.org", confirm_text: "build-runner-07.eu-central-1.ci.internal.example.org",
        target: { kind: "host", id: 8, name: "build-runner-07.eu-central-1.ci.internal.example.org", label: "Host", href: "/hosts/8" } } } }],
    active: { id: "run", status: "waiting_confirmation", generation: 1, steps: 2, phase: "waiting_confirmation", started_at: at(2), pending_action_id: "act-engines" } }),
};

async function capture(page: Page, name: string, width: number, height: number, scheme: "light" | "dark", scenario: keyof typeof scenarios, path = "/admin/hosts", wide = false,
  prepare?: (page: Page) => Promise<void>, options: { loading?: boolean; loadFailure?: boolean; verify?: Verify; startersFail?: boolean } = {}) {
  const current = scenarios[scenario]!;
  // Each capture starts without a saved draft from the previous one.
  await page.addInitScript(() => { try { for (const k of Object.keys(localStorage)) if (k.startsWith("chatty:draft:")) localStorage.removeItem(k); } catch { /* capture only */ } });
  await page.addInitScript((on) => { try { localStorage.setItem("chatty:wide", on ? "1" : "0"); } catch { /* capture only */ } }, wide);
  await page.setViewportSize({ width, height });
  // Pin the clock to just after the fixture conversation, so times and expiries agree.
  await page.clock.setFixedTime(new Date("2026-11-29T14:04:00Z"));
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await chattyFixtures(page, () => current());
  // A session request that never answers shows the loading state.
  if (options.loading) await page.route("**/admin/chatty/session", () => new Promise(() => {}));
  else if (options.loadFailure) await page.route("**/admin/chatty/session", (route) => route.fulfill({ status: 503, json: { status: "error", error: { message: "The database is not reachable", code: "db_unavailable" } } }));
  else await page.unroute("**/admin/chatty/session");
  if (options.verify) await verifyAs(page, options.verify);
  if (options.startersFail) await page.route("**/admin/chatty/starters*", (route) => route.fulfill({ status: 503, json: { status: "error", error: { message: "unavailable", code: "unavailable" } } }));
  await page.goto(path);
  await page.getByRole("button", { name: "Open Chatty" }).click();
  const panel = page.getByLabel("Chatty", { exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("log")).toBeVisible();
  await prepare?.(page);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${dir}/${name}-${width}-${scheme}.png` });
}

for (const scheme of ["light", "dark"] as const) {
  test(`Chatty screens (${scheme})`, async ({ page }) => {
    await capture(page, "01-empty-docked", 1440, 900, scheme, "empty", "/admin/hosts/1");
    await capture(page, "02-answer-docked", 1440, 900, scheme, "answer", "/admin/dashboard");
    await capture(page, "03-running-docked", 1920, 1080, scheme, "running");
    await capture(page, "04-confirm-danger-overlay", 1024, 768, scheme, "confirm");
    await capture(page, "05-applied-docked", 1440, 900, scheme, "applied");
    await capture(page, "06-rejected-overlay", 1024, 768, scheme, "rejected");
    await capture(page, "07-error-unavailable-docked", 1440, 900, scheme, "error");
    await capture(page, "08-confirm-phone", 390, 844, scheme, "confirm");
    await capture(page, "09-empty-phone", 390, 844, scheme, "empty");
    await capture(page, "10-answer-phone", 320, 640, scheme, "answer");
    await capture(page, "11-applied-wide", 1920, 1080, scheme, "applied", "/admin/hosts", true);
    await capture(page, "12-confirm-wide-overlay", 1440, 900, scheme, "confirm", "/admin/hosts", true);
    await capture(page, "13-slash-menu", 1440, 900, scheme, "answer", "/admin/hosts", false, async (p) => { await p.getByRole("textbox", { name: "Message to Chatty" }).fill("/"); });
    await capture(page, "14-model-picker", 1440, 900, scheme, "answer", "/admin/hosts", false, async (p) => { await p.getByRole("button", { name: /Who answers/ }).click(); });
    await capture(page, "15-note-form-overlay", 768, 1024, scheme, "confirm", "/admin/hosts", false, async (p) => {
      await p.getByRole("button", { name: "Not now" }).click();
      await p.getByRole("textbox", { name: /Anything Chatty should do instead/ }).fill("Only after the nightly build");
    });
    await capture(page, "16-approved-applying", 1440, 900, scheme, "approved");
    await capture(page, "17-expired", 1440, 900, scheme, "expired");
    await capture(page, "18-loading", 1440, 900, scheme, "answer", "/admin/hosts", false, undefined, { loading: true });
    await capture(page, "19-long-name-phone", 320, 640, scheme, "longname");
    await capture(page, "22-non-danger-docked", 1440, 900, scheme, "nondanger");
    await capture(page, "23-client-expired", 1440, 900, scheme, "clientexpired");
    await capture(page, "24-outcome-unknown", 1440, 900, scheme, "unknown");
    await capture(page, "25-question-waiting-input", 1440, 900, scheme, "question");
    await capture(page, "26-load-failure", 1440, 900, scheme, "answer", "/admin/hosts", false, undefined, { loadFailure: true });
    await capture(page, "27-help", 1440, 900, scheme, "answer", "/admin/hosts", false, async (p) => {
      const field = p.getByRole("textbox", { name: "Message to Chatty" });
      await field.fill("/help"); await field.press("Enter");
    });
    await capture(page, "28-needs-ok-strip", 1440, 480, scheme, "confirm", "/admin/hosts", false, async (p) => {
      await p.getByRole("log", { name: "Chatty conversation" }).evaluate((el) => { el.scrollTop = 0; });
    });
    await capture(page, "29-launcher-working", 1440, 900, scheme, "running", "/admin/hosts", false, async (p) => { await p.getByRole("button", { name: "Minimize Chatty" }).click(); });
    await capture(page, "30-launcher-needs-you", 1440, 900, scheme, "confirm", "/admin/hosts", false, async (p) => { await p.getByRole("button", { name: "Minimize Chatty" }).click(); });
    await capture(page, "31-launcher-offline", 1440, 900, scheme, "error", "/admin/hosts", false, async (p) => { await p.getByRole("button", { name: "Minimize Chatty" }).click(); });
  });
}

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("Chatty screens on a touch phone (light)", async ({ page }) => {
    await capture(page, "20-confirm-touch-phone", 390, 844, "light", "confirm");
    await capture(page, "21-answer-touch-phone", 390, 844, "light", "answer");
  });
});

/** Phase B states (starters, poses, mentions, entity cards, action-button cards, launcher), across the viewport matrix. */
const typeMention = async (p: Page) => { await p.getByRole("textbox", { name: "Message to Chatty" }).pressSequentially("Is @web0"); await expect(p.getByRole("option").first()).toBeVisible(); };
const withChip = async (p: Page) => { await typeMention(p); await p.keyboard.press("Enter"); await p.keyboard.type("still offline?"); };
const minimize = async (p: Page) => { await p.getByRole("button", { name: "Minimize Chatty" }).click(); };
for (const scheme of ["light", "dark"] as const) {
  test(`Chatty phase B screens (${scheme})`, async ({ page }) => {
    test.setTimeout(240_000);
    await capture(page, "b01-starters-docked", 1440, 900, scheme, "starters");
    await capture(page, "b02-quiet-docked", 1440, 900, scheme, "quiet");
    await capture(page, "b03-offline-trouble-docked", 1440, 900, scheme, "offline");
    await capture(page, "b04-mention-picker-docked", 1440, 900, scheme, "mention", "/admin/hosts", false, typeMention);
    await capture(page, "b05-mention-chip-docked", 1440, 900, scheme, "mention", "/admin/hosts", false, withChip);
    await capture(page, "b06-cards-docked", 1440, 900, scheme, "cards");
    await capture(page, "b07-action-checking", 1440, 900, scheme, "action", "/admin/hosts", false, openAction, { verify: "hold" });
    await capture(page, "b08-action-pending", 1440, 900, scheme, "action", "/admin/hosts", false, openAction, { verify: "ok" });
    await capture(page, "b09-action-applied", 1440, 900, scheme, "action", "/admin/hosts", false, async (p) => { await openAction(p); await p.getByRole("button", { name: "Enable Claude", exact: true }).click(); await expect(p.getByText("Done.", { exact: true })).toBeVisible(); }, { verify: "ok" });
    await capture(page, "b10-action-check-failed", 1440, 900, scheme, "action", "/admin/hosts", false, openAction, { verify: "fail" });
    await capture(page, "b11-launcher-working", 1440, 900, scheme, "running", "/admin/hosts", false, minimize);
    await capture(page, "b12-launcher-needs-you", 1440, 900, scheme, "confirm", "/admin/hosts", false, minimize);
    await capture(page, "b13-launcher-offline", 1440, 900, scheme, "offline", "/admin/hosts", false, minimize);
    await capture(page, "b14-thinking-docked", 1440, 900, scheme, "running");
    await capture(page, "b15-starters-wide", 1920, 1080, scheme, "starters", "/admin/hosts", true);
    await capture(page, "b16-cards-wide", 1920, 1080, scheme, "cards", "/admin/hosts", true);
    await capture(page, "b17-starters-overlay", 1024, 768, scheme, "starters");
    await capture(page, "b18-cards-overlay", 1024, 768, scheme, "cards");
    await capture(page, "b19-mention-overlay", 1024, 768, scheme, "mention", "/admin/hosts", false, typeMention);
    await capture(page, "b20-starters-tablet", 768, 1024, scheme, "starters");
    await capture(page, "b21-cards-tablet", 768, 1024, scheme, "cards");
    await capture(page, "b22-starters-phone", 390, 844, scheme, "starters");
    await capture(page, "b23-cards-phone", 390, 844, scheme, "cards");
    await capture(page, "b24-mention-phone", 390, 844, scheme, "mention", "/admin/hosts", false, typeMention);
    await capture(page, "b25-action-pending-phone", 390, 844, scheme, "action", "/admin/hosts", false, openAction, { verify: "ok" });
    await capture(page, "b26-starters-320", 320, 640, scheme, "starters");
    await capture(page, "b27-cards-320", 320, 640, scheme, "cards");
    await capture(page, "b31-danger-card-docked", 1440, 900, scheme, "confirm");
    await capture(page, "b32-slash-list", 1440, 900, scheme, "quiet", "/admin/hosts", false, async (p) => { await p.getByRole("textbox", { name: "Message to Chatty" }).fill("/"); });
    await capture(page, "b33-starters-failed", 1440, 900, scheme, "quiet", "/admin/hosts", false, undefined, { startersFail: true });
    await capture(page, "b34-done-pose", 1440, 900, scheme, "applied");
  });
}

test.describe("phase B touch", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("Chatty phase B screens on a touch phone (light)", async ({ page }) => {
    await capture(page, "b28-starters-touch", 390, 844, "light", "starters");
    await capture(page, "b29-mention-chip-touch", 390, 844, "light", "mention", "/admin/hosts", false, withChip);
    await capture(page, "b30-cards-touch", 390, 844, "light", "cards");
    await capture(page, "b35-starters-failed-touch", 390, 844, "light", "quiet", "/admin/hosts", false, undefined, { startersFail: true });
  });
});
