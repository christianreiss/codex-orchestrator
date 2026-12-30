import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { ANSWER_TEXT, CHAT_ID, DETAIL, STATUS, answerMessage, chatServer, conversation, sse, userMessage, type ChatServer } from "./chat-fixtures";

const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const answers = (page: Page) => page.getByRole("article", { name: "Answer" });
const final = (id: string, parent: string, text: string, status: "complete" | "stopped" = "complete") => answerMessage(id, parent, [{ type: "text", text }], { status });

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test("sends a message, shows the answer as it arrives and reconnects where it was", async ({ page }) => {
  const server = await chatServer(page, { details: {} });
  await page.goto("/admin/chat");
  await expect(page.getByText(/^Good (morning|afternoon|evening)/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await field(page).fill("Say hello");
  await field(page).press("Enter");
  await expect(page).toHaveURL(/\/admin\/chat\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("article", { name: "You" })).toContainText("Say hello");
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await server.feed(sse([[1, "delta", { part: 0, type: "thinking", text: "A greeting." }], [2, "delta", { part: 1, type: "text", text: "Hel" }]]));
  await expect(answers(page)).toContainText("Hel");
  await expect(page.getByRole("button", { name: /Thought about it/ })).toHaveAttribute("aria-expanded", "false");
  // The stream ended without `done`: the page asks again from the last event, and repeated ids are not added twice.
  await server.feed(sse([[2, "delta", { part: 1, type: "text", text: "Hel" }], [3, "delta", { part: 1, type: "text", text: "lo there." }], [4, "done", { message: final("a-1", "u-1", "Hello there.") }]]));
  await expect(answers(page)).toContainText("Hello there.");
  await expect(answers(page)).not.toContainText("HelHel");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  expect(server.streams.slice(0, 2)).toEqual([null, "2"]);
  const [create, send] = server.calls;
  expect(send.path).toBe(`/conversations/${create.body.id}/messages`);
  expect(send.body).toMatchObject({ parent_id: null, text: "Say hello", files: [], web_search: true, selection: STATUS.default });
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("iris.chat.draft")))).toEqual([]);
});

/** Holds or refuses the reading of the conversation until it is let through. */
async function reading(page: Page, how: "slow" | "failed") {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  let through = false;
  await page.route(`**/admin/chat/conversations/${CHAT_ID}`, async (route) => {
    if (route.request().method() !== "GET" || through) return route.fallback();
    if (how === "failed") return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ status: "error", code: "unavailable", message: "The server is starting" }) });
    await opened;
    return route.fallback();
  });
  return () => { through = true; open(); };
}
const sends = (server: ChatServer) => server.calls.filter((c) => c.path.endsWith("/messages"));

test("a message sent before the conversation is there waits and follows its newest message", async ({ page }) => {
  // The conversation's own model, not the one a new chat would take.
  const own = { engine: "codex", model: "gpt-terra", effort: null } as const;
  const server = await chatServer(page, { details: { [CHAT_ID]: { ...DETAIL, conversation: conversation(CHAT_ID, "Nightly backups with systemd", { selection: own }) } } });
  const arrive = await reading(page, "slow");
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await field(page).fill("And every week?");
  await field(page).press("Enter");
  await expect(page.getByRole("button", { name: "Sending…" })).toBeVisible();
  await expect(field(page)).toHaveValue("And every week?");
  expect(sends(server)).toEqual([]);
  arrive();
  await expect.poll(() => sends(server).length).toBe(1);
  expect(sends(server)[0]!.body).toMatchObject({ parent_id: "m2", text: "And every week?", selection: own });
  await expect(page.getByRole("article", { name: "You" })).toHaveText([/every night/, /And every week\?/]);
  await expect(field(page)).toHaveValue("");
});

test("a message is not sent into a conversation that could not be read, and stays in the field", async ({ page }) => {
  const server = await chatServer(page);
  const recover = await reading(page, "failed");
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(page.getByText("Could not load this conversation")).toBeVisible();
  await field(page).fill("And every week?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Not sent: The server is starting")).toBeVisible();
  await expect(field(page)).toHaveValue("And every week?");
  expect(sends(server)).toEqual([]);
  recover();
  await page.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => sends(server).map((c) => c.body.parent_id)).toEqual(["m2"]);
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(2);
});

test("a message follows what another device wrote while this page was not told", async ({ page }) => {
  await page.clock.install();
  const server = await chatServer(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(answers(page)).toHaveCount(1);
  server.details[CHAT_ID]!.messages.push(userMessage("m3", "m2", "From the phone"), final("m4", "m3", "An answer there."));
  await page.clock.fastForward(60_000);
  await field(page).fill("And every week?");
  await field(page).press("Enter");
  await expect.poll(() => sends(server).map((c) => c.body.parent_id)).toEqual(["m4"]);
  await expect(page.getByRole("article", { name: "You" })).toHaveText([/every night/, /From the phone/, /And every week\?/]);
});

test("a message whose receipt was lost is not sent a second time", async ({ page }) => {
  await page.clock.install();
  const broken: string[] = [];
  page.on("pageerror", (error) => broken.push(error.message));
  const server = await chatServer(page);
  const ids: string[] = [];
  const stored = { message: userMessage("u-9", "m2", "And every week?"), answer: final("a-9", "u-9", "OnCalendar=weekly."), run: null };
  // Like the server: the message is stored once, and its id gets the same receipt again.
  await page.route(`**/admin/chat/conversations/${CHAT_ID}/messages`, async (route) => {
    ids.push(route.request().postDataJSON().client_message_id);
    if (ids.length > 1) return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify(stored) });
    server.details[CHAT_ID]!.messages.push(stored.message, stored.answer);
    return route.abort();
  });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(answers(page)).toHaveCount(1);
  await field(page).fill("And every week?");
  await field(page).press("Enter");
  await expect(page.getByText(/^Not sent:/)).toBeVisible();
  await page.clock.fastForward(60_000);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(field(page)).toHaveValue("");
  expect(ids).toEqual([ids[0], ids[0]]);
  await expect(page.getByRole("article", { name: "You" })).toHaveText([/every night/, /And every week\?/]);
  expect(broken).toEqual([]);
});

test("stops an answer, keeps what was written and offers to try again", async ({ page }) => {
  const server = await chatServer(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await field(page).fill("Once more");
  await page.getByRole("button", { name: "Send" }).click();
  await server.feed(sse([[1, "delta", { part: 0, type: "text", text: "Half an" }]]));
  await expect(answers(page).last()).toContainText("Half an");
  await page.getByRole("button", { name: "Stop" }).click();
  await server.feed(sse([[2, "done", { message: final("a-1", "u-1", "Half an", "stopped") }]]));
  await expect(answers(page).last()).toContainText("You stopped this answer.");
  await expect(answers(page).last().getByRole("button", { name: "Try again" })).toBeVisible();
  expect(server.calls.some((c) => c.path === "/runs/run-1/stop")).toBe(true);
});

test("continues a running answer after a reload", async ({ page }) => {
  const running = { conversation: conversation(CHAT_ID, "Long answer"), messages: [userMessage("m1", null, "Count"), answerMessage("m2", "m1", [], { status: "running" })], run: { id: "run-9", message_id: "m2", status: "running" as const, started_at: new Date().toISOString() } };
  const server = await chatServer(page, { details: { [CHAT_ID]: running } });
  await server.feed(sse([[1, "delta", { part: 0, type: "text", text: "one two " }]]));
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(answers(page)).toContainText("one two");
  // The stream was taken up again where it ended; that request goes with the old page.
  await expect.poll(() => server.streams.length).toBe(2);
  server.leave();
  await page.reload();
  await expect.poll(() => server.streams.length).toBe(3);
  await server.feed(sse([[1, "delta", { part: 0, type: "text", text: "one two " }], [2, "delta", { part: 0, type: "text", text: "three" }]]));
  await expect(answers(page)).toContainText("one two three");
  // A new page starts from the beginning.
  expect(server.streams).toEqual([null, "1", null]);
});

test("edits a question into a branch and switches back", async ({ page }) => {
  const server = await chatServer(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const question = page.getByRole("article", { name: "You" });
  await question.hover();
  await question.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("textbox", { name: "Edit your message" }).fill("How do I run it weekly?");
  await question.getByRole("button", { name: "Send" }).click();
  await expect(question).toContainText("How do I run it weekly?");
  await expect(question).toContainText("2 / 2");
  expect(server.calls.at(-1)!.body).toMatchObject({ parent_id: null, text: "How do I run it weekly?" });
  await server.feed(sse([[1, "done", { message: final("a-1", "u-1", "Use OnCalendar=weekly.") }]]));
  await question.getByRole("button", { name: "Previous version" }).click();
  await expect(question).toContainText("every night");
  await expect(question).toContainText("1 / 2");
  await expect(answers(page)).toContainText("The first answer.");
  expect(server.calls.at(-1)).toMatchObject({ path: `/conversations/${CHAT_ID}/branch`, body: { message_id: "m1" } });
});

test("attaches by button, paste and drop, and says why a file is refused", async ({ page }) => {
  const server = await chatServer(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByTestId("chat-files").setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: Buffer.from("png") });
  const files = page.getByRole("list", { name: "Attached files" });
  await expect(files.getByText("photo.png")).toBeVisible();
  for (const kind of ["paste", "drop"] as const) {
    await field(page).evaluate((element, type) => {
      const data = new DataTransfer();
      data.items.add(new File(["pdf"], `${type}.pdf`, { type: "application/pdf" }));
      const event = type === "paste" ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true });
      element.dispatchEvent(event);
    }, kind);
    await expect(files.getByText(`${kind}.pdf`)).toBeVisible();
  }
  await page.getByRole("button", { name: "Remove drop.pdf" }).click();
  // The type is the server's to judge: its reason stands on the chip.
  await page.getByTestId("chat-files").setInputFiles({ name: "photos.zip", mimeType: "application/zip", buffer: Buffer.from("x") });
  await expect(files).toContainText("The chat cannot read this kind of file.");
  await page.getByRole("button", { name: "Remove photos.zip" }).click();
  await field(page).fill("What is on these?");
  await field(page).press("Enter");
  await expect.poll(() => server.calls.find((c) => c.path.endsWith("/messages"))?.body.files.length).toBe(2);
  await expect(files).toBeHidden();
});

test("changes model and effort, and retries with another model", async ({ page }) => {
  const server = await chatServer(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: /^Model: Claude, Sonnet/ }).click();
  const picker = page.getByRole("dialog", { name: "Model" });
  await expect(picker.getByRole("group", { name: "Codex" })).toBeVisible();
  await picker.getByRole("button", { name: "Opus 5.6" }).click();
  await picker.getByRole("button", { name: "Low" }).click();
  await expect(page.getByRole("button", { name: /^Model: Claude, Opus 5.6 · Low/ })).toBeVisible();
  expect(server.calls.at(-1)).toMatchObject({ method: "PATCH", body: { selection: { engine: "claude", model: "claude-opus", effort: "low" } } });
  await answers(page).getByRole("button", { name: "Retry" }).click();
  await page.getByRole("menuitem", { name: "Codex · GPT Terra" }).click();
  await expect.poll(() => server.calls.at(-1)).toMatchObject({ path: `/conversations/${CHAT_ID}/messages/m2/retry`, body: { selection: { engine: "codex", model: "gpt-terra", effort: null } } });
});

test("shows no engine choice with one engine", async ({ page }) => {
  await chatServer(page, { status: { ...STATUS, engines: [STATUS.engines[0]] } });
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: /^Model: Sonnet/ }).click();
  await expect(page.getByRole("dialog", { name: "Model" })).not.toContainText("Claude");
});

test("keeps a draft per conversation and renames and deletes with a question", async ({ page }) => {
  const server = await chatServer(page, { details: { [CHAT_ID]: DETAIL, other: { conversation: conversation("other", "Second"), messages: [], run: null, documents: [] } } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await field(page).fill("half a thought");
  await page.getByRole("link", { name: "Second" }).click();
  await expect(field(page)).toHaveValue("");
  await page.getByRole("link", { name: "Nightly backups with systemd" }).click();
  await expect(field(page)).toHaveValue("half a thought");
  await page.getByRole("button", { name: "Options for Second" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Conversation name" }).fill("Renamed");
  await page.getByRole("textbox", { name: "Conversation name" }).press("Enter");
  await expect(page.getByRole("link", { name: "Renamed" })).toBeVisible();
  await page.getByRole("button", { name: "Options for Renamed" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await expect(page.getByRole("dialog", { name: "Delete conversation?" })).toContainText("Renamed");
  await page.getByRole("button", { name: "Delete conversation" }).click();
  await expect(page.getByRole("link", { name: "Renamed" })).toBeHidden();
  expect(server.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/conversations/other" });
});

test("renders code, tables and math, and loads nothing from outside", async ({ page }) => {
  const outside: string[] = [];
  const violations: string[] = [];
  page.on("request", (r) => { if (!r.url().startsWith("http://127.0.0.1")) outside.push(r.url()); });
  page.on("pageerror", (e) => violations.push(e.message));
  await chatServer(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const answer = answers(page);
  await expect(answer.locator("figcaption")).toContainText("ini");
  await expect(answer.locator("code .hljs-section")).toContainText("[Timer]");
  await expect(answer.locator("math").first()).toBeVisible();
  await expect(answer.getByRole("table")).toBeVisible();
  await expect(answer.locator("img")).toHaveCount(0);
  await expect(answer.getByRole("link", { name: "a chart" })).toBeVisible();
  await expect(answer).toContainText('<img src="https://tracker.example/pixel">');
  await expect(answer.getByRole("heading", { name: "Sources" })).toBeVisible();
  await answer.getByRole("button", { name: /Searched the web for/ }).click();
  await expect(answer.getByRole("link", { name: "systemd.timer" }).first()).toBeVisible();
  expect(outside).toEqual([]);
  expect(violations).toEqual([]);
  expect(ANSWER_TEXT).toContain("tracker.example");
});

test("leaves a reader who scrolled up where they are", async ({ page }) => {
  const server = await chatServer(page);
  await page.setViewportSize({ width: 1440, height: 500 });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const scroller = page.getByTestId("chat-scroll");
  const fromEnd = () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(fromEnd).toBeLessThan(5);
  await field(page).fill("More");
  await field(page).press("Enter");
  await expect.poll(fromEnd).toBeLessThan(5);
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await expect(page.getByRole("button", { name: "Scroll to the latest message" })).toBeVisible();
  await server.feed(sse([[1, "delta", { part: 0, type: "text", text: "Line.\n\n".repeat(40) }]]));
  await expect(answers(page).last()).toContainText("Line.");
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
  await page.getByRole("button", { name: "Scroll to the latest message" }).click();
  await expect.poll(fromEnd).toBeLessThan(5);
});

test("on a phone shows one pane at a time", async ({ page }) => {
  await chatServer(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(field(page)).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeHidden();
  await page.getByRole("button", { name: "All conversations" }).click();
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible();
  await expect(field(page)).toBeHidden();
  await page.getByRole("link", { name: "Nightly backups with systemd" }).click();
  await expect(field(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  // Enter is a new line on touch and on narrow screens with a pointer it sends; the button always sends.
  await expect(page.getByRole("navigation", { name: "Console or chat" })).toBeHidden();
});

test("says why it cannot answer", async ({ page }) => {
  await chatServer(page, { status: { ...STATUS, available: false, reason: "runner_unreachable" } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(page.getByText("The chat runner cannot be reached.")).toBeVisible();
  await expect(field(page)).toBeHidden();
  await expect(answers(page)).toContainText("systemd timer");
});

test("offers to turn the module on, and hides the entry while it is off", async ({ page }) => {
  const server = await chatServer(page, { status: { ...STATUS, enabled: false, available: false, reason: "disabled" } });
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Hosts", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Console or chat" })).toHaveCount(0);
  await page.goto("/admin/chat");
  await expect(page.getByRole("heading", { name: "Chat is off" })).toBeVisible();
  await page.getByRole("button", { name: "Turn on chat" }).click();
  await expect.poll(() => server.calls.at(-1)).toMatchObject({ method: "PUT", path: "/module", body: { enabled: true } });
});

test("says no access without the capability", async ({ page }) => {
  await page.route("**/admin/auth/status", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ authenticated: true, enforced: true, user: { id: 2, username: "viewer" }, roles: ["viewer"], capabilities: ["admin.read"] }) }));
  await page.goto("/admin/chat");
  await expect(page.getByRole("heading", { name: "No access" })).toBeVisible();
});

test("is offered by the switch and the search while the module is on", async ({ page }) => {
  await page.goto("/admin/dashboard");
  await page.getByRole("navigation", { name: "Console or chat" }).getByRole("link", { name: "Chat", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/chat$/);
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search fleet and commands" }).fill("Go to Chat");
  await expect(page.getByRole("option", { name: /Chat A general assistant/ })).toBeVisible();
});

test("edits memory and instructions in a sheet", async ({ page }) => {
  const server = await chatServer(page);
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: "Chat settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Chat settings" });
  await expect(sheet.getByText("Lives in Hamburg.")).toBeVisible();
  await sheet.getByRole("textbox", { name: "Add something to remember" }).fill("Likes tea.");
  await sheet.getByRole("button", { name: "Add" }).click();
  await sheet.getByRole("switch", { name: "Use memory" }).click();
  await sheet.getByRole("textbox", { name: "Your instructions" }).fill("Be terse.");
  await sheet.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /memories", "PUT /settings", "PUT /settings"]);
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [1440, 390]) {
    test(`has no axe violations ${colorScheme} ${width}`, async ({ page }, info) => {
      await chatServer(page);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const path of ["/admin/chat", `/admin/chat/${CHAT_ID}`]) {
        await page.goto(path);
        await expect(field(page)).toBeVisible();
        if (path.endsWith(CHAT_ID)) await expect(page.locator("math").first()).toBeVisible();
        const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        expect(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);
        await page.screenshot({ path: info.outputPath(`${path.endsWith(CHAT_ID) ? "conversation" : "new"}.png`) });
      }
    });
  }
}
