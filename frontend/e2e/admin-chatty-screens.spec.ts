import { test, expect, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { CAPABILITIES } from "../src/lib/auth/capabilities";
import { user } from "./admin-fixtures";
import { AGENT_ANSWER, ANSWER, BUSY_STARTERS, HOST, PREVIEWS, READY_STATUS, STOP_ACTIVE, STOP_REQUEST, SWITCH_REQUEST, archivedConversation, chattyFixtures, engineChange, historyList, stopChange, type ChattyScenario } from "./chatty-fixtures";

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
/** Phase C: a request that finishes (or is stopped) while the panel watches, for the done pose and header captures. */
const lifecycle = { ended: false };
const history = (path: string) => path === "/admin/chatty/conversations" ? historyList(true) : path === "/admin/chatty/conversations/6" ? archivedConversation(true) : undefined;
const NEAR_CARD = { ...accountCard, meters: [{ label: "5-hour", percent: 85, resets_at: "2026-11-29T16:00:00Z" }, { label: "Weekly", percent: 93, resets_at: "2026-12-02T08:00:00Z" }] };
const scenarios: Record<string, () => ChattyScenario> = {
  agent: () => ({ events: AGENT_ANSWER, generation: 7, handle: history }),
  stop: () => ({ events: [...STOP_REQUEST, stopChange("act-stop", "pending", at(32))], active: { ...STOP_ACTIVE, started_at: at(2) }, generation: 7, handle: history }),
  history: () => ({ events: AGENT_ANSWER, generation: 7, handle: history }),
  finishing: () => lifecycle.ended
    ? { events: [...SWITCH_REQUEST.slice(0, 1), { id: 9, kind: "answer", runId: "run", createdAt: at(3), body: { text: `${HOST} runs Codex and Claude. Nothing needs changing.`, engine: "claude", model: "claude-test" } }] }
    : { events: SWITCH_REQUEST.slice(0, 2), active: { id: "run", status: "running", generation: 1, steps: 1, phase: "thinking", started_at: at(2), pending_action_id: null } },
  stopping: () => lifecycle.ended
    ? { events: [...SWITCH_REQUEST.slice(0, 2), { id: 9, kind: "status", runId: "run", createdAt: at(3), body: { status: "cancelled", text: "Stopped." } }] }
    : { events: SWITCH_REQUEST.slice(0, 2), active: { id: "run", status: "running", generation: 1, steps: 1, phase: "thinking", started_at: at(2), pending_action_id: null } },
  nearcard: () => ({ events: [{ id: 1, kind: "user", runId: "r", createdAt: at(1), body: { text: "How is the Claude account doing?" } },
    { id: 3, kind: "answer", runId: "r", createdAt: at(2), body: { text: "Close to its limits on both windows.", engine: "claude", model: "claude-test", sources: [], elements: [NEAR_CARD, runCard] } }] }),
  failedonly: () => ({ events: [], starters: { needs_you: [], failed: ["stopped sessions", "access requests"], calm: false, page: [] } }),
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
  prepare?: (page: Page) => Promise<void>, options: { loading?: boolean; loadFailure?: boolean; verify?: Verify; startersFail?: boolean; clock?: string } = {}) {
  const current = scenarios[scenario]!;
  // Each capture starts without a saved draft from the previous one.
  await page.addInitScript(() => { try { for (const k of Object.keys(localStorage)) if (k.startsWith("chatty:draft:")) localStorage.removeItem(k); } catch { /* capture only */ } });
  await page.addInitScript((on) => { try { localStorage.setItem("chatty:wide", on ? "1" : "0"); } catch { /* capture only */ } }, wide);
  await page.setViewportSize({ width, height });
  // Pin the clock to just after the fixture conversation, so times and expiries agree.
  await page.clock.setFixedTime(new Date(options.clock ?? "2026-11-29T14:04:00Z"));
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

/** Phase C: the Chatty page, history, agent sessions, the stop card, poses and the phase B leftovers. */
/** Another tab saying "changed" makes the panel re-read the conversation, as the SSE event would. */
const changed = async (p: Page) => { await p.evaluate(() => { const c = new BroadcastChannel("codex-chatty"); c.postMessage({ user: 1 }); c.close(); }); };
async function capturePage(page: Page, name: string, width: number, height: number, scheme: "light" | "dark", path: string, prepare?: (page: Page) => Promise<void>, scenario: () => ChattyScenario = scenarios.history!, before?: (page: Page) => Promise<unknown>) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(PHASE_C_CLOCK));
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await chattyFixtures(page, scenario);
  await before?.(page);
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "Chatty" })).toBeVisible();
  await prepare?.(page);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${dir}/${name}-${width}-${scheme}.png` });
}
/** Phase C pins the clock after the agent-session turns (14:05), still before the stop card expires (14:32). */
const PHASE_C_CLOCK = "2026-11-29T14:20:00Z";
const captureC = (page: Page, name: string, width: number, height: number, scheme: "light" | "dark", scenario: keyof typeof scenarios, path = "/admin/hosts", wide = false, prepare?: (page: Page) => Promise<void>) =>
  capture(page, name, width, height, scheme, scenario, path, wide, prepare, { clock: PHASE_C_CLOCK });
const more = async (p: Page) => { await p.getByRole("button", { name: "More Chatty actions" }).click(); };
for (const scheme of ["light", "dark"] as const) {
  test(`Chatty phase C screens (${scheme})`, async ({ page }) => {
    test.setTimeout(900_000);
    await capturePage(page, "c01-page-current", 1440, 900, scheme, "/admin/assistant", async (p) => { await expect(p.locator("main").getByText("waiting for your answer", { exact: false })).toBeVisible(); });
    await capturePage(page, "c02-page-archived", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => { await expect(p.getByRole("note")).toBeVisible(); });
    await capturePage(page, "c03-page-wide", 1920, 1080, scheme, "/admin/assistant?c=6");
    await capturePage(page, "c04-page-directory-phone", 390, 844, scheme, "/admin/assistant");
    await capturePage(page, "c05-page-archived-phone", 390, 844, scheme, "/admin/assistant?c=6", async (p) => { await expect(p.getByRole("note")).toBeVisible(); });
    await capturePage(page, "c06-page-current-320", 320, 640, scheme, "/admin/assistant?c=current");
    await capturePage(page, "c07-page-archived-320", 320, 640, scheme, "/admin/assistant?c=6");
    await capturePage(page, "c08-page-delete-dialog", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => { await p.getByRole("button", { name: "Delete conversation…", exact: true }).click(); });
    await capturePage(page, "c09-page-tablet", 768, 1024, scheme, "/admin/assistant");
    await captureC(page, "c10-agent-answer-docked", 1440, 900, scheme, "agent", "/admin/agents");
    await captureC(page, "c11-stop-danger-docked", 1440, 900, scheme, "stop", "/admin/agents");
    await captureC(page, "c12-stop-danger-phone", 390, 844, scheme, "stop", "/admin/agents");
    await captureC(page, "c13-stop-danger-320", 320, 640, scheme, "stop", "/admin/agents");
    await captureC(page, "c14-more-menu", 1440, 900, scheme, "agent", "/admin/hosts", false, more);
    await captureC(page, "c15-delete-confirm-inline", 1440, 900, scheme, "agent", "/admin/hosts", false, async (p) => { await more(p); await p.getByRole("menuitem", { name: "Delete conversation…" }).click(); });
    lifecycle.ended = false;
    await captureC(page, "c16-header-thinking", 1440, 900, scheme, "finishing", "/admin/hosts", false, async (p) => { await expect(p.getByText("Thinking…").first()).toBeVisible(); });
    lifecycle.ended = false;
    await captureC(page, "c17-done-pose", 1440, 900, scheme, "finishing", "/admin/hosts", false, async (p) => {
      await expect(p.getByText("Thinking…").first()).toBeVisible();
      lifecycle.ended = true; await changed(p); await expect(p.getByText("Nothing needs changing", { exact: false })).toBeVisible();
    });
    lifecycle.ended = false;
    await captureC(page, "c18-after-stop-pose", 1440, 900, scheme, "stopping", "/admin/hosts", false, async (p) => {
      await expect(p.getByText("Thinking…").first()).toBeVisible();
      lifecycle.ended = true; await changed(p); await expect(p.getByText("Thinking…")).toHaveCount(0);
    });
    lifecycle.ended = false;
    await captureC(page, "c19-near-quota-card", 1440, 900, scheme, "nearcard");
    await captureC(page, "c20-near-quota-card-320", 320, 640, scheme, "nearcard", "/admin/hosts", false, async (p) => { await p.getByText("Near quota").first().scrollIntoViewIfNeeded(); });
    await captureC(page, "c21-failed-only-320", 320, 640, scheme, "failedonly");
    await captureC(page, "c26-stop-danger-unlocked", 1440, 900, scheme, "stop", "/admin/agents", false, async (p) => { await p.getByRole("textbox", { name: /Type Carolina/ }).fill("Carolina"); });
    await capturePage(page, "c27-page-delete-all-dialog", 1440, 900, scheme, "/admin/assistant", async (p) => { await p.getByRole("button", { name: "Delete all conversations…" }).click(); });
    await captureC(page, "c28-new-chat-while-running", 1440, 900, scheme, "stop", "/admin/hosts", false, async (p) => { await more(p); await p.getByRole("menuitem", { name: "New chat" }).click(); });
    await capturePage(page, "c29-page-empty", 1440, 900, scheme, "/admin/assistant", undefined, () => ({ events: [], generation: 1, handle: (path) => path === "/admin/chatty/conversations" ? { generation: 1, limit: 50, conversations: [{ generation: 1, title: "New conversation", current: true, created_at: at(19), updated_at: at(19) }] } : undefined }));
    const failing = (pattern: string, status: number, message: string) => async (p: Page) =>
      p.route(pattern, (route) => route.fulfill({ status, json: { status: "error", error: { message, code: status === 404 ? "not_found" : "db_unavailable" } } }));
    await capturePage(page, "c30-page-list-error", 1440, 900, scheme, "/admin/assistant", undefined, scenarios.history!, failing("**/admin/chatty/conversations", 503, "The database is not reachable"));
    await page.unroute("**/admin/chatty/conversations");
    // On a phone the directory holds the error; the current conversation is one link away.
    await capturePage(page, "c41-page-list-error-tablet", 768, 1024, scheme, "/admin/assistant", async (p) => { await expect(p.getByRole("link", { name: "Open the current conversation" })).toBeVisible(); }, scenarios.history!, failing("**/admin/chatty/conversations", 503, "The database is not reachable"));
    await page.unroute("**/admin/chatty/conversations");
    await capturePage(page, "c40-page-list-error-phone", 390, 844, scheme, "/admin/assistant", async (p) => { await expect(p.getByRole("link", { name: "Open the current conversation" })).toBeVisible(); }, scenarios.history!, failing("**/admin/chatty/conversations", 503, "The database is not reachable"));
    await page.unroute("**/admin/chatty/conversations");
    let gone = false;
    const withoutSix = () => ({ ...scenarios.history!(), handle: (path: string) => path === "/admin/chatty/conversations"
      ? (gone ? { ...historyList(true), conversations: historyList(true).conversations.filter((c) => c.generation !== 6) } : historyList(true)) : history(path) });
    await capturePage(page, "c31-page-archived-missing", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => { await expect(p.getByRole("link", { name: /Switch .* to Claude only/ })).toHaveCount(0); }, withoutSix,
      (p) => p.route("**/admin/chatty/conversations/6*", (route) => { gone = true; return route.fulfill({ status: 404, json: { status: "error", error: { message: "Conversation not found", code: "not_found" } } }); }));
    await page.unroute("**/admin/chatty/conversations/6*");
    await capturePage(page, "c32-page-1024", 1024, 768, scheme, "/admin/assistant");
    // After the delete the next list response no longer has the conversation.
    let removed = false;
    const afterDelete = () => ({ ...scenarios.history!(), handle: (path: string) => path === "/admin/chatty/conversations"
      ? (removed ? { ...historyList(true), conversations: historyList(true).conversations.filter((c) => c.generation !== 6) } : historyList(true)) : history(path) });
    await capturePage(page, "c33-page-delete-done", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => {
      await p.getByRole("button", { name: "Delete conversation…", exact: true }).click();
      await p.getByRole("dialog").getByRole("button", { name: "Delete conversation" }).click();
      await expect(p.getByRole("dialog")).toHaveCount(0);
      await expect(p.getByRole("link", { name: /Switch .* to Claude only/ })).toHaveCount(0);
    }, afterDelete, (p) => p.route((url) => url.pathname === "/admin/chatty/conversations/6", (route) => { if (route.request().method() === "DELETE") removed = true; return route.fallback(); }));
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await captureC(page, "c22-slash-more-below", 1440, 640, scheme, "quiet", "/admin/hosts", false, async (p) => { await p.getByRole("textbox", { name: "Message to Chatty" }).fill("/"); });
    // A change waiting for the OK: the Current row says so, at every width.
    await capturePage(page, "c42-page-current-waiting", 1440, 900, scheme, "/admin/assistant", async (p) => { await expect(p.getByText("Needs your OK").first()).toBeVisible(); }, scenarios.stop!);
    await capturePage(page, "c43-page-current-waiting-1024", 1024, 768, scheme, "/admin/assistant", async (p) => { await expect(p.getByText("Needs your OK").first()).toBeVisible(); }, scenarios.stop!);
    const noSideScroll = async (p: Page) => {
      const fits = await p.getByRole("region", { name: "Conversations" }).locator(".overflow-y-auto").first().evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(fits, "directory has no horizontal scroll").toBe(true);
    };
    await capturePage(page, "c44-page-directory-waiting-320", 320, 640, scheme, "/admin/assistant", async (p) => { await expect(p.getByRole("region", { name: "Conversations" }).getByText("Needs your OK")).toBeVisible(); await noSideScroll(p); }, scenarios.stop!);
    const earlierDay = (path: string) => path === "/admin/chatty/conversations"
      ? { ...historyList(true), conversations: historyList(true).conversations.map((c) => c.current ? { ...c, created_at: "2026-11-27T09:00:00Z", updated_at: "2026-11-27T09:05:00Z" } : c) } : history(path);
    for (const [w, h] of [[1440, 900], [1024, 768], [320, 640]] as const) {
      await capturePage(page, `c45-page-current-answer-earlier-${w}`, w, h, scheme, "/admin/assistant", async (p) => { await expect(p.getByRole("region", { name: "Conversations" }).getByText("Waiting for your answer")).toBeVisible(); await noSideScroll(p); },
        () => ({ ...scenarios.question!(), handle: earlierDay }));
    }
    // A failed refresh keeps the rows and says so quietly, with Retry.
    let listFails = false;
    await capturePage(page, "c46-page-refresh-failed", 1440, 900, scheme, "/admin/assistant", async (p) => {
      // The panel's tab listener must be mounted before another tab says "changed".
      await expect(p.locator("main").getByRole("complementary", { name: "Chatty" })).toBeVisible();
      await expect(p.getByRole("region", { name: "Conversations" }).getByRole("link", { name: /Switch .* to Claude only/ })).toBeVisible();
      listFails = true; await changed(p);
      await expect(p.getByText("Chatty couldn't refresh this list.")).toBeVisible();
      await expect(p.getByRole("region", { name: "Conversations" }).getByRole("link", { name: /Switch .* to Claude only/ })).toBeVisible();
    }, scenarios.history!, (p) => p.route("**/admin/chatty/conversations", (route) => listFails
      ? route.fulfill({ status: 503, json: { status: "error", error: { message: "The database is not reachable", code: "db_unavailable" } } }) : route.fallback()));
    await page.unrouteAll({ behavior: "ignoreErrors" });
    // "Load older messages" in the archive: idle, loading (the page never answers) and failed.
    const withOlder = () => ({ ...scenarios.history!(), handle: (path: string) => path === "/admin/chatty/conversations/6" ? { ...archivedConversation(true), has_older: true } : history(path) });
    const olderPage = (p: Page, reply: "hang" | "fail") => p.route((url) => url.pathname === "/admin/chatty/conversations/6" && url.searchParams.has("before"),
      (route) => reply === "hang" ? new Promise(() => {}) : route.fulfill({ status: 503, json: { status: "error", error: { message: "The database is not reachable", code: "db_unavailable" } } }));
    const loadOlder = async (p: Page) => { await p.getByRole("button", { name: "Load older messages" }).click(); };
    await capturePage(page, "c34-page-load-older-idle", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => { await expect(p.getByRole("button", { name: "Load older messages" })).toBeVisible(); }, withOlder);
    await capturePage(page, "c35-page-load-older-loading", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => { await loadOlder(p); await expect(p.getByRole("button", { name: "Loading older messages…" })).toBeDisabled(); }, withOlder, (p) => olderPage(p, "hang"));
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await capturePage(page, "c36-page-load-older-error", 1440, 900, scheme, "/admin/assistant?c=6", async (p) => { await loadOlder(p); await expect(p.getByText("Older messages did not load", { exact: false })).toBeVisible(); }, withOlder, (p) => olderPage(p, "fail"));
    await page.unrouteAll({ behavior: "ignoreErrors" });
    // Page states: status loading, Chatty turned off, and a role without chatty.use.
    await capturePage(page, "c37-page-loading", 1440, 900, scheme, "/admin/assistant", undefined, scenarios.history!, (p) => p.route("**/admin/chatty/status", () => new Promise(() => {})));
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await capturePage(page, "c38-page-off", 1440, 900, scheme, "/admin/assistant", async (p) => { await expect(p.getByText("Chatty is turned off")).toBeVisible(); },
      () => ({ ...scenarios.history!(), status: { ...READY_STATUS, visible: false, enabled: false } }));
    await capturePage(page, "c39-page-denied", 1440, 900, scheme, "/admin/assistant", async (p) => { await expect(p.getByText("Chatty isn't available to your role")).toBeVisible(); },
      () => ({ ...scenarios.history!(), handle: (path: string) => path === "/admin/auth/status" ? { authenticated: true, enforced: true, user: { ...user, access_level: "viewer", roles: ["viewer"] }, roles: ["viewer"], capabilities: CAPABILITIES.filter((c) => c !== "chatty.use") } : history(path) }));
  });
}

test.describe("phase C touch", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const scheme of ["light", "dark"] as const) test(`Chatty phase C screens on a touch phone (${scheme})`, async ({ page }) => {
    await captureC(page, "c23-mention-chips-touch", 390, 844, scheme, "mention", "/admin/hosts", false, async (p) => { await withChip(p); await p.getByRole("textbox", { name: "Message to Chatty" }).pressSequentially(" and @build"); await p.keyboard.press("Enter"); });
    await captureC(page, "c24-slash-touch", 390, 844, scheme, "quiet", "/admin/hosts", false, async (p) => { await p.getByRole("textbox", { name: "Message to Chatty" }).fill("/"); });
    await capturePage(page, "c25-page-directory-touch", 390, 844, scheme, "/admin/assistant");
  });
});

/** Axe results as JSON and a keyboard protocol (what each Tab reaches) for the slop bundle. */
test("Chatty phase C accessibility trace", async ({ page }) => {
  test.setTimeout(600_000);
  const report: Record<string, unknown> = {};
  const describeFocus = () => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return "(body)";
    const role = el.getAttribute("role") ?? ({ A: "link", BUTTON: "button", TEXTAREA: "textbox", INPUT: "textbox", H2: "heading" } as Record<string, string>)[el.tagName] ?? el.tagName.toLowerCase();
    const labelled = (el as HTMLInputElement).labels?.[0]?.textContent;
    const name = el.getAttribute("aria-label") ?? labelled?.trim().replace(/\s+/g, " ") ?? el.textContent?.trim().replace(/\s+/g, " ").slice(0, 120) ?? "";
    const where = el.closest("aside[aria-label=Chatty], [role=dialog][aria-label=Chatty]") ? "chatty" : el.closest("[role=dialog], [role=alertdialog]") ? "dialog" : el.closest("main") ? "main" : "shell";
    return `${where} · ${role} · ${name}`;
  });
  const tabs = async (key: string, count: number) => { const seen: string[] = []; for (let i = 0; i < count; i++) { await page.keyboard.press("Tab"); seen.push(await describeFocus()); } report[key] = seen; };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date(PHASE_C_CLOCK));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await chattyFixtures(page, scenarios.stop!);
  await page.goto("/admin/agents");
  await page.getByRole("button", { name: /Open Chatty/ }).click();
  report["axe-panel-stop-card"] = (await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations;
  // Where opening the panel puts focus, then what Tab reaches from there (past the panel it leaves the document).
  report["state-on-open"] = "stop card waiting for the typed name (Carolina), request waiting_confirmation";
  await expect(page.getByRole("button", { name: "Not now" })).toBeFocused();
  report["focus-on-open"] = await describeFocus();
  // Forwards from the safe choice to the end of the document, then backwards through the card
  // (the locked confirm is skipped until the name matches).
  await tabs("tab-from-not-now", 5);
  await page.getByRole("button", { name: "Not now" }).focus();
  const back: string[] = []; for (let i = 0; i < 6; i++) { await page.keyboard.press("Shift+Tab"); back.push(await describeFocus()); } report["shift-tab-from-not-now"] = back;
  await page.getByRole("textbox", { name: /Type Carolina/ }).focus();
  await page.keyboard.type("Carolina");
  await page.keyboard.press("Tab");
  report["tab-after-typing-the-name"] = await describeFocus();
  // Escape inside the docked panel minimizes it and hands focus to the launcher.
  await page.getByRole("textbox", { name: "Message to Chatty" }).focus();
  await page.keyboard.press("Escape");
  report["escape-from-panel"] = await describeFocus();
  // The inline delete confirmation takes focus on "Keep it"; Escape cancels and returns to the composer.
  await page.getByRole("button", { name: /Open Chatty/ }).click();
  await expect(page.getByRole("button", { name: "Not now" })).toBeFocused();
  await page.getByRole("button", { name: "More Chatty actions" }).click();
  await page.getByRole("menuitem", { name: "Delete conversation…" }).click();
  await expect(page.getByRole("button", { name: "Keep it" })).toBeFocused();
  report["inline-delete-focus"] = await describeFocus();
  await page.keyboard.press("Escape");
  report["inline-delete-escape"] = await describeFocus();
  report["inline-delete-closed"] = (await page.getByRole("button", { name: "Keep it" }).count()) === 0;
  await page.goto("/admin/assistant?c=6");
  await expect(page.getByRole("note")).toBeVisible();
  report["axe-page-archived"] = (await new AxeBuilder({ page }).include("main").analyze()).violations;
  await page.locator("main").focus();
  await tabs("tab-page-archived", 20);
  // The delete dialog: where focus starts, that Tab stays inside, and where Escape returns it.
  await page.getByRole("button", { name: "Delete conversation…", exact: true }).click();
  report["dialog-focus-on-open"] = await describeFocus();
  await tabs("dialog-tab", 4);
  await page.keyboard.press("Escape");
  report["dialog-escape-returns-to"] = await describeFocus();
  // A confirmed delete: focus moves to the directory heading and a status line says so.
  await page.getByRole("button", { name: "Delete conversation…", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete conversation" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Conversations" })).toBeFocused();
  report["delete-confirmed-focus"] = await describeFocus();
  report["delete-confirmed-status"] = await page.locator("main [role=status]").allTextContents();
  // The row's trash button opens the same dialog; Escape returns focus to that button.
  await page.goto("/admin/assistant?c=6");
  await expect(page.getByRole("note")).toBeVisible();
  await page.getByRole("button", { name: /^Delete conversation: / }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Cancel" })).toBeFocused();
  report["row-dialog-focus-on-open"] = await describeFocus();
  await page.keyboard.press("Escape");
  report["row-dialog-escape-returns-to"] = await describeFocus();
  // Delete all: where focus starts and where Escape returns it.
  await page.getByRole("button", { name: "Delete all conversations…" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Cancel" })).toBeFocused();
  report["delete-all-focus-on-open"] = await describeFocus();
  await tabs("delete-all-tab", 3);
  await page.keyboard.press("Escape");
  report["delete-all-escape-returns-to"] = await describeFocus();
  await page.goto("/admin/assistant");
  await expect(page.locator("main").getByRole("complementary", { name: "Chatty" })).toBeVisible();
  report["axe-page-current"] = (await new AxeBuilder({ page }).include("main").analyze()).violations;
  await page.locator("main").focus();
  await tabs("tab-page-current", 24);
  await page.getByRole("textbox", { name: "Message to Chatty" }).focus();
  await page.keyboard.press("Escape");
  report["escape-on-page-keeps-panel"] = await page.locator("main").getByRole("complementary", { name: "Chatty" }).isVisible();
  // Below lg the page shows the directory or one conversation; "All conversations" leads back.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/assistant?c=6");
  await expect(page.getByRole("note")).toBeVisible();
  report["axe-page-archived-390"] = (await new AxeBuilder({ page }).include("main").analyze()).violations;
  await page.locator("main").focus();
  await tabs("tab-page-archived-390", 8);
  // Below lg, opening a conversation from the directory moves focus to the way back.
  await page.goto("/admin/assistant");
  await page.getByRole("link", { name: /Switch .* to Claude only/ }).first().click();
  await expect(page.getByRole("note")).toBeVisible();
  report["open-below-lg-focus"] = await describeFocus();
  // "All conversations" leads back with focus on the directory heading.
  await page.getByRole("link", { name: "All conversations" }).click();
  await expect(page.getByRole("heading", { name: "Conversations" })).toBeFocused();
  report["all-conversations-focus"] = await describeFocus();
  // A failed list on a phone: the current conversation is one link away, and focus follows it.
  await page.route("**/admin/chatty/conversations", (route) => route.fulfill({ status: 503, json: { status: "error", error: { message: "The database is not reachable", code: "db_unavailable" } } }));
  await page.goto("/admin/assistant");
  await page.getByRole("link", { name: "Open the current conversation" }).click();
  await expect(page.getByRole("link", { name: "All conversations" })).toBeFocused();
  report["list-error-open-current-focus"] = await describeFocus();
  report["list-error-current-shown"] = await page.locator("main").getByLabel("Chatty", { exact: true }).isVisible();
  await page.unroute("**/admin/chatty/conversations");
  // Dark theme: the archived page and the stop card.
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  report["axe-page-archived-390-dark"] = (await new AxeBuilder({ page }).include("main").analyze()).violations;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/assistant");
  await expect(page.locator("main").getByRole("complementary", { name: "Chatty" })).toBeVisible();
  report["axe-page-current-dark"] = (await new AxeBuilder({ page }).include("main").analyze()).violations;
  // Load older, on the page and in the panel: a failure keeps focus on the button and says so; success moves focus to the first loaded message.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const olderEvent = { id: 0, kind: "user", runId: "old", createdAt: "2026-11-29T12:00:00Z", body: { text: "An older question" } };
  const session = (events: unknown[], hasOlder: boolean) => ({ generation: 7, selection: { engine: null, model: null }, events, active: null, has_older: hasOlder });
  let olderFails = false;
  await chattyFixtures(page, () => ({ events: AGENT_ANSWER, generation: 7, handle: (path) => path === "/admin/chatty/conversations" ? historyList(true)
    : path === "/admin/chatty/conversations/6" ? { ...archivedConversation(true), has_older: true } : path === "/admin/chatty/session" ? session(AGENT_ANSWER, true) : undefined }));
  await page.route((url) => url.searchParams.has("before"), (route) => olderFails
    ? route.fulfill({ status: 503, json: { status: "error", error: { message: "The database is not reachable", code: "db_unavailable" } } })
    : route.fulfill({ json: route.request().url().includes("/conversations/") ? { ...archivedConversation(true), has_older: false, events: [olderEvent] } : session([olderEvent], false) }));
  for (const [where, path] of [["page", "/admin/assistant?c=6"], ["panel", "/admin/agents"]] as const) {
    olderFails = true;
    await page.goto(path);
    if (where === "panel") await page.getByRole("button", { name: "Open Chatty" }).click();
    const button = page.getByRole("button", { name: "Load older messages" }).first();
    await button.click();
    await expect(page.getByText("Older messages did not load. Try again.").first()).toBeVisible();
    report[`load-older-${where}-failure-focus`] = await describeFocus();
    olderFails = false;
    await button.click();
    await expect(page.getByText("An older question").first()).toBeVisible();
    report[`load-older-${where}-success-focus`] = await describeFocus();
  }
  writeFileSync(`${dir}/a11y-trace.json`, JSON.stringify(report, null, 2));
  for (const key of Object.keys(report).filter((k) => k.startsWith("axe-"))) expect(report[key], key).toEqual([]);
});
