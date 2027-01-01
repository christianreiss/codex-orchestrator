/** Iris Chat: projects, search, temporary chats, export, import, tasks and notifications. */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { CHAT_ID, FILES, OTHER_ID, PROJECT, DETAIL, action, answerMessage, chatServer, conversation, projectFile, sse, task, userMessage, type ChatServer } from "./chat-fixtures";
import type { ConversationDetail } from "../src/lib/api/chat";

const OTHER: ConversationDetail = {
  documents: [], run: null, conversation: conversation(OTHER_ID, "Heating letter", { project_id: PROJECT.id }),
  messages: [userMessage("o1", null, "Write to the landlord."), answerMessage("o2", "o1", [{ type: "text", text: "Dear Sir, the heating." }])],
};
const serve = (page: Page) => chatServer(page, { details: { [CHAT_ID]: DETAIL, [OTHER_ID]: OTHER } });
const sent = (server: ChatServer, method: string, path: string) => server.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
/** The list is a landmark beside the conversation; on a phone it is the page. */
const list = (page: Page) => page.locator('[aria-label="Iris Chat"]');

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test("a project opens in the list, has its page, and a chat started there belongs to it", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  await list(page).getByRole("button", { name: "Conversations of Home server" }).click();
  await expect(list(page).getByRole("list", { name: "In Home server" }).getByRole("link", { name: "Heating letter" })).toBeVisible();
  await list(page).getByRole("link", { name: "New chat here" }).click();
  await expect(page.getByText("In project Home server")).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("How full is the disk?");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/admin\/chat\/[0-9a-f-]{36}$/);
  expect(sent(server, "POST", "/conversations")[0].project_id).toBe(PROJECT.id);
  await expect(page.getByRole("main").getByRole("link", { name: "Home server" })).toBeVisible();
});

test("a project's name, instructions, files and memories are changed on its page, and deleting says what goes", async ({ page }) => {
  const server = await serve(page);
  await page.goto(`/admin/chat/project/${PROJECT.id}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1, name: "Home server" })).toBeVisible();
  await expect(main.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await main.getByLabel("Instructions").fill("Debian 13.");
  await main.getByRole("button", { name: "Save changes" }).click();
  await expect(main.getByRole("button", { name: "Save changes" })).toBeDisabled();
  expect(sent(server, "PATCH", `/projects/${PROJECT.id}`)).toEqual([{ instructions: "Debian 13.", instructions_version: "v1" }]);

  await page.getByTestId("project-files").setInputFiles({ name: "hosts.txt", mimeType: "text/plain", buffer: Buffer.from("web01") });
  await expect(main.getByRole("button", { name: "hosts.txt", exact: true })).toBeVisible();
  const data = await page.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(["x"], "dropped.txt", { type: "text/plain" })); return d; });
  await main.getByLabel("Instructions").dispatchEvent("drop", { dataTransfer: data });
  await expect(main.getByRole("button", { name: "dropped.txt", exact: true })).toBeVisible();
  await page.getByTestId("project-files").setInputFiles({ name: "hosts.txt", mimeType: "text/plain", buffer: Buffer.from("web02") });
  const replace = page.getByRole("dialog", { name: "Replace this file?" });
  await expect(replace).toContainText("“hosts.txt” is in the project already.");
  await replace.getByRole("button", { name: "Replace file" }).click();
  await expect(replace).toBeHidden();
  await expect(main.getByRole("button", { name: "hosts.txt", exact: true })).toHaveCount(1);
  await main.getByRole("button", { name: "Remove hosts.txt" }).click();
  await page.getByRole("button", { name: "Remove file" }).click();
  await expect(main.getByRole("button", { name: "hosts.txt", exact: true })).toHaveCount(0);

  await main.getByRole("button", { name: "Delete project…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete project?" });
  await expect(dialog).toContainText("Its 2 files and 1 memory are deleted. Its 1 conversation stay");
  await dialog.getByRole("button", { name: "Delete project" }).click();
  await expect(page).toHaveURL(/\/admin\/chat$/);
  expect(sent(server, "DELETE", `/projects/${PROJECT.id}`)).toHaveLength(1);
});

test("a project is shared with agents and taken back, and what an agent wrote meanwhile is shown before it is replaced", async ({ page }) => {
  const server = await serve(page);
  await page.goto(`/admin/chat/project/${PROJECT.id}`);
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Share with agents…" }).click();
  const dialog = page.getByRole("dialog", { name: "Share this project with agents?" });
  await expect(dialog).toContainText("Agents on every host can read and change its files and instructions.");
  await dialog.getByRole("combobox", { name: "Fleet project" }).click();
  await page.getByRole("option", { name: "Fleet console" }).click();
  await dialog.getByRole("button", { name: "Share project" }).click();
  await expect(dialog).toBeHidden();
  expect(sent(server, "POST", `/projects/${PROJECT.id}/fleet`)).toEqual([{ slug: "fleet-console" }]);
  await expect(main.getByRole("link", { name: "Fleet console" })).toHaveAttribute("href", "/admin/projects/fleet-console");
  await expect(main.getByRole("status")).toContainText("cleanup.py is now cleanup (chat).py");
  await expect(list(page).getByRole("link", { name: "Home server shared with agents" })).toBeVisible();

  // An agent is faster: the page keeps what was typed, shows the other text and asks.
  await main.getByLabel("Instructions", { exact: true }).fill("Mine.");
  const entry = server.projects[0]!;
  Object.assign(entry.project, { instructions: "The agent's.", instructions_version: "v9" });
  await main.getByRole("button", { name: "Save changes" }).click();
  await expect(main.getByRole("region", { name: "The instructions now" })).toHaveText("The agent's.");
  await expect(main.getByLabel("Instructions", { exact: true })).toHaveValue("Mine.");
  await main.getByRole("button", { name: "Replace it with mine" }).click();
  await expect(main.getByRole("region", { name: "The instructions now" })).toHaveCount(0);
  expect(entry.project.instructions).toBe("Mine.");

  await main.getByRole("button", { name: "Delete project…" }).click();
  await expect(page.getByRole("dialog")).toContainText("Its files and instructions stay in the fleet project “Fleet console”. Its 1 memory are deleted.");
  await page.keyboard.press("Escape");
  await main.getByRole("button", { name: "Stop sharing…" }).click();
  await page.getByRole("dialog", { name: "Stop sharing with agents?" }).getByRole("button", { name: "Stop sharing" }).click();
  await expect(main.getByRole("button", { name: "Share with agents…" })).toBeVisible();
  expect(sent(server, "DELETE", `/projects/${PROJECT.id}/fleet`)).toHaveLength(1);
});

test("a project whose fleet project is gone says so and offers nothing that cannot work", async ({ page }) => {
  const server = await serve(page);
  Object.assign(server.projects[0]!, { files: [] });
  Object.assign(server.projects[0]!.project, { fleet: { slug: null, title: null, state: "missing" }, writable: false, instructions: "", instructions_version: "" });
  await page.goto(`/admin/chat/project/${PROJECT.id}`);
  const main = page.getByRole("main");
  await expect(main.getByText("The fleet project was deleted")).toBeVisible();
  await expect(main.getByRole("button", { name: "Stop sharing…" })).toBeVisible();
  await expect(main.getByRole("button", { name: "Upload" })).toHaveCount(0);
  await expect(main.getByLabel("Instructions")).toHaveCount(0);
});

test("a project can be shared with agents from the start", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  await list(page).getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Project name" }).fill("Taxes");
  await list(page).getByRole("checkbox", { name: "Share with agents" }).click();
  await expect(list(page).getByText("Agents on every host can read and change its files and instructions.")).toBeVisible();
  await list(page).getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("main").getByText("Shared with agents")).toBeVisible();
  expect(sent(server, "POST", "/projects/88888888-8888-4888-8888-888888888888/fleet")).toEqual([{ create: true }]);
});

test("a new project is made from the list, and a conversation is moved into one from its menu", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  await list(page).getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Project name" }).fill("Taxes");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Taxes" })).toBeVisible();

  await list(page).getByRole("button", { name: `Options for ${DETAIL.conversation.title}` }).click();
  await page.getByRole("menuitem", { name: "Move to project…" }).click();
  const dialog = page.getByRole("dialog", { name: "Move to project" });
  await dialog.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "Taxes" }).click();
  await dialog.getByRole("button", { name: "Move" }).click();
  await expect(dialog).toBeHidden();
  expect(sent(server, "PATCH", `/conversations/${CHAT_ID}`)).toEqual([{ project_id: "88888888-8888-4888-8888-888888888888" }]);
});

test("the search marks the words in messages, says when there may be more, and opens the found message", async ({ page }) => {
  const server = await serve(page);
  server.search = { complete: false, results: [{ conversation_id: OTHER_ID, message_id: "o2", title: "Heating letter", role: "assistant", excerpt: "Dear Sir, the Heating.", created_at: new Date().toISOString() }] };
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await list(page).getByRole("searchbox", { name: "Search chats" }).fill("heating");
  const found = list(page).getByRole("region", { name: "In messages" });
  await expect(found.locator("mark")).toHaveText("Heating");
  await expect(found).toContainText("there may be more");
  await found.getByRole("link", { name: /Heating letter/ }).click();
  await expect(page.locator('[data-message="o2"]')).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/admin/chat/${OTHER_ID}$`));
  expect(sent(server, "POST", `/conversations/${OTHER_ID}/branch`)).toHaveLength(0);
});

test("a hit on another branch shows that branch first", async ({ page }) => {
  const server = await chatServer(page, { details: { [CHAT_ID]: { ...DETAIL, messages: DETAIL.messages.map((m) => (m.id === "m1" ? { ...m, siblings: ["m0", "m1"] } : m)) } } });
  await page.goto(`/admin/chat/${CHAT_ID}?message=m0`);
  await expect(page.locator('[data-message="m0"]')).toBeFocused();
  expect(sent(server, "POST", `/conversations/${CHAT_ID}/branch`)).toEqual([{ message_id: "m0" }]);
});

test("a temporary chat says when it goes and can be kept", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  await page.getByRole("switch", { name: "Temporary chat" }).click();
  await expect(page.getByText(/not listed, searched or remembered/)).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("Just between us");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Temporary chat, deleted 2 Jan 2027|Temporary chat, deleted Jan 2, 2027/)).toBeVisible();
  expect(sent(server, "POST", "/conversations")[0].temporary).toBe(true);
  await expect(list(page).getByRole("link", { name: /Just between us/ })).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Chat actions" }).click();
  await page.getByRole("menuitem", { name: "Markdown" }).click();
  expect((await download).suggestedFilename()).toBe("Just between us.md");
  await page.getByRole("button", { name: "Keep", exact: true }).click();
  await expect(page.getByRole("button", { name: "Keep", exact: true })).toHaveCount(0);
  await expect(list(page).getByRole("link", { name: /Just between us/ })).toBeVisible();
});

test("a chat without memory says so, and a running one can be switched", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  const memory = page.getByRole("switch", { name: "Memory", exact: true });
  await expect(memory).toBeChecked();
  await memory.click();
  await expect(memory).not.toBeChecked();
  await expect(page.getByText(/^Memory is off\./)).toBeVisible();
  // A temporary chat has none anyway.
  await page.getByRole("switch", { name: "Temporary chat" }).click();
  await expect(memory).toHaveCount(0);
  await page.getByRole("switch", { name: "Temporary chat" }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("Without prejudice, please");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/^Memory is off\./)).toBeVisible();
  expect(sent(server, "POST", "/conversations")[0].memory_off).toBe(true);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(memory).toBeChecked();
  await memory.click();
  await expect(page.getByText(/^Memory is off\./)).toBeVisible();
  await expect.poll(() => sent(server, "PATCH", `/conversations/${CHAT_ID}`)).toEqual([{ memory_off: true }]);
});

test("shows what later chats know of a conversation, deletes a note and switches the notes off", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: "Chat settings" }).click();
  const notes = page.getByRole("region", { name: "From your other chats" });
  await expect(notes.getByText("Wants to reduce the rent if nothing happens.")).toBeVisible();
  await expect(notes.getByRole("link", { name: "Trip to Lisbon" })).toHaveAttribute("href", /\/chat\/33333333/);
  await notes.getByRole("button", { name: "Delete note" }).first().click();
  await page.getByRole("button", { name: "Delete note", exact: true }).last().click();
  await expect(notes.getByText(/Wrote to the landlord/)).toHaveCount(0);
  expect(server.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`/recaps/${OTHER_ID}`]);
  await notes.getByRole("switch", { name: "Use notes from other chats" }).click();
  await expect.poll(() => sent(server, "PUT", "/settings").at(-1)).toMatchObject({ recaps_enabled: false, memory_enabled: true });
});

for (const [colorScheme, width] of [["light", 1440], ["dark", 390], ["light", 320]] as const) {
  test(`memory and its notes have no axe violations ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 900 });
    await serve(page);
    const check = async (name: string) => {
      await page.waitForTimeout(250);
      expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    };
    await page.goto("/admin/chat");
    await page.getByRole("switch", { name: "Memory", exact: true }).click();
    await expect(page.getByText(/^Memory is off\./)).toBeVisible();
    await check("memory-off");
    await page.goto(`/admin/chat/${CHAT_ID}`);
    await expect(page.getByRole("switch", { name: "Memory", exact: true })).toBeChecked();
    await check("memory-on");
    if (width < 768) await page.getByRole("button", { name: "All conversations" }).click();
    await page.getByRole("button", { name: "Chat settings" }).click();
    const notes = page.getByRole("region", { name: "From your other chats" });
    await expect(notes.getByText(/Lisbon in May/)).toBeVisible();
    await notes.scrollIntoViewIfNeeded();
    await check("notes");
  });
}

const EXPORT = [
  { uuid: "c-new", name: "Sourdough", created_at: "2025-05-01T10:00:00Z", updated_at: "2025-05-01T11:00:00Z", chat_messages: [{ sender: "human", content: [{ type: "text", text: "Starter?" }] }, { sender: "assistant", content: [{ type: "text", text: "Flour and water." }] }] },
  { uuid: "c-old", name: "Already <b>here</b>", created_at: "2025-04-01T10:00:00Z", updated_at: "2025-04-01T10:00:00Z", chat_messages: [{ sender: "human", content: [{ type: "text", text: "Hi" }] }] },
  { uuid: "c-three", name: "Bicycle", created_at: "2025-03-01T10:00:00Z", updated_at: "2025-03-01T10:00:00Z", chat_messages: [{ sender: "human", content: [{ type: "text", text: "Chain" }] }] },
];
const importer = async (page: Page) => {
  await page.getByRole("button", { name: "Chat settings" }).click();
  await page.getByRole("button", { name: "Import from claude.ai or ChatGPT" }).click();
  return page.getByRole("dialog", { name: "Import conversations" });
};

test("an export is read in the browser and only the picked conversations are sent", async ({ page }) => {
  const server = await serve(page);
  server.known = ["c-old"];
  await page.goto("/admin/chat");
  const dialog = await importer(page);
  await dialog.getByLabel(/The export/).setInputFiles({ name: "conversations.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(EXPORT)) });
  await expect(dialog.getByText("2 of 3 selected · 1 already here")).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: /Already <b>here<\/b>/ })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /Bicycle/ }).uncheck();
  await dialog.getByRole("button", { name: "Import 1" }).click();
  await expect(dialog.getByText("1 imported, 0 skipped")).toBeVisible();
  expect(server.imported.map((c) => [c.key, c.messages.length])).toEqual([["c-new", 2]]);
});

test("a file that is no export is refused in words", async ({ page }) => {
  await serve(page);
  await page.goto("/admin/chat");
  const dialog = await importer(page);
  await dialog.getByLabel(/The export/).setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from('{"a":1}') });
  await expect(dialog.getByRole("alert")).toHaveText("This is not an export of conversations.");
});

test("tasks are listed in words, paused, run, made and deleted", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/admin/chat");
  await list(page).getByRole("link", { name: "Scheduled" }).click();
  const main = page.getByRole("main");
  await expect(main.getByText("Monday to Friday at 07:00")).toBeVisible();
  await expect(main.getByRole("link", { name: /^Last run/ })).toHaveAttribute("href", `/admin/chat/${CHAT_ID}`);
  await main.getByRole("button", { name: "Run Morning news now" }).click();
  await expect(main.getByRole("link", { name: "Open the conversation" })).toBeVisible();
  await main.getByRole("button", { name: "Pause Morning news" }).click();
  await expect(main.getByRole("button", { name: "Resume Morning news" })).toBeVisible();
  expect(sent(server, "PUT", "/tasks/task-1")[0]).toMatchObject({ enabled: false, prompt: "What happened overnight?" });
  expect(sent(server, "PUT", "/tasks/task-1")[0]).not.toHaveProperty("next_at");

  await main.getByRole("button", { name: "New task" }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Give the task a name.");
  await dialog.getByLabel("Name").fill("Backup check");
  await dialog.getByLabel("Message").fill("Did the backup run?");
  await dialog.getByRole("combobox", { name: "Repeats" }).click();
  await page.getByRole("option", { name: "Cron expression" }).click();
  await dialog.getByLabel("Five cron fields").fill("nonsense");
  await expect(dialog.getByText("Invalid five-field cron expression")).toBeVisible();
  await dialog.getByRole("combobox", { name: "Repeats" }).click();
  await page.getByRole("option", { name: "Every week" }).click();
  await expect(dialog.getByText(/^Next: /)).toBeVisible();
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog).toBeHidden();
  expect(sent(server, "POST", "/tasks")[0]).toMatchObject({ name: "Backup check", timing: { kind: "cron", cron: "0 7 * * 1" }, enabled: true, mode: "chat", selection: null });

  await main.getByRole("button", { name: "Delete Backup check" }).click();
  await page.getByRole("button", { name: "Delete task" }).click();
  await expect(main.getByRole("heading", { name: "Backup check" })).toHaveCount(0);
});

test("a task card looks like the others and says nothing was scheduled when declined", async ({ page }) => {
  await chatServer(page, { details: { [CHAT_ID]: { ...DETAIL, messages: [userMessage("m1", null, "Every morning, the news."), answerMessage("m2", "m1", [{ type: "action", action: action({ kind: "schedule_task", title: "Schedule a task", confirm: "Schedule", text: "What happened overnight?" }) }])] } } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const card = page.getByRole("region", { name: "Schedule a task" });
  await card.getByRole("button", { name: "Decline" }).click();
  await expect(card.getByText("You declined. Nothing was scheduled.")).toBeVisible();
});

test("the browser's time zone is stored once when it differs", async ({ page }) => {
  const server = await serve(page);
  server.timeZone = "Pacific/Chatham";
  await page.goto("/admin/chat");
  await expect.poll(() => sent(server, "PUT", "/settings").length).toBe(1);
  expect(sent(server, "PUT", "/settings")[0]).toMatchObject({ instructions: "Answer briefly.", memory_enabled: true, time_zone: server.timeZone });
  await list(page).getByRole("link", { name: "Scheduled" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Scheduled" })).toBeVisible();
  expect(sent(server, "PUT", "/settings")).toHaveLength(1);
});

/** A push service and a permission the test decides; everything else of the browser stays. */
const notifications = (page: Page, permission: "granted" | "denied") => page.addInitScript((answer) => {
  let subscription: object | null = null;
  const registration = { active: {}, pushManager: {
    getSubscription: async () => subscription,
    subscribe: async () => (subscription = { endpoint: "https://fcm.googleapis.com/x", toJSON: () => ({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } }), unsubscribe: async () => !(subscription = null) }),
  } };
  Object.defineProperty(navigator, "serviceWorker", { value: { register: async (url: string, options: { scope: string }) => { (window as any).registered = [url, options.scope]; return registration; }, getRegistration: async () => registration } });
  let state = "default";
  Object.defineProperty(window, "Notification", { value: { get permission() { return state; }, requestPermission: async () => (state = answer) } });
}, permission);

test("notifications are asked for on the click, tested and turned off", async ({ page }) => {
  await notifications(page, "granted");
  const server = await serve(page);
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: "Chat settings" }).click();
  const toggle = page.getByRole("switch", { name: "Notify me on this device" });
  await expect(toggle).not.toBeChecked();
  expect(await page.evaluate(() => Notification.permission)).toBe("default");
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => (window as any).registered)).toEqual(["/admin/chat-sw.js", "/admin/chat"]);
  expect(sent(server, "POST", "/push")[0].subscription.endpoint).toBe("https://fcm.googleapis.com/x");
  await page.getByRole("button", { name: "Send a test" }).click();
  await expect(page.getByText("Test sent.")).toBeVisible();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect(sent(server, "DELETE", "/push")).toEqual([{ endpoint: "https://fcm.googleapis.com/x" }]);
});

test("a refused permission is explained", async ({ page }) => {
  await notifications(page, "denied");
  await serve(page);
  await page.goto("/admin/chat");
  await page.getByRole("button", { name: "Chat settings" }).click();
  await page.getByRole("switch", { name: "Notify me on this device" }).click();
  await expect(page.getByText(/blocked for this site/)).toBeVisible();
});

test("with notifications on, a hidden page lets go of the live answer and takes it up again", async ({ page }) => {
  await notifications(page, "granted");
  await page.addInitScript(() => localStorage.setItem("iris.chat.notify", "1"));
  const server = await serve(page);
  await page.goto("/admin/chat");
  await page.evaluate(() => Notification.requestPermission());
  await page.getByRole("textbox", { name: "Message" }).fill("Take your time");
  await page.keyboard.press("Enter");
  await expect.poll(() => server.streams.length).toBe(1);
  await server.feed(sse([[1, "delta", { part: 0, type: "text", text: "Working." }]]));
  await expect(page.getByText("Working.")).toBeVisible();
  await expect.poll(() => server.streams.length).toBe(2);
  await page.clock.install();
  server.leave();
  const hide = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden ? "hidden" : "visible");
  await hide(true);
  await page.clock.runFor(30_000);
  expect(server.streams).toHaveLength(2);
  await hide(false);
  await expect.poll(() => server.streams.length).toBe(3);
  expect(server.streams[2]).toBe("1");
});

for (const [colorScheme, width] of [["light", 1440], ["dark", 390]] as const) {
  test(`the new pages have no axe violations ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 900 });
    const server = await serve(page);
    server.search = { complete: false, results: [{ conversation_id: OTHER_ID, message_id: "o2", title: "Heating letter", role: "assistant", excerpt: "Dear Sir, the heating.", created_at: new Date().toISOString() }] };
    server.tasks = [task(), task({ id: "task-2", name: "Water the plants", enabled: false, last_at: null, conversation_id: null })];
    const check = async (name: string) => {
      await page.waitForTimeout(250);
      expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    };
    await page.goto(`/admin/chat?project=${PROJECT.id}`);
    await page.getByRole("switch", { name: "Temporary chat" }).click();
    await expect(page.getByText("In project Home server")).toBeVisible();
    await check("new-chat");
    await page.getByRole("textbox", { name: "Message" }).fill("Just between us");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Keep", exact: true })).toBeVisible();
    await check("temporary");
    await page.goto(`/admin/chat/project/${PROJECT.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "Home server" })).toBeVisible();
    await check("project");
    const shared = server.projects[0]!;
    shared.project.fleet = { slug: "home-server", title: "Home server of the family", state: "connected" };
    shared.files = [projectFile(FILES[3]!.ref, "web01.example.org"), projectFile({ ...FILES[1]!.ref, name: "costs/a-rather-long-name-of-a-table-that-an-agent-chose.xlsx" }, "build.example.org"), projectFile(FILES[0]!.ref)];
    await page.goto(`/admin/chat/project/${PROJECT.id}`);
    await expect(page.getByRole("link", { name: "Home server of the family" })).toBeVisible();
    await check("project-shared");
    await page.getByLabel("Instructions", { exact: true }).fill("Mine.");
    Object.assign(shared.project, { instructions: "Written by an agent.\n\nIt has two paragraphs.", instructions_version: "v9" });
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("region", { name: "The instructions now" })).toBeVisible();
    await check("project-overtaken");
    await page.getByRole("button", { name: "Use this text" }).click();
    shared.project.fleet = null;
    await page.goto(`/admin/chat/project/${PROJECT.id}`);
    await page.getByRole("button", { name: "Share with agents…" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await check("project-share");
    shared.project.fleet = { slug: "home-server", title: null, state: "connected" };
    await page.goto("/admin/chat/scheduled");
    await expect(page.getByText("Water the plants")).toBeVisible();
    await check("scheduled");
    await page.getByRole("button", { name: "New task" }).click();
    await expect(page.getByText(/^Next: /)).toBeVisible();
    await check("task-form");
    await page.keyboard.press("Escape");
    if (width < 768) await page.getByRole("button", { name: "All conversations" }).click();
    await list(page).getByRole("button", { name: "Conversations of Home server" }).click();
    await list(page).getByRole("searchbox", { name: "Search chats" }).fill("");
    await list(page).getByRole("button", { name: "New project" }).click();
    await list(page).getByRole("checkbox", { name: "Share with agents" }).click();
    await check("list-new-project");
    await list(page).getByRole("button", { name: "New project" }).click();
    await check("list");
    await list(page).getByRole("searchbox", { name: "Search chats" }).fill("heating");
    await expect(list(page).locator("mark")).toBeVisible();
    await check("search");
    const dialog = await importer(page);
    await dialog.getByLabel(/The export/).setInputFiles({ name: "conversations.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(EXPORT)) });
    await expect(dialog.getByText(/selected/)).toBeVisible();
    await check("import");
  });
}
