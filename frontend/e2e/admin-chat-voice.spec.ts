/** Iris Chat speaking: talk, dictation, reading out and the first use. The socket is mocked, the microphone is Chromium's fake. */
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures, PROVIDER_KEYS_FIXTURE } from "./admin-fixtures";
import { CHAT_ID, DETAIL, STATUS, action, answerMessage, chatServer, conversation, documentOf, refOf, userMessage, type ChatServer } from "./chat-fixtures";

test.use({ permissions: ["microphone"], launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const VOICES = ["F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"];
const status = (state: "off" | "unreachable" | "missing" | "ready") => ({ ...STATUS, voice: { state, bytes: 1_100_000_000, done: 0, error: null, voices: VOICES } });

/** `loud`: which of the sound messages were not silence. */
interface Socket { ws: WebSocketRoute; sent: any[]; sound: number[]; loud: number[]; closed: boolean }
/** Every socket the page opens, with what it said. */
async function sockets(page: Page): Promise<Socket[]> {
  const all: Socket[] = [];
  await page.routeWebSocket("**/admin/chat/voice/session", (ws) => {
    const socket: Socket = { ws, sent: [], sound: [], loud: [], closed: false };
    all.push(socket);
    ws.onMessage((message) => { if (typeof message === "string") socket.sent.push(JSON.parse(message)); else { if (message.some((byte) => byte !== 0)) socket.loud.push(socket.sound.length); socket.sound.push(message.length); } });
    ws.onClose(() => (socket.closed = true));
  });
  return all;
}
const say = (socket: Socket, event: object) => socket.ws.send(JSON.stringify(event));
/** A piece of speech of `seconds`. */
function piece(socket: Socket, id: number, text: string, seconds = 0.4) {
  say(socket, { type: "audio", id, rate: 24000, text });
  socket.ws.send(Buffer.alloc(Math.round(24000 * seconds) * 2));
}
const played = (socket: Socket) => socket.sent.filter((m) => m.type === "played").map((m) => m.id);
/** Every track the page ever got, to see that the browser's recording mark goes. */
const tracks = (page: Page) => page.evaluate(() => (window as any).__tracks.map((t: MediaStreamTrack) => t.readyState) as string[]);

async function serve(page: Page, state: Parameters<typeof status>[0] = "ready"): Promise<{ server: ChatServer; all: Socket[] }> {
  const server = await chatServer(page, { status: status(state) });
  const all = await sockets(page);
  return { server, all };
}

test.beforeEach(async ({ page }) => {
  await installFixtures(page);
  await page.addInitScript(() => {
    (window as any).__tracks = [];
    const real = navigator.mediaDevices?.getUserMedia.bind(navigator.mediaDevices);
    if (real) navigator.mediaDevices.getUserMedia = async (c) => { const s = await real(c); (window as any).__tracks.push(...s.getTracks()); return s; };
  });
});

test("talking in a new chat creates it, shows what is heard and said, and ends in the ordinary chat", async ({ page }) => {
  const { server, all } = await serve(page);
  await page.goto("/admin/chat");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Talk" }).click();
  await expect(page).toHaveURL(/\/admin\/chat\/[0-9a-f-]{36}$/);
  const view = page.getByRole("region", { name: "Talk" });
  await expect.poll(() => all[0]?.sent[0]).toMatchObject({ type: "start", mode: "talk", web_search: true, voice: "F2", speed: 1.05, selection: { engine: "claude" } });
  const socket = all[0]!;
  const id = page.url().split("/").at(-1)!;
  expect(socket.sent[0].conversation_id).toBe(id);
  // The microphone at 16 kHz, 512 samples a message.
  await expect.poll(() => socket.sound.length).toBeGreaterThan(5);
  expect(new Set(socket.sound)).toEqual(new Set([1024]));

  say(socket, { type: "ready" });
  await expect(view.getByText("Listening", { exact: true })).toBeVisible();
  say(socket, { type: "heard", text: "How full is the disk?", final: true });
  await expect(view).toContainText("How full is the disk?");
  await expect(view.getByText("Thinking", { exact: true })).toBeVisible();
  server.details[id] = { conversation: conversation(id, "Disk"), documents: [], run: null, messages: [userMessage("v1", null, "How full is the disk?"), answerMessage("v2", "v1", [{ type: "text", text: "Ninety percent." }])] };
  say(socket, { type: "answer", run_id: "run-v" });
  piece(socket, 1, "Ninety percent.", 3);
  await expect(view.getByText("Speaking", { exact: true })).toBeVisible();
  await expect(view).toContainText("Answer: Ninety percent.");
  say(socket, { type: "speech" });
  await expect(view.getByText("Listening", { exact: true })).toBeVisible();
  say(socket, { type: "resume" });
  await expect(view.getByText("Speaking", { exact: true })).toBeVisible();
  expect(played(socket)).toEqual([]);
  await expect.poll(() => played(socket), { timeout: 8000 }).toEqual([1]);
  say(socket, { type: "end" });
  await expect(view.getByText("Listening", { exact: true })).toBeVisible();

  await view.getByRole("button", { name: "Mute" }).click();
  await expect(view.getByText("Muted", { exact: true })).toBeVisible();
  // Muted the page goes on sending, but silence: a sentence that was just said still ends.
  await page.waitForTimeout(500);
  const from = socket.sound.length;
  const heard = socket.loud.length;
  await expect.poll(() => socket.sound.length, { timeout: 8000 }).toBeGreaterThan(from + 40);
  expect(socket.loud.length).toBe(heard);

  await view.getByRole("button", { name: "End", exact: true }).click();
  await expect(view).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Answer" })).toContainText("Ninety percent.");
  await expect(page.getByRole("button", { name: "Talk" })).toBeFocused();
  await expect.poll(() => socket.closed).toBe(true);
  await expect.poll(() => tracks(page)).toEqual(["ended"]);
});

test("talking in a chat that is still loading takes the chat's own model", async ({ page }) => {
  const { server, all } = await serve(page);
  const own = { engine: "codex", model: "gpt-terra", effort: null } as const;
  server.details[CHAT_ID]!.conversation.selection = own;
  let arrive!: () => void;
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(`**/admin/chat/conversations/${CHAT_ID}`, async (route) => { await held; await route.fallback(); });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Talk" }).click();
  await expect(page.getByRole("region", { name: "Talk" })).toBeVisible();
  await expect.poll(() => tracks(page)).toEqual(["live"]);
  expect(all).toHaveLength(0);
  arrive();
  await expect.poll(() => all[0]?.sent[0]).toMatchObject({ type: "start", conversation_id: CHAT_ID, selection: own });
});

test("Interrupt drops the voice, a broken connection is said and tried again, Escape ends", async ({ page }) => {
  const { all } = await serve(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Talk" }).click();
  const view = page.getByRole("region", { name: "Talk" });
  await expect.poll(() => all[0]?.sent.length).toBeTruthy();
  say(all[0]!, { type: "ready" });
  await expect(view.getByRole("button", { name: "Interrupt" })).toHaveCount(0);
  piece(all[0]!, 7, "A very long sentence.", 20);
  await view.getByRole("button", { name: "Interrupt" }).click();
  await expect.poll(() => all[0]!.sent.map((m) => m.type)).toEqual(["start", "hush"]);
  await expect(view.getByText("Listening", { exact: true })).toBeVisible();

  all[0]!.ws.close({ code: 4003, reason: "voice_unreachable" });
  await expect(view.getByRole("alert")).toHaveText("The voice service does not answer.");
  await expect.poll(() => tracks(page)).toEqual(["ended"]);
  expect(all).toHaveLength(1);
  await view.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => all[1]?.sent[0]?.mode).toBe("talk");
  say(all[1]!, { type: "ready" });
  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  await expect.poll(() => tracks(page)).toEqual(["ended", "ended"]);
});

for (const [colorScheme, width] of [["light", 1440], ["dark", 390]] as const) {
  test(`cards and documents of an answer are used from the talk view ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 850 });
    const plan = documentOf("plan", "markdown", "Backup plan", ["# Plan"]);
    const server = await chatServer(page, { status: status("ready"), documents: [plan] });
    const all = await sockets(page);
    await page.goto(`/admin/chat/${CHAT_ID}`);
    await page.getByRole("button", { name: "Talk" }).click();
    const view = page.getByRole("region", { name: "Talk" });
    await expect.poll(() => all[0]?.sent.length).toBeTruthy();
    say(all[0]!, { type: "ready" });
    const detail = server.details[CHAT_ID]!;
    detail.documents = [refOf(plan)];
    detail.messages = [...detail.messages, userMessage("v1", "m2", "Plan it and tell Sabina."), answerMessage("v2", "v1", [{ type: "document", document: refOf(plan) }, { type: "action", action: action() }])];
    say(all[0]!, { type: "answer", run_id: "run-v" });

    const pending = view.getByRole("region", { name: "Give Sabina a task" });
    await expect(pending.getByRole("button", { name: "Send task" })).toBeVisible();
    await expect(view.getByRole("button", { name: "Backup plan", exact: true })).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations.map((x) => `${x.id}: ${x.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
    await page.screenshot({ path: info.outputPath("talk-cards.png") });

    await view.getByRole("button", { name: "Backup plan", exact: true }).click();
    const panel = page.getByRole("region", { name: "Backup plan", exact: true });
    await expect(panel).toBeVisible();
    if (width < 1024) {
      await expect(panel.getByRole("status")).toHaveText("Talk is on, listening");
      await panel.getByRole("button", { name: "Mute" }).click();
      await expect(panel.getByRole("status")).toHaveText("Talk is on, microphone muted");
      await page.screenshot({ path: info.outputPath("talk-document.png") });
    }
    await panel.getByRole("button", { name: "Give to an agent" }).click();
    const dialog = page.getByRole("dialog", { name: "Give to an agent" });
    await expect(dialog.getByRole("radio").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await panel.getByRole("button", { name: "Close the document" }).click();
    await expect(view).toBeVisible();
    await view.getByRole("button", { name: "Give to an agent" }).click();
    await dialog.getByRole("radio", { name: /Sabina/ }).click();
    await dialog.getByRole("button", { name: "Give to Sabina" }).click();
    await expect(dialog).toBeHidden();
    await expect(view).toContainText("Sabina has the task.");

    await pending.filter({ hasText: "Needs your OK" }).getByRole("button", { name: "Send task" }).click();
    await expect(view.getByRole("button", { name: "Send task" })).toHaveCount(0);
    // What became of them stays for a moment.
    await expect(view.locator("[data-action]")).toHaveCount(0, { timeout: 12_000 });
    expect(all[0]!.closed).toBe(false);
  });
}

test("leaving the conversation releases the microphone", async ({ page }) => {
  const { all } = await serve(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Talk" }).click();
  await expect.poll(() => all[0]?.sent.length).toBeTruthy();
  await page.getByRole("link", { name: "New chat", exact: true }).first().click();
  await expect.poll(() => tracks(page)).toEqual(["ended"]);
  await expect.poll(() => all[0]!.closed).toBe(true);
});

test("a blocked microphone is named and no socket is opened", async ({ page }) => {
  const { all } = await serve(page);
  await page.addInitScript(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("no", "NotAllowedError"); }; });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Talk" }).click();
  await expect(page.getByRole("region", { name: "Talk" }).getByRole("alert")).toContainText("The microphone is blocked");
  expect(all).toHaveLength(0);
});

test("dictated words stand at the cursor, provisional until final, and Enter ends without sending", async ({ page }) => {
  const { server, all } = await serve(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const field = page.getByRole("textbox", { name: "Message" });
  await field.fill("Please today.");
  await field.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(6, 6));
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect.poll(() => all[0]?.sent[0]).toEqual({ type: "start", mode: "dictate" });
  const socket = all[0]!;
  say(socket, { type: "ready" });
  say(socket, { type: "heard", text: "check the", final: false });
  await expect(field).toHaveValue("Please check the today.");
  await expect(page.getByTestId("provisional")).toHaveText("check the");
  say(socket, { type: "heard", text: "check the backup", final: true });
  await expect(field).toHaveValue("Please check the backup today.");
  await expect(page.getByTestId("provisional")).toHaveCount(0);
  await field.press("Enter");
  await expect.poll(() => socket.sent.at(-1)).toEqual({ type: "finish" });
  await expect.poll(() => tracks(page)).toEqual(["ended"]);
  say(socket, { type: "finished" });
  await expect(page.getByRole("button", { name: "Dictate" })).toBeVisible();
  await expect(field).toHaveValue("Please check the backup today.");
  expect(server.calls.filter((c) => c.path.endsWith("/messages"))).toHaveLength(0);

  // Escape and the button end it too.
  for (const end of [() => page.keyboard.press("Escape"), () => page.getByRole("button", { name: "Stop dictation" }).click()]) {
    const before = all.length;
    await page.getByRole("button", { name: "Dictate" }).click();
    await expect.poll(() => all.length).toBe(before + 1);
    await expect.poll(() => all[before]!.sent.length).toBe(1);
    say(all[before]!, { type: "ready" });
    await end();
    await expect.poll(() => all[before]!.sent.at(-1)).toEqual({ type: "finish" });
    say(all[before]!, { type: "finished" });
    await expect(page.getByRole("button", { name: "Dictate" })).toBeVisible();
  }
});

test("an answer is read aloud, stops with the same button, and a talk stops it", async ({ page }) => {
  const { all } = await serve(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  const read = page.getByRole("button", { name: "Read aloud" });
  await read.click();
  await expect.poll(() => all[0]?.sent[0]).toEqual({ type: "start", mode: "read", conversation_id: CHAT_ID, message_id: DETAIL.messages[1]!.id, voice: "F2", speed: 1.05 });
  piece(all[0]!, 1, "A systemd timer.", 20);
  await page.getByRole("button", { name: "Stop reading" }).click();
  await expect.poll(() => all[0]!.closed).toBe(true);
  await read.click();
  await expect.poll(() => all[1]?.sent.length).toBe(1);
  piece(all[1]!, 1, "Short.");
  await expect.poll(() => played(all[1]!)).toEqual([1]);
  say(all[1]!, { type: "end" });
  await expect(read).toBeVisible();
  await read.click();
  await expect.poll(() => all[2]?.sent.length).toBe(1);
  await page.getByRole("button", { name: "Talk" }).click();
  await expect.poll(() => all[2]!.closed).toBe(true);
});

test("the first use asks before it downloads, shows the progress and becomes ready", async ({ page }) => {
  const { server, all } = await serve(page, "missing");
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Talk" }).click();
  const dialog = page.getByRole("dialog", { name: "Set up speaking" });
  await expect(dialog).toContainText("It needs 1.1 GB of speech models once.");
  await expect(dialog.getByRole("link", { name: "Parakeet TDT 0.6B v3" })).toHaveAttribute("href", "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3");
  await dialog.getByRole("button", { name: "Download" }).click();
  await expect(dialog.getByRole("progressbar")).toBeVisible();
  server.status = status("ready");
  await expect(dialog.getByRole("status")).toHaveText("Speaking is ready.", { timeout: 8000 });
  expect(all).toHaveLength(0);
});

test("a failed download is shown with Try again", async ({ page }) => {
  const server = await chatServer(page, { status: { ...status("missing"), voice: { ...status("missing").voice, error: "The download did not match its checksum." } } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.getByRole("alert")).toHaveText("The download did not match its checksum.");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => server.calls.some((c) => c.path === "/voice/prepare")).toBe(true);
});

for (const state of ["off", "unreachable"] as const) {
  test(`no buttons while speaking is ${state}`, async ({ page }) => {
    await serve(page, state);
    await page.goto(`/admin/chat/${CHAT_ID}`);
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /^(Talk|Dictate|Read aloud)$/ })).toHaveCount(0);
  });
}

test("voice and speed stay in this browser, and an admin switches speaking", async ({ page }) => {
  const { server, all } = await serve(page);
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Chat settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Chat settings" });
  await sheet.getByRole("combobox", { name: "Voice" }).click();
  await page.getByRole("option", { name: "Male 3", exact: true }).click();
  await sheet.getByRole("combobox", { name: "Speed" }).click();
  await page.getByRole("option", { name: "1.2×" }).click();
  await sheet.getByRole("button", { name: "Try on the last answer" }).click();
  await expect.poll(() => all[0]?.sent[0]).toMatchObject({ mode: "read", voice: "M3", speed: 1.2 });
  await sheet.getByRole("switch", { name: "Speaking" }).click();
  await expect.poll(() => server.calls.find((c) => c.path === "/module")?.body).toEqual({ enabled: true, voice: false });
});

test("an admin lets the API credit answer first, and an answer says what paid for it", async ({ page }) => {
  const { server } = await serve(page);
  server.credit = { credit: false, credit_state: "ready", credit_renews_at: null };
  server.details[CHAT_ID]!.messages.at(-1)!.source = "credit";
  // Two keys with a credit, one without: the chat uses the first two, in the server's order.
  const key = (id: number, label: string, credit: object | null) => ({ ...PROVIDER_KEYS_FIXTURE.keys[0], id, provider: "anthropic", label, sort_order: id, credit });
  const monthly = (next_reset_at: string, spent_cents: number) => ({ amount_cents: 20_000, reset_day: 1, period_start: "2026-12-20T00:00:00.000Z", next_reset_at, spent_cents, remaining_cents: 20_000 - spent_cents, exhausted: spent_cents === 20_000, provider_refused_at: null, unmetered_requests: 0, unpriced_model: null, adjusted_at: null });
  const list = (spent: number) => ({
    providers: PROVIDER_KEYS_FIXTURE.providers.map((one) => (one.provider === "anthropic" ? { ...one, key_order: [3, 1, 2] } : one)),
    keys: [key(1, "Private", monthly("2027-01-26T00:00:00.000Z", spent)), key(2, "Without a credit", null), key(3, "Team", monthly("2027-01-20T00:00:00.000Z", 20_000))],
  });
  let keys = list(5_000);
  await page.route("**/admin/provider-keys", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(keys) }));
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: /details/i }).last().click();
  await expect(page.getByText("Paid by")).toBeVisible();
  await expect(page.getByText("API credit", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Chat settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Chat settings" }), credit = sheet.getByRole("switch", { name: "Use API credit first" });
  await expect(sheet).toContainText("The monthly credit of your Anthropic keys is not used here.");
  const rows = sheet.getByRole("list", { name: "Keys with a monthly credit" }).getByRole("listitem");
  await expect(rows).toHaveText([/Team\s*Used up\s*resets 20 Jan/, /Private\s*\$50 of \$200 used\s*resets 26 Jan/]);
  await page.route("**/admin/chat/module", (route) => (route.request().method() === "PUT" ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ status: "error", code: "x", message: "busy" }) }) : route.fallback()), { times: 1 });
  await credit.click();
  await expect(sheet.getByRole("alert")).toContainText("Not saved: ");
  await expect(credit).not.toBeChecked();
  await expect(sheet).toContainText("The monthly credit of your Anthropic keys is not used here.");
  server.credit = { credit: false, credit_state: "ready", credit_renews_at: null };
  await sheet.getByRole("button", { name: "Try again" }).click();
  await expect(credit).toBeChecked();
  expect(server.calls.filter((c) => c.path === "/module").at(-1)!.body).toEqual({ enabled: true, credit: true });
  await expect(sheet).toContainText("Claude uses up these keys one after the other, then the subscription.");
  // Opened again later: the last key has run out as well.
  server.credit = { credit: true, credit_state: "used_up", credit_renews_at: "2027-01-20T00:00:00.000Z" };
  keys = list(20_000);
  await page.reload();
  await page.getByRole("button", { name: "Chat settings" }).click();
  await expect(rows).toHaveText([/Team\s*Used up/, /Private\s*Used up\s*resets 26 Jan/]);
  await expect(sheet).toContainText("All keys are used up. The subscription answers until 20 Jan.");
  await credit.scrollIntoViewIfNeeded();
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
  if (process.env.CREDIT_SHOTS)
    for (const [name, scheme, width] of [["light", "light", 1280], ["dark", "dark", 1280], ["phone", "dark", 390]] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await credit.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.CREDIT_SHOTS}/${name}.png` });
    }
});

test("a recording says that its words are being written down", async ({ page }) => {
  await serve(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/admin/chat/files?name=memo.m4a", async (route) => {
    await held;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ status: "error", code: "voice_missing", message: "The speech models are not downloaded." }) });
  });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByTestId("chat-files").setInputFiles({ name: "memo.m4a", mimeType: "audio/mp4", buffer: Buffer.from("sound") });
  const files = page.getByRole("list", { name: "Attached files" });
  await expect(files).toContainText("Writing down the words, up to 2 minutes 0:0");
  await expect(files).toContainText("0:02");
  release();
  await expect(files).toContainText("The speech models are not downloaded.");
});

test("a temporary chat can be deleted at once", async ({ page }) => {
  const server = await chatServer(page, { details: { [CHAT_ID]: { ...DETAIL, conversation: { ...DETAIL.conversation, temporary_until: "2027-01-02T12:00:00.000Z" } } } });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Chat actions" }).click();
  await page.getByRole("menuitem", { name: "Delete now" }).click();
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "Delete now" }).click();
  await expect(page).toHaveURL(/\/admin\/chat$/);
  expect(server.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`/conversations/${CHAT_ID}`]);
});

test("signing out ends this browser's notifications, and a server that fails does not keep anybody in", async ({ page }) => {
  await page.addInitScript(() => {
    const subscription = { endpoint: "https://push.example/1", unsubscribe: async () => { localStorage.setItem("unsubscribed", "yes"); return true; } };
    navigator.serviceWorker.getRegistration = async () => ({ pushManager: { getSubscription: async () => subscription } }) as any;
  });
  const asked: string[] = [];
  await page.route("**/admin/chat/push", (route) => { asked.push("push"); return route.fulfill({ status: 500, contentType: "application/json", body: "{}" }); });
  await page.route("**/admin/auth/logout", (route) => { asked.push("logout"); return route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "ok", data: {} }) }); });
  await page.goto("/admin/account");
  await page.getByRole("button", { name: /^Account menu|Christian|Fixture/ }).first().click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
  expect(asked).toEqual(["push", "logout"]);
  expect(await page.evaluate(() => localStorage.getItem("unsubscribed"))).toBe("yes");
});

for (const [colorScheme, width] of [["light", 1440], ["dark", 390], ["dark", 1440], ["light", 390]] as const) {
  test(`speaking has no axe violations ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 850 });
    const { server, all } = await serve(page);
    const check = async (name: string) => {
      expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    };
    await page.goto(`/admin/chat/${CHAT_ID}`);
    const field = page.getByRole("textbox", { name: "Message" });
    await expect(page.getByRole("button", { name: "Talk" })).toBeVisible();
    await check("composer");
    await field.fill("Tell Sabina that");
    await page.getByRole("button", { name: "Dictate" }).click();
    await expect.poll(() => all[0]?.sent.length).toBe(1);
    say(all[0]!, { type: "ready" });
    say(all[0]!, { type: "heard", text: "the backup on web01 failed again and she should look at the disk first", final: false });
    await expect(page.getByTestId("provisional")).toBeVisible();
    await check("dictating");
    await page.keyboard.press("Escape");
    say(all[0]!, { type: "finished" });
    await field.fill("");
    await page.getByRole("button", { name: "Talk" }).click();
    await expect.poll(() => all[1]?.sent.length).toBe(1);
    say(all[1]!, { type: "ready" });
    say(all[1]!, { type: "heard", text: "How do I run a backup every night?", final: true });
    piece(all[1]!, 1, "A systemd timer is the usual choice, because it survives reboots.", 20);
    await expect(page.getByRole("button", { name: "Interrupt" })).toBeVisible();
    await check("talking");
    await page.keyboard.press("Escape");
    server.status = status("missing");
    await page.reload();
    await page.getByRole("button", { name: "Talk" }).click();
    await expect(page.getByRole("dialog", { name: "Set up speaking" })).toBeVisible();
    await check("setup");
    await page.keyboard.press("Escape");
  });
}
