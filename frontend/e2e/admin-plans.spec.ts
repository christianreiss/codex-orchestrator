import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { boardData, boardFixture } from "./board-fixture";
import { installOwnerUpdates } from "./owner-stream";
import { BOARD_BATCH, PLAN_ID, QUESTION_ID, listRow, planDetail, planFixture } from "./plan-fixtures";

// Plans (card #2): the list and the plan page. Plan routes are plain GETs and
// POSTs under /admin/plans; asked decisions are answered through the board's ops.

const PLAN = `/admin/plans/${PLAN_ID}`;
type Posted = { path: string; body: Record<string, unknown> };

async function serve(page: Page, state: { detail: ReturnType<typeof planDetail> } = { detail: planDetail() }) {
  const posted: Posted[] = [];
  await installFixtures(page, (path, body) => {
    if (body && (path.startsWith("/admin/plans/") || path.startsWith("/admin/board/op/"))) posted.push({ path, body: body as Record<string, unknown> });
    if (path.startsWith("/admin/board/op/")) return boardFixture(path, body, boardData(), { inbox: "full" });
    if (path === PLAN.replace("/admin", "/admin")) return state.detail as unknown as Record<string, unknown>;
    if (/\/steps\/[^/]+\/review$/.test(path)) return { plan_id: PLAN_ID, revision: 15, status: "accepted" };
    return planFixture(path);
  });
  // The board answers a group only under the key it stored, not under the plan's own.
  await page.route("**/admin/board/op/participate/question_answer_group", (route) => {
    const { batch_key } = route.request().postDataJSON() as { batch_key?: string };
    if (state.detail.decisions.some((decision) => decision.board_batch_key === batch_key)) return route.fallback();
    return route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ status: "error", code: "validation_failed", message: `Not a question of the group ${batch_key}.` }) });
  });
  return { posted, state };
}

/** One step of the plan; its details open below its name. */
const stepOf = (page: Page, key: string) => page.locator(`[data-step="${key}"]`);
const openStep = (page: Page, key: string) => stepOf(page, key).locator("button[aria-expanded]").first().click();

test("the list says what needs you, and counts nothing else (C1)", async ({ page }) => {
  await serve(page);
  await page.goto("/admin/plans");
  await expect(page.getByTestId("verdict-lead")).toHaveText("2 plans need you");
  const table = page.getByRole("table", { name: "Plans" });
  await expect(table.getByTestId("plan-waiting")).toHaveText("1 decision");
  await expect(table.getByTestId("plan-coordinator-lost")).toHaveCount(1);
  await expect(table.getByTestId("plan-coordinator-lost")).toHaveText("Coordinator not connected");
  // The rows that need the operator come first, the finished plan last, each under its group.
  await expect(table.locator("[data-group]").first()).toContainText("Needs you");
  await expect(table.locator("[data-group]").last()).toContainText("Finished");
  const titles = await table.getByRole("link").allInnerTexts();
  expect(titles[0]).toBe("Audit follow-up");
  expect(titles.at(-1)).toBe("README screenshots");
});

test("list filters survive opening a plan and going back", async ({ page }) => {
  await serve(page);
  await page.goto("/admin/plans?q=audit&state=active");
  await page.getByRole("link", { name: "Audit follow-up" }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/plans/${PLAN_ID}`));
  await page.goBack();
  await expect(page).toHaveURL(/q=audit/);
  await expect(page).toHaveURL(/state=active/);
  await expect(page.getByRole("textbox", { name: "Search plans" })).toHaveValue("audit");
  await expect(page.getByRole("search")).toContainText(/\d+ found/);
  await expect(page.getByRole("group", { name: "Show plans" }).getByRole("button", { name: "Active" })).toHaveAttribute("aria-pressed", "true");
});

test("the list narrows by view, project and state, in the address", async ({ page }) => {
  await serve(page);
  await page.goto("/admin/plans?state=paused&project=website");
  await page.getByRole("button", { name: "Filter, 2 set" }).click();
  await expect(page.getByRole("combobox", { name: "State" })).toContainText("Paused");
  // A project the server did not list stays choosable while it is set.
  await expect(page.getByRole("combobox", { name: "Project" })).toContainText("website");
  await page.keyboard.press("Escape");
  await page.getByRole("group", { name: "Show plans" }).getByRole("button", { name: "Needs you" }).click();
  await expect(page).toHaveURL(/attention=1/);
  await expect(page).toHaveURL(/project=website/);
});

test("the plan page leads with what needs you and stays quiet about agent work", async ({ page }) => {
  await serve(page);
  await page.goto(PLAN);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Audit follow-up");
  await expect(page.getByTestId("plan-state")).toHaveText("1 decision waits for you");
  const needs = page.getByRole("region", { name: "Needs you" });
  await expect(needs.getByRole("heading", { name: "Rotate the staging keys now?" })).toBeVisible();
  await expect(needs.getByText("Rotate now").first()).toBeVisible();
  await expect(needs.getByText("Recommended").first()).toBeVisible();
  // Two open complaints, two failed checks and an active ledger entry: plain words, no count in any heading.
  await expect(page.getByRole("heading", { name: /Complaints|Decisions|Goal|Steps/ }).filter({ hasText: /\d/ })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Complaints" }).getByRole("listitem")).toHaveCount(2);
  await openStep(page, "P2");
  await expect(stepOf(page, "P2").getByText("5 checks · 2 fails")).toBeVisible();
  await expect(page.locator('[data-decision="A1"]')).toBeVisible();
  const decided = page.getByTestId("plan-decisions-decided");
  await expect(decided).toContainText("Kept, it is cheap.");
  await decided.getByRole("button", { name: /^Keep the old log format\?/ }).click();
  await expect(decided.getByRole("button", { name: "Change decision" })).toBeVisible();
});

test("a step in review is accepted from a dialog with evidence", async ({ page }) => {
  const { posted } = await serve(page);
  await page.goto(PLAN);
  await openStep(page, "P2");
  await stepOf(page, "P2").getByRole("button", { name: "Accept", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Accept “Step P2”" });
  const confirm = dialog.getByRole("button", { name: "Accept step" });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Evidence").fill("Read the diff, the docs match.");
  await confirm.click();
  await expect.poll(() => posted.filter((entry) => entry.path.endsWith("/steps/P2/review")).length).toBe(1);
  const call = posted.find((entry) => entry.path.endsWith("/steps/P2/review"))!;
  expect(call.body).toMatchObject({ verdict: "accept", expected_revision: 2, evidence: "Read the diff, the docs match." });
  expect(String(call.body.request_id)).toMatch(/^[A-Za-z0-9._:-]{8,64}$/);
  await expect(dialog).toBeHidden();
});

/** Refuses a write that names another revision than the plan has, as the server does, and keeps what was sent. */
async function checkRevision(page: Page, url: string, revision: () => number) {
  const tried: { request_id: string; expected_revision: number }[] = [];
  await page.route(url, (route) => {
    const body = route.request().postDataJSON() as (typeof tried)[number];
    tried.push(body);
    if (body.expected_revision === revision()) return route.fulfill({ json: { plan_id: PLAN_ID, revision: 16, status: "ok" } });
    return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ status: "error", code: "plan_revision_conflict", message: "stale" }) });
  });
  return tried;
}

test("a review is about the step as it was opened: a newer result refuses it once, and the text stays", async ({ page }) => {
  const { state } = await serve(page);
  const emit = await installOwnerUpdates(page);
  const tried = await checkRevision(page, "**/admin/plans/*/steps/P2/review", () => state.detail.steps[1]!.revision);
  await page.goto(PLAN);
  await openStep(page, "P2");
  await stepOf(page, "P2").getByRole("button", { name: "Reject", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Reject “Step P2”" });
  await dialog.getByLabel("What is wrong").fill("Missing the migration note.");
  state.detail = planDetail({ steps: state.detail.steps.map((step) => (step.step_key === "P2" ? { ...step, revision: 3, result: { summary: "Docs updated, with the note." } } : step)) });
  await emit("plan.changed", { plan_id: PLAN_ID, revision: 15, kinds: ["step"] });
  await expect(stepOf(page, "P2").getByText("Docs updated, with the note.")).toBeVisible();
  await dialog.getByRole("button", { name: "Reject step" }).click();
  await expect(dialog.getByText(/Someone changed this/)).toBeVisible();
  await expect(dialog.getByLabel("What is wrong")).toHaveValue("Missing the migration note.");
  await dialog.getByRole("button", { name: "Reject step" }).click();
  await expect(dialog).toBeHidden();
  expect(tried.map((entry) => entry.expected_revision)).toEqual([2, 3]);
  expect(tried[0]!.request_id).not.toBe(tried[1]!.request_id);
});

test("a decision that changed meanwhile can be changed on the second try", async ({ page }) => {
  const { state } = await serve(page);
  const tried = await checkRevision(page, "**/admin/plans/*/decisions/A2/override", () => state.detail.decisions[1]!.revision);
  await page.goto(PLAN);
  const decided = page.getByTestId("plan-decisions-decided");
  await decided.getByRole("button", { name: /^Keep the old log format\?/ }).click();
  await decided.getByRole("button", { name: "Change decision" }).click();
  const dialog = page.getByRole("dialog", { name: "Change “Keep the old log format?”" });
  await dialog.getByLabel("Why").fill("Nobody reads it.");
  state.detail = planDetail({ decisions: state.detail.decisions.map((decision) => (decision.decision_key === "A2" ? { ...decision, revision: 5 } : decision)) });
  await dialog.getByRole("button", { name: "Change decision" }).click();
  await expect(dialog.getByText(/Someone changed this/)).toBeVisible();
  await expect(dialog.getByLabel("Why")).toHaveValue("Nobody reads it.");
  await dialog.getByRole("button", { name: "Change decision" }).click();
  await expect(dialog).toBeHidden();
  expect(tried.map((entry) => entry.expected_revision)).toEqual([2, 5]);
});

test("a batch accepts its recommendations in one confirmed command", async ({ page }) => {
  const SECOND_ID = "q0000000-0000-4000-8000-000000000003";
  const detail = planDetail();
  const [asked, ...rest] = detail.decisions;
  detail.decisions = [asked!, { ...asked!, id: "d3", decision_key: "A3", title: "Rotate the production keys too?", question_ref: { question_id: SECOND_ID, revision: 1 } }, ...rest];
  const { posted } = await serve(page, { detail });
  await page.goto(PLAN);
  await page.getByRole("button", { name: "Accept recommendations for A. Security" }).click();
  const dialog = page.getByRole("dialog", { name: "Accept recommendations for A. Security" });
  await expect(dialog.getByRole("list", { name: "Decisions to accept" }).getByRole("listitem")).toHaveText([/Rotate the staging keys now\?.*Rotate now/, /Rotate the production keys too\?.*Rotate now/]);
  await dialog.getByRole("button", { name: "Accept 2 recommendations" }).click();
  await expect.poll(() => posted.filter((entry) => entry.path.endsWith("/question_answer_group")).length).toBe(1);
  const call = posted.find((entry) => entry.path.endsWith("/question_answer_group"))!;
  expect(call.path).toContain("/participate/");
  expect(call.body).toMatchObject({ slug: "fleet-console", batch_key: BOARD_BATCH, question_ids: [QUESTION_ID, SECOND_ID] });
  await expect(dialog).toBeHidden();
});

test("one question alone is answered in place, without a second button for the group", async ({ page }) => {
  await serve(page);
  await page.goto(PLAN);
  await expect(page.getByTestId("plan-needs-you").getByRole("button", { name: "Rotate now" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Accept recommendations/ })).toHaveCount(0);
});

test("steps advance live from plan.changed without a reload", async ({ page }) => {
  const state = { detail: planDetail() };
  await serve(page, state);
  const emit = await installOwnerUpdates(page);
  await page.goto(PLAN);
  const progress = page.getByRole("list", { name: "Plan progress" });
  await expect(progress.locator("> li").nth(2)).toHaveAttribute("aria-current", "step");
  await expect(stepOf(page, "P3").getByTestId("step-status")).toHaveText("In progress");
  // The step under way is open from the start.
  await expect(stepOf(page, "P3").getByText("Goal of P3: do the work and record the result.")).toBeVisible();
  const live = page.locator('ol[aria-label="Plan progress"] + p[aria-live="polite"]');
  await expect(live).toHaveText("");
  state.detail = planDetail({ steps: state.detail.steps.map((step) => (step.step_key === "P3" ? { ...step, status: "review" as const, revision: 3 } : step.step_key === "P2" ? { ...step, status: "accepted" as const } : step)) });
  await emit("plan.changed", { plan_id: PLAN_ID, revision: 15, kinds: ["step"] });
  await expect(stepOf(page, "P2")).toHaveAttribute("data-status", "accepted");
  await expect(stepOf(page, "P3").getByTestId("step-status")).toHaveText("In review");
  await expect(live).toContainText("P2: done.");
  // What the reader has open stays open.
  await expect(stepOf(page, "P3").getByText("Goal of P3: do the work and record the result.")).toBeVisible();
});

test("a lost coordinator is the one other warning, with the way to assign one", async ({ page }) => {
  const detail = planDetail();
  detail.list = { ...detail.list, operator_decisions: 0, coordinator_lost: true };
  detail.decisions = detail.decisions.filter((decision) => decision.state !== "asked");
  await serve(page, { detail });
  await page.goto(PLAN);
  await expect(page.getByTestId("plan-state")).toHaveText("Needs you");
  await expect(page.getByTestId("plan-coordinator-lost")).toContainText("Coordinator not connected");
  await page.getByRole("button", { name: "Assign coordinator" }).click();
  await expect(page.getByRole("dialog", { name: "Assign coordinator" })).toBeVisible();
});

test("a plan closed early keeps the question it left, folded, and says who worked on what", async ({ page }) => {
  const detail = planDetail();
  const ended = { state: "completed" as const, outcome: "canceled" as const, completed_at: "2026-12-16T09:00:00.000Z" };
  detail.plan = { ...detail.plan, ...ended };
  detail.list = { ...detail.list, ...ended, current_step: null };
  await serve(page, { detail });
  await page.goto(PLAN);
  await expect(page.getByTestId("plan-state")).toHaveText("Canceled");
  await expect(page.getByRole("region", { name: "Needs you" })).toHaveCount(0);
  const left = page.getByTestId("plan-decisions-open");
  await left.getByRole("button", { name: /^Never answered/ }).click();
  await left.getByRole("button", { name: /^Rotate the staging keys now\?/ }).click();
  await expect(left.getByRole("list", { name: "Choices" })).toContainText("Rotate now, recommended: Nothing depends on the old key.");
  // A line of the journal that does not name its step itself says which one it was.
  await page.getByRole("button", { name: /^Journal/ }).click();
  await expect(page.getByRole("list", { name: "Journal", exact: true }).getByRole("listitem").filter({ hasText: "Rebuilt the index twice." })).toContainText("P2");
  await openStep(page, "P2");
  await expect(stepOf(page, "P2").getByRole("list", { name: "Agent, branch and commits" })).toContainText("Agent Vivien");
});

test("force close asks for the typed slug", async ({ page }) => {
  const { posted } = await serve(page);
  await page.goto(PLAN);
  await page.getByRole("button", { name: "More actions for this plan" }).click();
  await page.getByRole("menuitem", { name: "Force close…" }).click();
  const dialog = page.getByRole("dialog", { name: "Force close “Audit follow-up”" });
  const confirm = dialog.getByRole("button", { name: "Force close plan" });
  await dialog.getByLabel("Reason").fill("Not needed any more.");
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Type the plan's slug to confirm").fill("audit-2026-12-14");
  await confirm.click();
  await expect.poll(() => posted.some((entry) => entry.path.endsWith("/force-close"))).toBe(true);
  expect(posted.find((entry) => entry.path.endsWith("/force-close"))!.body).toMatchObject({ reason: "Not needed any more.", confirm_slug: "audit-2026-12-14" });
});

test("the rail lists Plans while the module is on, a plan is open, or the reader may switch it", async ({ page }) => {
  await serve(page);
  await page.goto("/admin/agent-messaging");
  const rail = page.getByRole("navigation", { name: "Primary navigation" });
  await expect(rail.getByRole("link", { name: "Plans" })).toBeVisible();
  const off = { enabled: false, protocol_hosts: { ready: 0, outdated: 0 }, open_plans: 0 };
  await page.unroute("**/admin/**");
  await installFixtures(page, (path) => (path === "/admin/plans/state" ? off : undefined));
  await page.goto("/admin/schedules");
  await expect(rail.getByRole("link", { name: "Git merges" })).toBeVisible();
  await expect(rail.getByRole("link", { name: "Plans" })).toBeVisible();
  await page.unroute("**/admin/**");
  await installFixtures(page, (path) => (path === "/admin/plans/state" ? off : path === "/admin/auth/status" ? { authenticated: true, enforced: true, user: { id: 2, name: "Reader", username: "reader", access_level: "viewer" }, roles: ["viewer"], capabilities: ["admin.read", "plans.read", "coordination.read", "git.read"] } : undefined));
  await page.goto("/admin/schedules");
  await expect(rail.getByRole("link", { name: "Agents" })).toBeVisible();
  await expect(rail.getByRole("link", { name: "Plans" })).toHaveCount(0);
});

test("a switched-off module with no plan is the disabled state", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/plans" ? { enabled: false, needs_operator: 0, active: 0, items: [], next_cursor: null } : path === "/admin/plans/state" ? { enabled: false, protocol_hosts: { ready: 0, outdated: 0 }, open_plans: 0 } : undefined));
  await page.goto("/admin/plans");
  // Said once, and no line beside it that sounds as if all were well.
  await expect(page.getByText("Plans are off")).toBeVisible();
  await expect(page.getByTestId("verdict")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Turn plans on" })).toBeVisible();
});

test("an empty list shows no search, and leads to the archived plans when there are some", async ({ page }) => {
  const kept = listRow({ title: "Archived audit", state: "completed", outcome: "succeeded", operator_decisions: 0, needs_operator: false, archived_at: "2026-12-16T09:00:00.000Z" });
  let archived = false;
  await serve(page);
  // The server lists an archived plan only to a reader who asks for it or for finished plans.
  await page.route(/\/admin\/plans(\?|$)/, (route) => {
    if (!route.request().headers().accept?.includes("application/json")) return route.fallback();
    const query = new URL(route.request().url()).searchParams;
    const items = archived && (query.has("archived") || query.get("state") === "completed") ? [kept] : [];
    return route.fulfill({ json: { enabled: true, needs_operator: 0, active: 0, items, next_cursor: null } });
  });
  const main = page.locator("main"), way = main.getByRole("button", { name: "Show finished plans", exact: true });
  await page.goto("/admin/plans");
  await expect(main.getByText("No plans yet", { exact: true })).toBeVisible();
  await expect(main.getByRole("search")).toHaveCount(0);
  await expect(way).toHaveCount(0);
  archived = true;
  await page.reload();
  await expect(main.getByText("Every plan is archived", { exact: true })).toBeVisible();
  await way.click();
  await expect(page).toHaveURL(/[?&]state=completed$/);
  await expect(main.getByRole("link", { name: "Archived audit", exact: true })).toBeVisible();
  await expect(main.getByRole("search")).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`axe is clean on both plan pages (${colorScheme})`, async ({ page }) => {
    await serve(page);
    await page.emulateMedia({ colorScheme });
    await page.addInitScript((theme) => localStorage.setItem("codex.theme", theme), colorScheme);
    for (const path of ["/admin/plans", PLAN]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByTestId(path === PLAN ? "plan-state" : "verdict")).toBeVisible();
      // Open a step so its checks, complaints and journal are inside the scan.
      if (path === PLAN) { await openStep(page, "P2"); await expect(page.getByRole("list", { name: "Checks of P2" })).toBeVisible(); }
      const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), path).toEqual([]);
    }
  });
}
