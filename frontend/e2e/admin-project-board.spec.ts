import { expect, test, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures, pick } from "./admin-fixtures";
import { boardData, boardFixture, cardDetail } from "./board-fixture";

// The project board (card #3): lanes and the Questions lane, the card sheet with
// its non-drag Move path (ACC-1), the transition dialog, the conflict answer,
// questions and the Questions page. Board ops are POSTs to
// /admin/board/op/<tier>/<op>; every write carries a request_id.

const BOARD = "/admin/projects/fleet-console/board";
const OP = /\/admin\/board\/op\/(read|participate|manage)\/([a-z_]+)$/;

type Posted = { tier: string; op: string; body: Record<string, unknown> };

/** Serve the board fixture with the full inbox and record every board op the console posts. */
async function serve(page: Page, answer?: (op: string, body: Record<string, unknown>) => Record<string, unknown> | undefined) {
  const posted: Posted[] = [];
  await installFixtures(page, (path, body) => {
    const match = OP.exec(path);
    if (!match) return undefined;
    const input = (body ?? {}) as Record<string, unknown>;
    posted.push({ tier: match[1]!, op: match[2]!, body: input });
    return answer?.(match[2]!, input) ?? boardFixture(path, body, boardData(), { inbox: "full" });
  });
  return posted;
}
const writes = (posted: Posted[], op: string) => posted.filter((entry) => entry.op === op);

/** Answer one op with an error envelope, once or always. */
async function refuse(page: Page, op: string, status: number, body: Record<string, unknown>, times = 1) {
  let left = times;
  await page.route(`**/admin/board/op/*/${op}`, async (route: Route) => {
    if (left-- <= 0) return route.fallback();
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ status: "error", retryable: false, ...body }) });
  });
}

const sheet = (page: Page) => page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: /Rotate the staging signing keys/ }) });

test("lanes, the Questions lane and what waits for you, said where it is", async ({ page }) => {
  await serve(page);
  await page.goto(BOARD);
  // The count stands on the Board tab; the page does not say it a second time.
  await expect(page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: /^Board/ })).toHaveAccessibleName(/questions? waits? for your answer/);
  await expect(page.getByRole("region", { name: "Waiting for you" })).toHaveCount(0);
  // Cards with an open question sit in the Questions lane and keep their real lane word.
  const questions = page.locator('[data-lane="questions"]');
  await expect(questions.getByRole("heading", { name: "Questions", exact: true })).toBeVisible();
  const mine = questions.locator('[data-card="3"]');
  await expect(mine).toContainText("Waiting for you");
  await expect(mine).toContainText("Coding");
  await expect(questions.locator('[data-card="4"]')).toContainText("Waiting for Kasimir");
  await expect(questions.locator('[data-card="4"]')).toContainText("Waits on #3");
  // A disconnected holder's lease lapses: plain words, never a warning.
  const held = page.locator('[data-lane="coding"] [data-card="2"]');
  await expect(held).toContainText("Vivien");
  await expect(held).toContainText(/Lapses \d/);
  await expect(page.locator('[data-lane="coding"]')).toContainText("Over limit");
  // A free card says nothing about its holder: being free is the normal case (C1).
  await expect(page.locator('[data-lane="backlog"] [data-card="1"]')).not.toContainText("Free");
  // The filter narrows the board to the cards waiting for the operator.
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("checkbox", { name: "Waiting for me" }).click();
  await expect(page).toHaveURL(/waiting=me/);
});

test("New card creates it in the intake lane with a request id and opens it", async ({ page }) => {
  const posted = await serve(page);
  await page.goto(BOARD);
  await page.getByRole("button", { name: "New card" }).click();
  const dialog = page.getByRole("dialog", { name: "New card" });
  await dialog.getByRole("button", { name: "Create card" }).click();
  await expect(dialog.getByText("Give the card a title.")).toBeVisible();
  await dialog.getByLabel("Title").fill("Wire up the canary");
  await dialog.getByRole("button", { name: "Create card" }).click();
  await expect.poll(() => writes(posted, "board_card_create").length).toBe(1);
  const create = writes(posted, "board_card_create")[0]!;
  expect(create.tier).toBe("participate");
  expect(create.body).toMatchObject({ slug: "fleet-console", title: "Wire up the canary" });
  expect(create.body.request_id).toMatch(/^[A-Za-z0-9._:-]{8,64}$/);
  await expect(page).toHaveURL(/card=6/);
});

test("edit saves only changed fields with the revision read, and a conflict offers both versions", async ({ page }) => {
  const posted = await serve(page);
  await refuse(page, "board_card_update", 409, {
    code: "version_conflict",
    message: "The card changed since it was read.",
    details: { current_revision: 5, expected_revision: 4, updated_at: "2026-12-15T09:02:00.000Z", updated_by: "agent:7d3e9a50-2f61-4d8c-9a3b-0c1f5e7a2b11" },
  });
  await page.goto(`${BOARD}?card=3`);
  const card = sheet(page);
  await card.getByRole("button", { name: "Technical details" }).click();
  await expect(card.getByRole("term").filter({ hasText: /^Revision$/ }).locator("xpath=following-sibling::dd")).toHaveText("4");
  // A text is prose until somebody edits it, right where it stands.
  await card.getByRole("button", { name: "Edit Goal (target state)" }).click();
  await card.getByLabel("Goal (target state)").fill("New keys everywhere; old keys revoked.");
  await card.getByRole("button", { name: "Save card" }).click();
  await expect(card.getByText(/Changed by Vivien at/)).toBeVisible();
  const first = writes(posted, "board_card_update");
  // The refused try is answered by the route above, not recorded; keep mine and save again.
  expect(first).toHaveLength(0);
  await card.getByRole("button", { name: "Keep mine" }).click();
  await expect(card.getByLabel("Goal (target state)")).toHaveValue("New keys everywhere; old keys revoked.");
  await card.getByRole("button", { name: "Save card" }).click();
  await expect.poll(() => writes(posted, "board_card_update").length).toBe(1);
  expect(writes(posted, "board_card_update")[0]!.body).toMatchObject({ card: "a0000000-0000-4000-8000-000000000003", expected_revision: 5, patch: { goal: "New keys everywhere; old keys revoked." } });
  expect(Object.keys(writes(posted, "board_card_update")[0]!.body.patch as object)).toEqual(["goal"]);
});

test("Move to… moves the card without dragging, and nothing moves on the selection alone", async ({ page }) => {
  const posted = await serve(page);
  await page.goto(`${BOARD}?card=3`);
  const card = sheet(page);
  // Opening the menu and walking through it moves nothing; choosing does.
  await card.getByRole("button", { name: "Move to…" }).click();
  await expect(page.getByRole("menuitem", { name: "Verifying" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  expect(writes(posted, "board_card_transition")).toHaveLength(0);
  await page.getByRole("menuitem", { name: "Verifying" }).click();
  await expect.poll(() => writes(posted, "board_card_transition").length).toBe(1);
  expect(writes(posted, "board_card_transition")[0]!.body).toMatchObject({ card: "a0000000-0000-4000-8000-000000000003", expected_revision: 4, to: "verifying" });
  // The lane's next step is a button of its own.
  await card.getByRole("button", { name: "Move to Review", exact: true }).click();
  await expect.poll(() => writes(posted, "board_card_transition").length).toBe(2);
  expect(writes(posted, "board_card_transition")[1]!.body).toMatchObject({ card: "a0000000-0000-4000-8000-000000000003", expected_revision: 4, to: "review" });
});

test("a refused move opens the transition dialog with the error summary and the field to fill", async ({ page }) => {
  const posted = await serve(page);
  await refuse(page, "board_card_transition", 422, {
    code: "transition_not_allowed",
    message: "Done needs a solution.",
    field_errors: [{ field: "solution", reason: "required", message: "Solution is missing.", next_step: "Say what was done." }],
  });
  await page.goto(`${BOARD}?card=3`);
  const card = sheet(page);
  await card.getByRole("button", { name: "Move to…" }).click();
  await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Move: #3/ });
  await expect(dialog.getByText("Solution is missing. Say what was done.").first()).toBeVisible();
  await expect(dialog.getByLabel("Solution (what was done)")).toHaveAccessibleDescription(/Solution is missing\. Say what was done\./);
  await dialog.getByLabel("Solution (what was done)").fill("Rotated on staging-01 and -02.");
  await dialog.getByRole("button", { name: "Move" }).click();
  await expect.poll(() => writes(posted, "board_card_transition").length).toBe(1);
  expect(writes(posted, "board_card_transition")[0]!.body).toMatchObject({ to: "done", patch: { solution: "Rotated on staging-01 and -02." } });
  await expect(dialog).toHaveCount(0);
});

test("an answer goes out with its choice; a new question names its recipients", async ({ page }) => {
  const posted = await serve(page);
  await page.goto(`${BOARD}?card=3`);
  const card = sheet(page);
  const needs = card.getByRole("region", { name: "Waiting for you" });
  await expect(needs.getByText(/Rotating the staging keys restarts/)).toBeVisible();
  await expect(needs.getByText("Recommended: Rotate now")).toBeVisible();
  await needs.getByRole("button", { name: "Rotate now" }).click();
  await expect.poll(() => writes(posted, "question_reply").length).toBe(1);
  expect(writes(posted, "question_reply")[0]!.body).toMatchObject({ question_id: "q0000000-0000-4000-8000-000000000001", choice_id: "now" });

  await card.getByRole("button", { name: "Ask a question" }).click();
  await card.getByRole("button", { name: "Ask question" }).click();
  await expect(card.getByText("Choose who answers.")).toBeVisible();
  await card.getByRole("checkbox", { name: "Kasimir · agent" }).check();
  await card.locator("#ask-body").fill("Is the sandbox key pinned anywhere else?");
  await card.getByRole("button", { name: "Ask question" }).click();
  await expect.poll(() => writes(posted, "question_ask").length).toBe(1);
  expect(writes(posted, "question_ask")[0]!.body).toMatchObject({ card: "a0000000-0000-4000-8000-000000000003", recipient_ids: ["agent:2b8f4c71-9e05-4a6d-8c2e-5d1a7f3b9c22"], body: "Is the sandbox key pinned anywhere else?" });
});

test("a write whose answer is lost is sent once more with the same request id", async ({ page }) => {
  const posted = await serve(page);
  let aborted = false;
  await page.route("**/admin/board/op/participate/board_comment_add", async (route) => {
    if (!aborted) { aborted = true; return route.abort("connectionreset"); }
    return route.fallback();
  });
  const sent: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/board_comment_add")) sent.push(String((request.postDataJSON() as Record<string, unknown>).request_id)); });
  await page.goto(`${BOARD}?card=3`);
  const card = sheet(page);
  await card.getByLabel("Add a comment").fill("Sandbox first, then staging.");
  await card.getByRole("button", { name: "Comment", exact: true }).click();
  await expect.poll(() => writes(posted, "board_comment_add").length).toBe(1);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
});

test("the Questions page answers, and Mark read marks exactly the answers shown", async ({ page }) => {
  const posted = await serve(page);
  await page.goto("/admin/project-questions");
  await expect(page.getByRole("heading", { level: 1, name: "Questions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Waiting for your answer 1$/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^New answers 1$/ })).toBeVisible();
  // Reading the inbox marks nothing.
  expect(writes(posted, "inbox_mark_read")).toHaveLength(0);
  await page.getByRole("button", { name: "Mark answer read" }).click();
  await expect.poll(() => writes(posted, "inbox_mark_read").length).toBe(1);
  expect(writes(posted, "inbox_mark_read")[0]!.body).toMatchObject({ message_ids: ["n0000000-0000-4000-8000-000000000012"] });
  await expect(page.getByRole("link", { name: /#3 Rotate the staging signing keys/ })).toHaveAttribute("href", /\/admin\/projects\/fleet-console\/board\?card=3$/);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
});

test("the Board tab and the Projects rail carry the count that waits for you", async ({ page }) => {
  await serve(page);
  await page.goto(BOARD);
  await expect(page.getByRole("link", { name: /Board.*1 question waits for your answer/ })).toBeVisible();
  await expect(page.getByTestId("projects-nav-badge")).toHaveText("1");
});

test("a phone opens the list, one lane at a time on the board, and the sheet's actions", async ({ page }) => {
  await serve(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BOARD);
  await expect(page.getByRole("table", { name: "Cards by lane" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Board lanes" })).toHaveCount(0);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("radio", { name: "Board, one lane at a time" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("combobox", { name: "Lane" })).toBeVisible();
  await expect(page.locator('[data-lane="questions"] [data-card="3"]')).toBeVisible();
  // The card that asks stands under Questions, but it is still one of Coding's two.
  await pick(page, page.getByRole("combobox", { name: "Lane" }), /^Coding · 2$/);
  await expect(page.locator('[data-lane="coding"] [data-card="2"]')).toBeVisible();
  await expect(page.locator('[data-lane="coding"]')).toContainText("1 more in Questions");
});

test("320 px with 200 % text: the board, the list and the card sheet never scroll sideways", async ({ page }) => {
  await serve(page);
  await page.setViewportSize({ width: 320, height: 844 });
  for (const url of [BOARD, `${BOARD}?view=board`, `${BOARD}?card=3`, "/admin/project-questions"]) {
    await page.goto(url);
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    await expect(page.locator("h1")).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const main = document.querySelector("main");
      return main ? main.scrollWidth - main.clientWidth : 0;
    }), { message: `${url} scrolls sideways` }).toBeLessThanOrEqual(2);
    const dialog = page.getByRole("dialog");
    if (await dialog.count()) expect(await dialog.first().evaluate((el) => el.scrollWidth - el.clientWidth), `${url} sheet`).toBeLessThanOrEqual(2);
  }
});

test("Axe finds nothing on the board, the list and the card sheet", async ({ page }) => {
  await serve(page);
  for (const url of [BOARD, `${BOARD}?view=list`, `${BOARD}?card=3`]) {
    await page.goto(url);
    await expect(page.locator("h1")).toBeVisible();
    if (url.includes("card=")) await expect(sheet(page)).toBeVisible();
    else await expect(page.locator('[data-card="3"]').first()).toBeVisible();
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target).join(", ")}`), url).toEqual([]);
  }
});

test("an import preview and the import run as live steps, one per project", async ({ page }) => {
  const posted = await serve(page);
  await page.goto(BOARD);
  await page.getByRole("button", { name: "Board settings" }).click();
  const settings = page.getByRole("dialog", { name: "Board settings" });
  await settings.getByRole("button", { name: "Import from the previous board", exact: true }).click();
  await settings.getByRole("button", { name: "Preview" }).click();
  const steps = settings.getByRole("list", { name: "Preview progress" });
  await expect(steps.getByRole("listitem")).toHaveCount(1);
  await expect(steps).toContainText("Preview fleet-console");
  await expect(steps).toContainText("would create 3 cards, would update 1, 2 unchanged; 1 conflict to check");
  await expect(settings.getByText("Changed on both boards since the last import")).toBeVisible();
  // The preview is a read: no request id, on the manage route.
  const preview = posted.find((entry) => entry.op === "board_import_preview")!;
  expect([preview.tier, preview.body.request_id]).toEqual(["manage", undefined]);
  await settings.getByRole("button", { name: "Import", exact: true }).click();
  const run = settings.getByRole("list", { name: "Import progress" });
  await expect(run).toContainText("Import fleet-console");
  await expect(run).toContainText("created 3 cards, updated 1, 2 unchanged; 1 conflict to check");
  expect(posted.find((entry) => entry.op === "board_import_execute")!.body.request_id).toMatch(/^[A-Za-z0-9._:-]{8,64}$/);
});

test("an evidence board: a release asks for its parameters, and a rule missing the type takes it in the same move", async ({ page }) => {
  const data = boardData();
  (data.board_get as Record<string, unknown>).template = "evidence";
  const detail = { ...cardDetail(data, 3)!, card_type: null };
  detail.allowed_actions = [
    { to: "to_test", rule: "release", label: "Release to test", allowed: true, missing: [], advisories: [], reopens: false, correction: false,
      params: [{ key: "production_confirmed", required: true, description: "Live in production." }, { key: "release_version", required: true, description: "The version." }] },
    { to: "done", rule: "done", label: "Mark done", allowed: false, reopens: false, correction: false, advisories: [], params: [],
      missing: [{ field: "card_type", reason: "required", message: "The type is missing.", next_step: "Set card_type." }] },
  ];
  const posted = await serve(page, (op, body) => {
    if (op === "board_get") return data.board_get;
    if (op === "board_cards_get") return { cards: [detail] };
    if (op === "board_card_transition") return { result: detail, replayed: false, dry_run: false, request_id: String(body.request_id) };
    return undefined;
  });
  await page.goto(`${BOARD}?card=3`);
  const card = sheet(page);
  await expect(card.getByText("Version 1 of this card")).toBeVisible();
  await expect(card.getByText("Mark done is not possible yet: The type is missing.")).toBeVisible();
  await card.getByRole("button", { name: "Release to test" }).click();
  const dialog = page.getByRole("dialog", { name: /Release to test: #3/ });
  await expect(dialog.getByText("The change is live in production; a commit is not enough.")).toBeVisible();
  await dialog.getByRole("checkbox", { name: "Production confirmed" }).check();
  await dialog.getByLabel("Release version").fill("1.0.1");
  await dialog.getByRole("button", { name: "Release to test" }).click();
  await expect.poll(() => writes(posted, "board_card_transition").length).toBe(1);
  expect(writes(posted, "board_card_transition")[0]!.body).toMatchObject({ to: "to_test", params: { production_confirmed: true, release_version: "1.0.1" } });
  // The dialog fades out after the move; a scan taken mid-fade reads blended colours as a contrast failure.
  await expect(dialog).toBeHidden();
  // The page header's hairline follows the scroll position, not the clock, so it never ends.
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState !== "running"));
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((violation) => violation.id)).toEqual([]);
});

test("Axe finds nothing in the board's dialogs: settings, New card and the transition dialog", async ({ page }) => {
  await serve(page);
  const scan = async (what: string) => {
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target).join(", ")}`), what).toEqual([]);
  };
  await page.goto(BOARD);
  await page.getByRole("button", { name: "Board settings" }).click();
  const settings = page.getByRole("dialog", { name: "Board settings" });
  await expect(settings).toBeVisible();
  await scan("board settings");
  // Every row opens its own editor: the scan covers the fields too.
  for (const row of ["Title", "Labels", "Lease lifetime", "Exports", "Coding"]) await settings.getByRole("button", { name: row, exact: true }).click();
  await settings.getByRole("form", { name: "Lane Coding" }).getByRole("button", { name: /^More options/ }).click();
  await scan("board settings, editors open");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New card" }).click();
  await expect(page.getByRole("dialog", { name: "New card" })).toBeVisible();
  await scan("new card");
  await page.keyboard.press("Escape");
  await page.goto(`${BOARD}?card=3`);
  await sheet(page).getByRole("button", { name: "Move to…" }).click();
  await page.getByRole("menuitem", { name: "Correct lane…" }).click();
  await expect(page.getByRole("dialog", { name: /Correct the lane of #3/ })).toBeVisible();
  await scan("transition dialog");
});

test("a follow-up asks named people again in the same thread", async ({ page }) => {
  const posted = await serve(page);
  await page.goto("/admin/project-questions");
  const asked = page.getByRole("region", { name: /You asked/ }).first();
  await asked.getByRole("button", { name: "Actions for this question" }).click();
  await page.getByRole("menuitem", { name: "Follow up…" }).click();
  await asked.getByRole("checkbox", { name: "Kasimir" }).check();
  await asked.getByLabel("Follow-up").fill("Kasimir, does the runbook name the DNS owner?");
  await asked.getByRole("button", { name: "Send follow-up" }).click();
  await expect.poll(() => writes(posted, "question_followup").length).toBe(1);
  expect(writes(posted, "question_followup")[0]!.body).toMatchObject({ question_id: "q0000000-0000-4000-8000-000000000002", recipient_ids: ["agent:2b8f4c71-9e05-4a6d-8c2e-5d1a7f3b9c22"] });
});
