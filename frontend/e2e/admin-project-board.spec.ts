import { expect, test, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { LEAVE, answerDraft, installFixtures, pick } from "./admin-fixtures";
import { boardData, boardFixture, cardDetail } from "./board-fixture";
import { installOwnerUpdates } from "./owner-stream";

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
  // A disconnected holder's hold ends: plain words, never a warning.
  const held = page.locator('[data-lane="coding"] [data-card="2"]');
  await expect(held).toContainText("Vivien");
  await expect(held).toContainText(/Hold ends \d/);
  await expect(page.locator('[data-lane="coding"]')).toContainText("2 cards, limit 1");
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
  await card.getByRole("button", { name: "Edit Goal" }).click();
  await card.getByRole("textbox", { name: "Goal" }).fill("New keys everywhere; old keys revoked.");
  await card.getByRole("button", { name: "Save card" }).click();
  await expect(card.getByText(/Changed by Vivien at/)).toBeVisible();
  const first = writes(posted, "board_card_update");
  // The refused try is answered by the route above, not recorded; keep mine and save again.
  expect(first).toHaveLength(0);
  await card.getByRole("button", { name: "Keep mine" }).click();
  await expect(card.getByRole("textbox", { name: "Goal" })).toHaveValue("New keys everywhere; old keys revoked.");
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
  await expect(dialog.getByRole("textbox", { name: "Solution" })).toHaveAccessibleDescription(/Solution is missing\. Say what was done\./);
  await dialog.getByRole("textbox", { name: "Solution" }).fill("Rotated on staging-01 and -02.");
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
  await expect(needs.getByRole("button", { name: "Rotate now recommended", exact: true })).toBeVisible();
  await expect(needs.getByText("Nothing in staging depends on the old key after the sandbox.", { exact: true })).toBeVisible();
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

test("words that were put away again do not go out with a choice", async ({ page }) => {
  const posted = await serve(page);
  await page.goto(`${BOARD}?card=3`);
  const needs = sheet(page).getByRole("region", { name: "Waiting for you" });
  await needs.getByRole("button", { name: "Answer in words" }).click();
  await needs.getByRole("textbox", { name: "Your answer" }).fill("Not sure yet.");
  await needs.getByRole("button", { name: "Cancel" }).click();
  await needs.getByRole("button", { name: "Rotate now" }).click();
  await expect.poll(() => writes(posted, "question_reply").length).toBe(1);
  expect(writes(posted, "question_reply")[0]!.body).toMatchObject({ choice_id: "now" });
  expect(writes(posted, "question_reply")[0]!.body).not.toHaveProperty("body");
});

test("what is typed in a card asks before it goes: a link to another card, Back and Escape", async ({ page }) => {
  await serve(page);
  await page.goto(BOARD);
  await page.locator('[data-card="4"]').getByRole("link").click();
  const runbook = page.getByRole("dialog", { name: "Document the cutover runbook" });
  await runbook.getByRole("button", { name: "Edit title" }).click();
  const title = runbook.getByLabel("Title");
  await title.fill("Write the cutover runbook");
  await runbook.getByRole("link", { name: "#3", exact: true }).click();
  await answerDraft(page, LEAVE, "Keep editing");
  await expect(title).toHaveValue("Write the cutover runbook");
  await page.evaluate(() => history.back());
  await answerDraft(page, LEAVE, "Keep editing");
  await expect(page).toHaveURL(/card=4/);
  await expect(title).toHaveValue("Write the cutover runbook");
  await runbook.getByRole("link", { name: "#3", exact: true }).click();
  await answerDraft(page, LEAVE, "Discard");
  // A comment nobody sent is unsaved text too, and it stays with its card.
  const keys = sheet(page), comment = keys.getByLabel("Add a comment");
  await comment.fill("Sandbox first.");
  await page.keyboard.press("Escape");
  await answerDraft(page, LEAVE, "Keep editing");
  await expect(comment).toHaveValue("Sandbox first.");
  await page.keyboard.press("Escape");
  await answerDraft(page, LEAVE, "Discard");
  await expect(keys).toBeHidden();
  await page.locator('[data-card="3"]').getByRole("link").click();
  await expect(comment).toHaveValue("");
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
  // The line under a title says who holds the card.
  await expect(page.locator('[data-card="2"]').getByText("Vivien", { exact: true }).first()).toBeVisible();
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

test("a lane keeps what is typed while another row is open, and an export downloads from the address the server gave", async ({ page }) => {
  const posted = await serve(page, (op) => (op === "board_exports_list" ? { exports: [{ id: "x1", scope: "project", project: { id: 1, slug: "fleet-console" }, counts: { cards: 5 }, size_bytes: 2048, sha256: "ab", created_by_id: "admin:1", created_at: "2026-12-15T09:00:00.000Z", expires_at: "2026-12-22T09:00:00.000Z", download: "/admin/board/exports/x1/download" }] } : undefined));
  await page.goto(BOARD);
  await page.getByRole("button", { name: "Board settings" }).click();
  const settings = page.getByRole("dialog", { name: "Board settings" });
  const row = (name: string) => settings.getByRole("button", { name, exact: true });
  const lane = settings.getByRole("form", { name: "Lane Coding" });
  await row("Coding").click();
  await lane.getByLabel("Title").fill("Building");
  await row("Review").click();
  await expect(lane).toHaveCount(0);
  await expect(settings.locator("[data-row]").filter({ has: page.getByRole("button", { name: "Coding", exact: true }) })).toContainText("Unsaved changes");
  await row("Coding").click();
  await expect(lane.getByLabel("Title")).toHaveValue("Building");
  await lane.getByRole("button", { name: "Save lane" }).click();
  await expect.poll(() => writes(posted, "board_column_upsert").length).toBe(1);
  expect(writes(posted, "board_column_upsert")[0]!.body).toMatchObject({ column: "coding", title: "Building" });
  await row("Exports").click();
  await expect(settings.getByRole("link", { name: "Download export" })).toHaveAttribute("href", "/admin/board/exports/x1/download");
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

test("a card that changes while its move dialog is open takes nothing typed away and is never written over", async ({ page }) => {
  const data = boardData();
  (data.board_get as Record<string, unknown>).template = "evidence";
  const detail: Record<string, unknown> = {
    ...cardDetail(data, 3)!,
    allowed_actions: [{ to: "to_test", rule: "release", label: "Release to test", allowed: true, missing: [], advisories: [], reopens: false, correction: false, params: [{ key: "release_version", required: true, description: "The version." }] }],
  };
  const posted = await serve(page, (op) => (op === "board_get" ? data.board_get : op === "board_cards_get" ? { cards: [detail] } : undefined));
  await refuse(page, "board_card_transition", 409, {
    code: "version_conflict", message: "The card changed since it was read.",
    details: { current_revision: 5, expected_revision: 4, updated_at: "2026-12-15T09:02:00.000Z", updated_by: "agent:7d3e9a50-2f61-4d8c-9a3b-0c1f5e7a2b11" },
  });
  const emit = await installOwnerUpdates(page);
  await page.goto(`${BOARD}?card=3`);
  await sheet(page).getByRole("button", { name: "Release to test" }).click();
  const dialog = page.getByRole("dialog", { name: /Release to test: #3/ });
  await dialog.getByLabel("Release version").fill("1.0.1");
  Object.assign(detail, { title: "Rotate every signing key", revision: 5 });
  await emit("project.changed", { slug: "fleet-console" });
  await expect(dialog.getByText("Rotate every signing key")).toBeVisible();
  await expect(dialog.getByLabel("Release version")).toHaveValue("1.0.1");
  const first = page.waitForRequest((request) => request.url().endsWith("/board_card_transition"));
  await dialog.getByRole("button", { name: "Release to test" }).click();
  expect((await first).postDataJSON()).toMatchObject({ expected_revision: 4 });
  await expect(dialog.getByText("Vivien changed this card meanwhile. Look at it first, or send this again.")).toBeVisible();
  await dialog.getByRole("button", { name: "Release to test" }).click();
  await expect.poll(() => writes(posted, "board_card_transition").length).toBe(1);
  expect(writes(posted, "board_card_transition")[0]!.body).toMatchObject({ expected_revision: 5, params: { release_version: "1.0.1" } });
});

test("a card's history keeps the older entries that were loaded when something new happens", async ({ page }) => {
  const event = (id: number) => ({ id, seq: id, type: `event.${id}`, card_id: "c3", card_number: 3, card_revision: id, actor_id: "system", channel: null, created_at: "2026-12-15T09:00:00.000Z", data: {} });
  const detail = { ...cardDetail(boardData(), 3)!, history: { events: [event(3), event(2)], next_cursor: "older" as string | null } };
  await serve(page, (op, body) => (op === "board_cards_get" ? { cards: [body.history_cursor ? { ...detail, history: { events: [event(1)], next_cursor: null } } : detail] } : undefined));
  const emit = await installOwnerUpdates(page);
  await page.goto(`${BOARD}?card=3`);
  await sheet(page).getByRole("button", { name: /^History/ }).click();
  await sheet(page).getByRole("button", { name: "Load older" }).click();
  const lines = sheet(page).getByRole("listitem").filter({ hasText: /event\.\d/ });
  await expect(lines).toHaveText([/event\.3/, /event\.2/, /event\.1/]);
  // The card's own page holds two events: the third pushes one of them off it.
  detail.history = { events: [event(4), event(3)], next_cursor: "older" };
  await emit("project.changed", { slug: "fleet-console" });
  await expect(lines).toHaveText([/event\.4/, /event\.3/, /event\.2/, /event\.1/]);
});

test("who only takes part lifts and moves what the board's rules let them, and is offered nothing else", async ({ page }) => {
  const data = boardData();
  const participant = { authenticated: true, enforced: true, user: { id: 3, name: "Tester", username: "tester", access_level: "trusted" }, roles: ["trusted"], capabilities: ["admin.read", "projects.read", "projects.participate"] };
  // A free board: managers and agents move cards, whoever takes part answers and comments.
  let transitions: Record<string, unknown>[] = [{ rule: "move", from: "*", to: "*", roles: ["manage", "agent"] }];
  const detail: Record<string, unknown> = { ...cardDetail(data, 3)!, allowed_actions: [] };
  await serve(page, (op) => (op === "board_rules" ? { transitions } : op === "board_cards_get" ? { cards: [detail] } : undefined));
  await page.route("**/admin/auth/status", (route) => route.fulfill({ json: participant }));
  const tile = page.locator('[data-card="3"]');
  const read = page.waitForResponse((response) => response.url().endsWith("/board_rules"));
  await page.goto(BOARD);
  await read;
  await expect(tile).toBeVisible();
  await expect(page.locator("[data-card][draggable=true]")).toHaveCount(0);
  await tile.getByRole("link").click();
  await expect(sheet(page).getByRole("region", { name: "Next step" })).toHaveCount(0);

  // Rules that name them for one lane: its cards can be lifted, the others stay where they are.
  transitions = [{ rule: "start", from: ["backlog"], to: "coding", roles: ["manage", "agent"] }, { rule: "accept", from: ["coding"], to: "done", roles: ["manage", "agent", "participate"] }];
  detail.allowed_actions = [{ to: "done", rule: "accept", label: "Accept", allowed: true, missing: [], advisories: [], params: [], reopens: false, correction: false }];
  await page.goto(BOARD);
  await expect(tile).toHaveAttribute("draggable", "true");
  await expect(page.locator('[data-lane="backlog"] [data-card][draggable=true]')).toHaveCount(0);
  await tile.getByRole("link").click();
  await expect(sheet(page).getByRole("button", { name: "Accept", exact: true })).toBeVisible();
  await expect(sheet(page).getByRole("button", { name: "Move to…" })).toHaveCount(0);
});

test("Axe finds nothing in the board's dialogs: settings, New card and the transition dialog", async ({ page }) => {
  // The server names the lanes a manager may correct a card into; a free board has none.
  const action = { missing: [], advisories: [], reopens: false, allowed: true };
  const detail = { ...cardDetail(boardData(), 3)!, allowed_actions: [
    { ...action, to: "review", rule: "move", label: "Move", params: [], correction: false },
    { ...action, to: "done", rule: "correction", label: "Correction to Done", params: [{ key: "reason", required: true, description: "Why the card is corrected." }], correction: true },
  ] };
  await serve(page, (op) => (op === "board_cards_get" ? { cards: [detail] } : undefined));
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
  // Two were asked: one line says who is still missing, and opens to who has answered.
  await asked.getByRole("button", { name: /^Waiting for Kasimir/ }).click();
  await expect(asked.getByRole("list", { name: "Who was asked" }).getByRole("listitem")).toHaveText(["Vivien · Answered", "Kasimir · Pending"]);
  await asked.getByRole("button", { name: "Actions for this question" }).click();
  await page.getByRole("menuitem", { name: "Follow up…" }).click();
  await asked.getByRole("checkbox", { name: "Kasimir" }).check();
  await asked.getByLabel("Follow-up").fill("Kasimir, does the runbook name the DNS owner?");
  await asked.getByRole("button", { name: "Send follow-up" }).click();
  await expect.poll(() => writes(posted, "question_followup").length).toBe(1);
  expect(writes(posted, "question_followup")[0]!.body).toMatchObject({ question_id: "q0000000-0000-4000-8000-000000000002", recipient_ids: ["agent:2b8f4c71-9e05-4a6d-8c2e-5d1a7f3b9c22"] });
});
