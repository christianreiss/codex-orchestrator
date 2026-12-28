/** Iris Chat with files, programs and documents beside the conversation. */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { CHAT_ID, FILES, STATUS, answerMessage, chatServer, conversation, documentOf, refOf, sse, userMessage } from "./chat-fixtures";
import type { ChatDocument, ConversationDetail, Part } from "../src/lib/api/chat";

const PLAN = documentOf("plan", "markdown", "Backup plan", ["# Plan\n\nBack up nightly.", "# Plan\n\nBack up **every night** at three."]);
const APP = documentOf("app", "html", "Cost calculator", ["<h1>Calculator</h1><script>parent.document.title='owned'</script>"]);
const SCRIPT = documentOf("code", "code", "cleanup.py", ["print('hello')"]);
const run = (id: string, state: "ok" | "failed" | "running", output: string | null = "3 files\n"): Part => ({ type: "code", id, language: "python", code: "import os\nprint(len(os.listdir()), 'files')", output, state });
const detail = (parts: Part[], documents: ChatDocument[] = [PLAN], extra: Partial<ConversationDetail> = {}): ConversationDetail => ({
  conversation: conversation(CHAT_ID, "Numbers"), run: null, documents: documents.map(refOf),
  messages: [userMessage("m1", null, "Make me a report.", { files: [FILES[1]!.ref] }), answerMessage("m2", "m1", parts)], ...extra,
});
const ALL: Part[] = [
  run("c1", "ok"), run("c2", "failed", "Traceback: boom\n"), ...FILES.map((f): Part => ({ type: "file", file: f.ref })),
  { type: "text", text: "Here is the report." }, { type: "document", document: refOf(PLAN) },
];
const open = async (page: Page, parts: Part[] = ALL, documents: ChatDocument[] = [PLAN]) => {
  const server = await chatServer(page, { details: { [CHAT_ID]: detail(parts, documents) }, documents });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  return server;
};
const panel = (page: Page, title = "Backup plan") => page.getByRole("region", { name: title, exact: true });
const card = (page: Page, title = "Backup plan") => page.getByRole("button", { name: new RegExp(`^${title} .*version \\d`) });
const preview = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test("folds programs that ran in a row and opens to code and output", async ({ page }) => {
  await open(page);
  const line = page.getByRole("button", { name: "Ran 2 programs: 1 failed" });
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await line.click();
  await page.getByRole("button", { name: "2. Ran a program: failed" }).click();
  await expect(page.getByRole("region", { name: "Code" })).toContainText("os.listdir");
  await expect(page.getByRole("region", { name: "Code" }).locator(".hljs-keyword").first()).toHaveText("import");
  await expect(page.getByRole("region", { name: "Output" })).toContainText("Traceback: boom");
});

test("shows a chart in the answer, cards for the rest, and a preview of each kind", async ({ page }) => {
  await open(page);
  const answer = page.getByRole("article", { name: "Answer" });
  await expect(answer.getByRole("img", { name: "traffic.png" })).toBeVisible();
  await expect(answer.getByRole("link", { name: "Download all" })).toHaveAttribute("href", `/admin/chat/conversations/${CHAT_ID}/files.zip?message=m2`);
  await expect(answer.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("href", "/admin/chat/files/report");

  await answer.getByRole("button", { name: /costs\.xlsx/ }).click();
  const sheet = preview(page, "costs.xlsx");
  await expect(sheet.getByRole("columnheader", { name: "Cost" })).toBeVisible();
  await sheet.getByRole("region", { name: "Sheet 2025" }).evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(sheet.getByRole("columnheader", { name: "Cost" })).toBeInViewport();
  await sheet.getByRole("button", { name: "Notes" }).click();
  await expect(sheet.getByRole("cell", { name: "Prices without tax" })).toBeVisible();
  await expect(sheet.getByRole("link", { name: "Download" })).toHaveAttribute("download", "costs.xlsx");
  await page.keyboard.press("Escape");

  await answer.getByRole("button", { name: /report\.pdf/ }).click();
  const pages = preview(page, "report.pdf").getByRole("img");
  await expect(pages).toHaveCount(12);
  await expect(pages.first()).toHaveAttribute("loading", "lazy");
  await expect(pages.last()).toHaveAttribute("src", "/admin/chat/files/report/pages/12");
  await page.keyboard.press("Escape");

  await answer.getByRole("button", { name: /cleanup\.py/ }).click();
  await expect(preview(page, "cleanup.py").locator(".hljs-keyword").first()).toHaveText("import");
  await page.keyboard.press("Escape");
  await answer.getByRole("button", { name: /firmware\.bin/ }).click();
  await expect(preview(page, "firmware.bin")).toContainText("There is no preview for this file.");
  await page.keyboard.press("Escape");

  // What the user attached opens the same preview.
  await page.getByRole("article", { name: "You" }).getByRole("button", { name: /costs\.xlsx/ }).click();
  await expect(preview(page, "costs.xlsx")).toBeVisible();
});

test("takes several files of any type at once", async ({ page }) => {
  await chatServer(page, { status: { ...STATUS, limits: { ...STATUS.limits, accept: ["*/*"] } } });
  await page.goto("/admin/chat");
  await expect(page.getByTestId("chat-files")).toHaveAttribute("multiple", "");
  await page.getByTestId("chat-files").setInputFiles([
    { name: "data.parquet", mimeType: "", buffer: Buffer.from("PAR1") },
    { name: "photo.png", mimeType: "image/png", buffer: Buffer.from("png") },
  ]);
  const list = page.getByRole("list", { name: "Attached files" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list).toContainText("10 B");
});

test("opens a new document by itself once, and leaves it closed", async ({ page }) => {
  const running = detail([], [], { run: { id: "m2", message_id: "m2", status: "running", started_at: new Date().toISOString() } });
  running.messages[1] = { ...running.messages[1]!, status: "running" };
  const server = await chatServer(page, { details: { [CHAT_ID]: running }, documents: [PLAN] });
  const part = { part: 0, value: { type: "document", document: refOf(PLAN) } };
  await server.feed(sse([[1, "part", part]]));
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(panel(page)).toContainText("every night");
  await panel(page).getByRole("button", { name: "Close the document" }).click();
  await server.feed(sse([[2, "part", part], [3, "delta", { part: 1, type: "text", text: "Done." }]]));
  await expect(page.getByText("Done.")).toBeVisible();
  await expect(panel(page)).toBeHidden();
  await card(page).click();
  await expect(panel(page)).toBeVisible();
});

test("switches between preview and source and versions, restores and downloads", async ({ page }) => {
  const server = await open(page);
  await card(page).click();
  await expect(panel(page).locator("strong")).toHaveText("every night");
  await panel(page).getByRole("button", { name: "Source" }).click();
  await expect(panel(page).getByRole("region", { name: "Source" })).toContainText("**every night**");
  await panel(page).getByRole("button", { name: "Download" }).click();
  await expect(page.getByRole("menuitem", { name: "Word" })).toHaveAttribute("href", "/admin/chat/documents/plan/download?version=2&format=docx");
  await page.keyboard.press("Escape");
  await panel(page).getByRole("combobox", { name: "Version" }).click();
  await page.getByRole("option", { name: /^Version 1/ }).click();
  await expect(panel(page)).toContainText("This is an older version.");
  await panel(page).getByRole("button", { name: "Restore", exact: true }).click();
  await expect(panel(page)).not.toContainText("This is an older version.");
  expect(server.calls.at(-1)).toMatchObject({ method: "PUT", path: "/documents/plan", body: { base_version: 2 } });
  expect(server.documents.plan!.contents).toHaveLength(3);
});

test("edits and saves, and keeps the text when somebody else was first", async ({ page }) => {
  const server = await open(page);
  await card(page).click();
  await panel(page).getByRole("button", { name: "Edit" }).click();
  const source = panel(page).getByRole("textbox", { name: "Source of the document" });
  await source.fill("# Mine");
  await panel(page).getByRole("button", { name: "Save changes" }).click();
  await expect(panel(page).getByRole("heading", { name: "Mine" })).toBeVisible();
  expect(server.calls.at(-1)).toMatchObject({ body: { base_version: 2, content: "# Mine" } });

  await panel(page).getByRole("button", { name: "Edit" }).click();
  await source.fill("# Mine again");
  server.documents.plan!.contents.push("# Theirs");
  server.documents.plan!.doc = { ...server.documents.plan!.doc, versions: [...server.documents.plan!.doc.versions, { version: 4, by: "assistant", created_at: new Date().toISOString() }] };
  await panel(page).getByRole("button", { name: "Save changes" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("Your text is still here");
  await expect(source).toHaveValue("# Mine again");
  await panel(page).getByRole("button", { name: "Close the document" }).click();
  await page.getByRole("dialog", { name: "Discard your changes to this document?" }).getByRole("button", { name: "Keep editing" }).click();
  await panel(page).getByRole("button", { name: "Load the new version" }).click();
  await expect(panel(page).getByRole("heading", { name: "Theirs" })).toBeVisible();
});

test("runs a page a model wrote only inside a sandboxed frame", async ({ page }) => {
  await open(page, [{ type: "document", document: refOf(APP) }], [APP]);
  await card(page, "Cost calculator").click();
  const frame = panel(page, "Cost calculator").locator("iframe");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(frame).toHaveAttribute("src", "/admin/chat/documents/app/view?version=1");
  expect(await frame.evaluate((el) => [...el.attributes].map((a) => a.name).filter((n) => n.startsWith("allow") || n === "srcdoc"))).toEqual([]);
  await expect(frame.contentFrame().getByRole("heading", { name: "Preview runs" })).toBeVisible();
  // The document's HTML is shown as text, never put into the console's page.
  await panel(page, "Cost calculator").getByRole("button", { name: "Source" }).click();
  await expect(panel(page, "Cost calculator").getByRole("region", { name: "Source" })).toContainText("<h1>Calculator</h1>");
  await expect(page.getByRole("heading", { name: "Calculator", exact: true })).toHaveCount(0);
  await expect(page).not.toHaveTitle("owned");
});

test("starts an untrusted preview only after a click", async ({ page }) => {
  await open(page, [{ type: "document", document: refOf(APP) }], [{ ...APP, trusted: false }]);
  await card(page, "Cost calculator").click();
  await expect(panel(page, "Cost calculator")).toContainText("starts only when you do it");
  await expect(page.locator("iframe")).toHaveCount(0);
  await page.getByRole("button", { name: "Start preview" }).click();
  await expect(page.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
});

test("lists documents and files from the header, and remembers the panel's width", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await open(page, ALL, [PLAN, SCRIPT]);
  await page.getByRole("button", { name: "Documents and files" }).click();
  const sheet = page.getByRole("dialog", { name: "Documents and files" });
  await expect(sheet.getByRole("button", { name: /^Backup plan/ })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /firmware\.bin/ })).toBeVisible();
  await sheet.getByRole("button", { name: /^cleanup\.py Code/ }).click();
  const code = panel(page, "cleanup.py");
  await expect(code.getByRole("region", { name: "Source" })).toContainText("print('hello')");
  const handle = page.getByRole("separator", { name: "Width of the document" });
  const width = async () => Math.round((await code.boundingBox())!.width);
  const before = await width();
  await handle.focus();
  await handle.press("ArrowLeft");
  await expect.poll(width).toBe(before + 32);
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(width).toBeLessThan(before);
  const dragged = await width();
  await page.reload();
  await page.getByRole("button", { name: /^Backup plan Document/ }).click();
  await expect.poll(async () => Math.round((await panel(page).boundingBox())!.width)).toBe(dragged);
});

test("covers the page on a phone and gives it back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await card(page).click();
  const box = (await panel(page).boundingBox())!;
  expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, 390, 844]);
  await expect(panel(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(card(page)).toBeFocused();
  await page.getByRole("button", { name: /report\.pdf/ }).first().click();
  const full = (await preview(page, "report.pdf").boundingBox())!;
  expect([full.width, full.height]).toEqual([390, 844]);
});

const REPORT = documentOf("report", "markdown", "Heat pumps", ["# Heat pumps\n\nThey work in old houses [\\[1\\]](<https://example.org/study>).\n\n## Sources\n\n- **1** [A study](<https://example.org/study>)"]);
const research = (state: "planning" | "searching" | "writing" | "done", sources = 0): Part => ({
  type: "research", id: "r1", title: "Heat pumps in old houses", state, sources,
  questions: state === "planning" ? [] : [
    { question: "Do they work with old radiators?", state: state === "searching" ? "running" : "done", pages: 9, findings: 4 },
    { question: "What do they cost?", state: state === "searching" ? "waiting" : "done", pages: state === "searching" ? 0 : 5, findings: state === "searching" ? 0 : 3 },
  ],
});

test("researches: a switch for one message, progress, and the report beside the chat", async ({ page }) => {
  const server = await chatServer(page, { details: {}, documents: [REPORT] });
  await page.goto("/admin/chat");
  const toggle = page.getByRole("button", { name: "Research", exact: true });
  const search = page.getByRole("button", { name: "Web search" });
  await search.click();
  await expect(search).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(search).toHaveAttribute("aria-pressed", "true");
  await expect(search).toHaveAttribute("aria-disabled", "true");
  const field = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(field).toHaveAttribute("placeholder", "Takes several minutes and ends with a report and its sources.");
  await field.fill("Do heat pumps work in old houses?");
  await field.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => server.calls.find((c) => c.path.endsWith("/messages"))?.body).toMatchObject({ mode: "research", web_search: true });

  await server.feed(sse([[1, "part", { part: 0, value: research("searching") }]]));
  const progress = page.getByRole("region", { name: "Research: Heat pumps in old houses" });
  await expect(progress).toContainText("Searching, 9 pages read");
  await expect(progress).toContainText("It goes on when you close this page.");
  await expect(progress.getByRole("listitem")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();

  await server.feed(sse([[2, "part", { part: 0, value: research("writing") }]]));
  await expect(progress).toContainText("Writing the report");
  await server.feed(sse([[3, "done", { message: answerMessage("a-1", "u-1", [research("done", 1), { type: "text", text: "Mostly yes." }, { type: "document", document: refOf(REPORT) }]) }]]));
  await expect(progress).toContainText("Done, 1 source");
  await expect(progress.getByRole("listitem")).toHaveCount(0);
  const report = panel(page, "Heat pumps");
  const cite = report.locator("sup.chat-cite a");
  await expect(cite).toHaveText("[1]");
  await expect(cite).toHaveAttribute("title", "https://example.org/study");

  // Another answer to a researched question is a research again.
  await report.getByRole("button", { name: "Close the document" }).click();
  await page.getByRole("article", { name: "Answer" }).getByRole("button", { name: "Retry" }).click();
  await page.getByRole("menuitem", { name: "Retry", exact: true }).click();
  await expect.poll(() => server.calls.at(-1)?.body).toMatchObject({ mode: "research" });
});

for (const [colorScheme, width] of [["light", 1440], ["dark", 390]] as const) {
  test(`a research has no axe violations ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await open(page, [research("done", 1), { type: "text", text: "Mostly yes." }, { type: "document", document: refOf(REPORT) }], [REPORT]);
    await page.getByRole("button", { name: /Done, 1 source/ }).click();
    const check = async (name: string) => {
      const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), name).toEqual([]);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    };
    await check("research");
    await card(page, "Heat pumps").click();
    await expect(panel(page, "Heat pumps").locator("sup")).toBeVisible();
    await check("report");
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [1440, 390]) {
    test(`files and documents have no axe violations ${colorScheme} ${width}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await open(page, ALL, [PLAN]);
      const check = async (name: string) => {
        const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        expect(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), name).toEqual([]);
        await page.screenshot({ path: info.outputPath(`${name}.png`) });
      };
      await page.getByRole("button", { name: "Ran 2 programs: 1 failed" }).click();
      await page.getByRole("button", { name: "1. Ran a program" }).click();
      await page.getByTestId("chat-scroll").evaluate((el) => { el.scrollTop = 0; });
      await check("answer");
      await page.getByRole("button", { name: /costs\.xlsx/ }).first().click();
      await expect(page.getByRole("columnheader", { name: "Cost" })).toBeVisible();
      await check("table");
      await page.keyboard.press("Escape");
      await card(page).click();
      await expect(panel(page)).toContainText("every night");
      await check("document");
      await panel(page).getByRole("button", { name: "Edit" }).click();
      await check("editing");
    });
  }
}
