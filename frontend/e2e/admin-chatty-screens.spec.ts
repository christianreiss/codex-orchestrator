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
  confirm: () => ({ events: [...SWITCH_REQUEST, engineChange()], active: { id: "run", status: "waiting_confirmation", generation: 1, steps: 3, phase: "waiting_confirmation", started_at: at(2), pending_action_id: "act-engines" } }),
  applied: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending"),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "approved", outcome: "approved", summary: [] } },
    { id: 6, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "succeeded", outcome: "applied", summary: PREVIEWS.host_engines_remove!.done, href: "/admin/hosts/8" } },
    { id: 7, kind: "answer", runId: "run", createdAt: at(3), body: { text: `Done. ${HOST} picks this up at its next sync.`, engine: "claude", model: "claude-test", elements: [{ type: "suggestion", text: `Show ${HOST}'s sessions` }] } }] }),
  rejected: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending"),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "rejected", outcome: "rejected", summary: [`Not carried out: Remove Codex from ${HOST} — you declined it.`], note: "Only after the nightly build" } },
    { id: 7, kind: "answer", runId: "run", createdAt: at(3), body: { text: "Okay, I left it unchanged. Ask me again after the nightly build and I'll prepare it fresh.", engine: "claude", model: "claude-test" } }] }),
  error: () => ({ events: [...SWITCH_REQUEST, engineChange("act-engines", "pending"),
    { id: 5, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "approved", outcome: "approved" } },
    { id: 6, kind: "result", runId: "run", createdAt: at(3), body: { id: "act-engines", status: "failed", outcome: "refused", summary: [`Not carried out: Remove Codex from ${HOST}`, "The host changed since the proposal. Ask again to prepare a fresh change."] } },
    { id: 8, kind: "status", runId: "run", createdAt: at(3), body: { status: "failed", text: "Chatty request failed. Check availability and retry after inspecting completed receipts." } }],
    status: { ...READY_STATUS, ready: false, engines: READY_STATUS.engines.map((e) => ({ ...e, ready: false, reason: "runner_unavailable" })) } }),
};

async function capture(page: Page, name: string, width: number, height: number, scheme: "light" | "dark", scenario: keyof typeof scenarios, path = "/admin/hosts", wide = false) {
  const current = scenarios[scenario]!;
  await page.addInitScript((on) => { try { localStorage.setItem("chatty:wide", on ? "1" : "0"); } catch { /* capture only */ } }, wide);
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await chattyFixtures(page, () => current());
  await page.goto(path);
  await page.getByRole("button", { name: "Open Chatty" }).click();
  const panel = page.getByLabel("Chatty", { exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("log")).toBeVisible();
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
  });
}
