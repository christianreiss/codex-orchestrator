/** Iris Chat and agents: what arrives by itself, the cards that ask before acting, waiting and unread. */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { CHAT_ID, OTHER_ID, action, agentMessage, answerMessage, chatServer, conversation, sse, userMessage } from "./chat-fixtures";
import { installOwnerUpdates } from "./owner-stream";
import type { ConversationDetail, Message } from "../src/lib/api/chat";

const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const answers = (page: Page) => page.getByRole("article", { name: "Answer" });
const fromSabina = (page: Page) => page.getByRole("article", { name: "Message from Sabina" });
const asked = (extra: Partial<ConversationDetail["conversation"]> = {}, more: Message[] = []): ConversationDetail => ({
  conversation: conversation(CHAT_ID, "How is web01 doing?", extra),
  messages: [userMessage("m1", null, "Ask Sabina how web01 is doing."), answerMessage("m2", "m1", [{ type: "text", text: "I asked her." }]), ...more],
  run: null,
  documents: [],
});
const LONG = `The disk is fine.\n\n${"Nothing unusual in the journal for that unit.\n".repeat(60)}\nLast line of the report.`;
const proposal = (extra = {}): ConversationDetail => ({
  conversation: conversation(CHAT_ID, "Fix the backup"),
  messages: [userMessage("m1", null, "Have Sabina look at it."), answerMessage("m2", "m1", [{ type: "text", text: "Shall I?" }, { type: "action", action: action(extra) }])],
  run: null,
  documents: [],
});
const card = (page: Page) => page.getByRole("region", { name: "Give Sabina a task" });

async function setVisible(page: Page, visible: boolean) {
  await page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible ? "visible" : "hidden");
}

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test("shows an agent's answer as it arrives and follows the automatic answer, keeping the draft", async ({ page }) => {
  const update = await installOwnerUpdates(page);
  const server = await chatServer(page, { details: { [CHAT_ID]: asked({ waiting_for: ["Sabina"] }) } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(page.getByText("Waiting for Sabina. The answer appears here by itself.")).toBeVisible();
  await field(page).fill("meanwhile");
  server.details[CHAT_ID] = asked({ unread: true }, [agentMessage("m3", "m2", LONG), answerMessage("m4", "m3", [], { status: "running" })]);
  server.details[CHAT_ID].run = { id: "m4", message_id: "m4", status: "running", started_at: new Date().toISOString() };
  await update("chat.changed", { conversation_id: CHAT_ID, user_id: 1 });
  await expect(fromSabina(page)).toContainText("Sabina answered");
  await expect(fromSabina(page)).not.toContainText("Last line of the report.");
  await fromSabina(page).getByRole("button", { name: "Show all" }).click();
  await expect(fromSabina(page)).toContainText("Last line of the report.");
  await expect(page.getByText("Waiting for Sabina.")).toBeHidden();
  await server.feed(sse([[1, "delta", { part: 0, type: "text", text: "web01 is healthy." }]]));
  await expect(answers(page).last()).toContainText("web01 is healthy.");
  await expect(field(page)).toHaveValue("meanwhile");
  await expect.poll(() => server.calls.filter((c) => c.path === `/conversations/${CHAT_ID}/seen`).length).toBe(1);
});

test("names what kind of thing an agent wrote, also as the first message", async ({ page }) => {
  await chatServer(page, { details: { [CHAT_ID]: { conversation: conversation(CHAT_ID, "From Sabina"), run: null, messages: [
    agentMessage("a1", null, "The nightly run is red.", { kind: "message" }),
    agentMessage("a2", "a1", "Halfway.", { kind: "progress" }),
    agentMessage("a3", "a2", "Fixed.", { kind: "result", status: "succeeded" }),
    agentMessage("a4", "a3", "No access.", { kind: "result", status: "failed" }),
  ] } } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  for (const [index, words] of ["Sabina wrote to you", "Sabina progress", "Sabina finished the task", "Sabina could not do it"].entries())
    await expect(fromSabina(page).nth(index)).toContainText(words);
});

test("approves a card once, and it stays decided after a reload", async ({ page }) => {
  const server = await chatServer(page, { details: { [CHAT_ID]: proposal() } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(card(page)).toContainText("web01.example.org");
  await expect(card(page)).toContainText("report the cause");
  await expect(card(page).getByRole("button", { name: "Send task" })).not.toBeFocused();
  await field(page).press("Enter");
  await card(page).getByRole("button", { name: "Send task" }).dblclick();
  await expect(card(page)).toContainText("Done.");
  await expect(card(page)).toContainText("Sabina has the task.");
  await expect(card(page).getByRole("button", { name: "Decline" })).toBeHidden();
  expect(server.calls.filter((c) => c.path === "/actions/act-1/decision").map((c) => c.body)).toEqual([{ approve: true }]);
  await page.reload();
  await expect(card(page)).toContainText("Done.");
});

test("declines a card", async ({ page }) => {
  await chatServer(page, { details: { [CHAT_ID]: proposal() } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await card(page).getByRole("button", { name: "Decline" }).click();
  await expect(card(page)).toContainText("You declined. Nothing was sent.");
});

test("says why a card did not work", async ({ page }) => {
  const server = await chatServer(page, { details: { [CHAT_ID]: proposal() } });
  server.outcome = "failed";
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await card(page).getByRole("button", { name: "Send task" }).click();
  await expect(card(page)).toContainText("It did not work.");
  await expect(card(page)).toContainText("Sabina is not running any more.");
});

test("shows what another tab decided, and lets a card be decided while the answer is written", async ({ page }) => {
  const update = await installOwnerUpdates(page);
  const running = proposal();
  running.messages[1] = { ...running.messages[1], status: "running", parts: [] };
  running.run = { id: "m2", message_id: "m2", status: "running", started_at: new Date().toISOString() };
  const server = await chatServer(page, { details: { [CHAT_ID]: running } });
  await server.feed(sse([[1, "part", { part: 0, value: { type: "action", action: action() } }]]));
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(card(page).getByRole("button", { name: "Send task" })).toBeEnabled();
  // Decided elsewhere: the stored message says so, the stream still says pending.
  server.details[CHAT_ID].messages[1].parts = [{ type: "action", action: action({ state: "declined" }) }];
  await update("chat.changed", { conversation_id: CHAT_ID, user_id: 1 });
  await expect(card(page)).toContainText("You declined.");
});

test("marks unread, counts it in the title and marks it seen only when looked at", async ({ page }) => {
  const update = await installOwnerUpdates(page);
  const other: ConversationDetail = { conversation: conversation(OTHER_ID, "Disk space", { unread: true }), messages: [agentMessage("o1", null, "Full.")], run: null, documents: [] };
  const server = await chatServer(page, { details: { [CHAT_ID]: asked(), [OTHER_ID]: other } });
  const seen = (id: string) => server.calls.filter((c) => c.path === `/conversations/${id}/seen`).length;
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(page.getByRole("link", { name: "Disk space , unread" })).toBeVisible();
  await expect(page).toHaveTitle("(1) How is web01 doing? · Iris");
  await page.getByRole("link", { name: /Disk space/ }).click();
  await expect.poll(() => seen(OTHER_ID)).toBe(1);
  await expect(page).toHaveTitle("Disk space · Iris");
  await expect(page.locator("[data-unread]")).toHaveCount(0);

  await setVisible(page, false);
  server.details[OTHER_ID].conversation.unread = true;
  await update("chat.changed", { conversation_id: OTHER_ID, user_id: 1 });
  await expect(page).toHaveTitle("(1) Disk space · Iris");
  expect(seen(OTHER_ID)).toBe(1);
  await setVisible(page, true);
  await expect.poll(() => seen(OTHER_ID)).toBe(2);
  await expect(page).toHaveTitle("Disk space · Iris");
});

test("imports what another assistant knows as an ordinary message without web search", async ({ page }) => {
  const server = await chatServer(page, { details: {} });
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: "Chat settings" }).click();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import from another assistant" });
  await expect(dialog).toContainText("one fact per line");
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Paste the answer first.");
  await dialog.getByRole("textbox", { name: "2. Paste its answer" }).fill("## Identity\n- Lives in Hamburg (2025)");
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/chat\/[0-9a-f-]{36}$/);
  await expect(dialog).toBeHidden();
  const send = server.calls.find((c) => c.path.endsWith("/messages"))!;
  expect(send.body).toMatchObject({ parent_id: null, web_search: false, files: [] });
  expect(send.body.text).toMatch(/^This is what another assistant stored about me\.[\s\S]+- Lives in Hamburg \(2025\)$/);
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [1440, 390]) {
    test(`agent messages and cards have no axe violations and fit ${colorScheme} ${width}`, async ({ page }, info) => {
      const detail = asked({ waiting_for: ["Sabina", "Kai"] }, [
        agentMessage("m3", "m2", LONG),
        answerMessage("m4", "m3", [{ type: "text", text: "The disk is fine. Do you want her to rerun it?" }, { type: "action", action: action({ text: "Run the backup on web01 again. ".repeat(30) }) }, { type: "action", action: action({ id: "act-2", kind: "save_knowledge", title: "Save to shared memory", state: "done", result: "Saved as host.web01." }) }]),
      ]);
      await chatServer(page, { details: { [CHAT_ID]: detail } });
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.goto(`/admin/chat/${CHAT_ID}`);
      await expect(card(page)).toBeVisible();
      await expect(page.getByText("Waiting for Sabina and Kai.")).toBeVisible();
      const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
      expect(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);
      expect(await page.getByTestId("chat-scroll").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: info.outputPath("end.png") });
      await page.getByTestId("chat-scroll").evaluate((el) => { el.scrollTop = 0; });
      await page.screenshot({ path: info.outputPath("top.png") });
    });
  }
}
