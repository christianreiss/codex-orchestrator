import { test, expect, type Page } from "@playwright/test";
import { ANSWER, HOST, PREVIEWS, READY_STATUS, SWITCH_REQUEST, chattyFixtures, engineChange, type ChattyScenario } from "./chatty-fixtures";

/**
 * Design-review captures of the Chatty panel (PLAN §6). Not part of the gate:
 * it runs only with CHATTY_SCREENS_DIR set, e.g.
 *   CHATTY_SCREENS_DIR=../../wt/chatty-analysis/design-rounds/round-a npx playwright test e2e/admin-chatty-screens.spec.ts
 */
const dir = process.env.CHATTY_SCREENS_DIR;
test.skip(!dir, "set CHATTY_SCREENS_DIR to capture the Chatty design-review screenshots");

const at = (minute: number) => `2026-11-29T14:${String(minute).padStart(2, "0")}:10Z`;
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
  prepare?: (page: Page) => Promise<void>, options: { loading?: boolean; loadFailure?: boolean } = {}) {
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
