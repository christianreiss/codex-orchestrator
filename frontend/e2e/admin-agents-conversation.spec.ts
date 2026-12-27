import { ownerStream } from "./owner-stream";
import { fixture as adminFixture, SECTION_FIXTURES } from "./admin-fixtures";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import type { AgentSessionRow } from "../src/lib/api/agentSessions";

// WA3: the direct conversation reads the server's S5/S6 fields (liveness,
// delivery, deliveries[]) and says what it can and cannot do in words.
// Conversations are opened by link so the list markup (WA2) does not matter.
const ID = "44444444-4444-4444-8444-444444444444";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Row = AgentSessionRow & Record<string, unknown>;
function session(overrides: Partial<Row> = {}): Row {
  return {
    id: ID, engine: "claude", host_id: 7, host: "build-02.example.test", username: "operator", cwd: "/srv/repo", invocation_kind: "interactive",
    upstream_session_id: null, status: "active", presence: "listening", presence_source: "connection", liveness: "live", needs_operator: null,
    relay_ready: true, relay_enabled: true, relay_heartbeat_at: ago(2_000), active_turn_id: null, active_turn_started_at: null,
    started_at: ago(600_000), heartbeat_at: ago(1_000), last_event_at: ago(10_000), attention: null, ended_at: null, expires_at: null,
    close_requested_at: null, close: null, read_only: false, pending_prompt: null, launch_name: "Dora",
    work: { task: "Ship the release", branch: "fix/release", target_branch: "main", declared_paths: [], worktree_path: "/srv/repo", address: null, address_alias: null },
    ...overrides,
  } as Row;
}
const delivery = (state: string, extra: Record<string, unknown> = {}) => ({
  state, reason: null, attempts: 0, max_attempts: 12, retry_at: null, waiting_for_receiver: false,
  accepted_at: null, read_at: null, processing_at: null, replied_at: null, updated_at: ago(1_000), ...extra,
});
let cursor = 0;
function own(text: string, messageId: string, d?: Record<string, unknown>) {
  return { cursor: ++cursor, session_id: ID, type: "user_message", source: "portal", payload: { text, message_id: messageId, client_message_id: `c-${messageId}`, ...(d ? { delivery: d } : {}) }, created_at: ago(5_000 - cursor) };
}

type Reply = { status: number; body: unknown };
async function fixtures(page: Page, options: { manage?: boolean; topology?: unknown } = {}) {
  const manage = options.manage ?? true;
  await page.routeWebSocket("**/conversation-ws", (ws) => ownerStream(ws));
  await page.addInitScript(() => {
    class Feed extends EventTarget { constructor(public url: string) { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); } close() {} }
    window.EventSource = Feed as unknown as typeof EventSource;
  });
  const state = {
    row: session(), others: [] as Row[], events: [] as Record<string, unknown>[], deliveries: [] as unknown[],
    send: null as Reply | null, cancel: null as Reply | null,
    posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  };
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!request.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(request.url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    if (request.method() === "POST") state.posts.push({ path, body: request.postDataJSON() ?? {} });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: manage ? ["agent_portal.read", "agent_portal.manage", "agent_portal.reveal_transcript", "admin.read"] : ["agent_portal.read"] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: "2026-09-28T00:00:00Z", dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: true, url: new URL("/conversation-ws", request.url()).href.replace(/^http/, "ws") });
    if (path === "/admin/agent-sessions") return json({ enabled: true, generated_at: new Date().toISOString(), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60, working_fresh_seconds: 3600, retention_hours: 24 }, sessions: [state.row, ...state.others] });
    if (path.endsWith("/events")) return json({ events: state.events, next_cursor: state.events.length, deliveries: state.deliveries });
    if (path === "/admin/topology") return json({ ...adminFixture(path), ...(options.topology as object | undefined) });
    if (path.endsWith("/cancel")) { const reply = state.cancel ?? { status: 200, body: { status: "canceled", terminal_reason: "withdrawn", already_canceled: false } }; return json(reply.body, reply.status); }
    if (path.endsWith("/messages") || path.includes("/prompts/")) { const reply = state.send ?? { status: 200, body: { message_id: "m-new", status: "queued", delivery: delivery("queued") } }; return json(reply.body, reply.status); }
    if (path === `/admin/agent-sessions/${ID}/stop` && request.method() === "POST") return json({ status: "requested", request_id: "r-1" });
    if (path === `/admin/agent-sessions/${ID}/stop`) return json({ status: "exited" });
    if (path === `/admin/agent-sessions/${ID}/close`) return json({ message_id: "close-1", status: "queued" });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return state;
}
async function open(page: Page) {
  await page.goto(`/admin/agents?session=${ID}`);
  await expect(page.getByRole("heading", { name: "Dora", level: 2 })).toBeVisible({ timeout: 15_000 });
}
const detail = (page: Page) => page.locator("#client-detail");

test("the header says one state word with the running time, and infrastructure moves to Agent info", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixtures(page);
  state.row = session({ presence: "working", active_turn_id: "t-1", active_turn_started_at: ago(130_000) });
  await open(page);
  await expect(detail(page).locator("[data-agent-state]")).toHaveText(/^Working 2m \d+s$/);
  await expect(detail(page)).not.toContainText(/relay|heartbeat|#afk/i);
  await page.getByRole("button", { name: "Agent info", exact: true }).click();
  const info = page.getByRole("dialog", { name: "Agent info" });
  await info.getByRole("button", { name: "Technical details" }).click();
  await expect(info).toContainText("Relay");
  await expect(info).toContainText(ID);
});

test("Ready in the header is plain text in the text ink, also while a question is open (D-R1)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixtures(page);
  state.row = session({ pending_prompt: { id: "q1", version: 1, question: "Merge now?", options: [], answer_mode: "both", choices: [{ label: "Merge", value: "merge" }], created_at: ago(1_000) } });
  await open(page);
  const word = detail(page).locator('[data-agent-state="ready"]');
  await expect(word).toHaveText("Ready");
  const colour = (selector: string) => page.evaluate((s) => getComputedStyle(document.querySelector(s)!).color, selector);
  // The same ink as the agent's name, never the success green.
  expect(await word.evaluate((element) => getComputedStyle(element).color)).toBe(await colour("#client-detail h2"));
  await expect(word).not.toHaveClass(/text-success/);
});

test("delivery words follow the server: newest with its word, failures always with word and reason", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixtures(page);
  state.events = [
    own("Old failed", "m1", delivery("failed", { reason: "session_ended" })),
    own("Old expired", "m2", delivery("expired")),
    own("Old withdrawn", "m3", delivery("withdrawn")),
    own("Old read", "m4", delivery("read", { read_at: ago(3_000) })),
    own("Newest", "m5", delivery("retrying", { attempts: 3, retry_at: ago(-30_000) })),
  ];
  await open(page);
  const article = (text: string) => page.getByRole("article").filter({ hasText: text });
  await expect(article("Old failed").locator("[data-delivery]")).toContainText("Not delivered: agent ended");
  await expect(article("Old expired").locator("[data-delivery]")).toContainText("Expired, not delivered");
  await expect(article("Old withdrawn").locator("[data-delivery]")).toContainText("Withdrawn");
  // An older ordinary state is a glyph with its word only for assistive technology.
  await expect(article("Old read").locator("[data-delivery] .sr-only")).toHaveText("Read");
  await expect(article("Newest").locator("[data-delivery]")).toContainText("Retrying delivery (attempt 3)");
  await expect(article("Newest").getByRole("button", { name: "Withdraw" })).toBeVisible();
  await expect(article("Old read").getByRole("button", { name: "Withdraw" })).toHaveCount(0);
});

test("a message waiting for a busy agent says so, and deliveries[] outside the tail win over a stale payload", async ({ page }) => {
  const state = await fixtures(page);
  state.events = [own("Please continue", "m9", delivery("queued", { updated_at: ago(60_000) }))];
  state.deliveries = [{ message_id: "m9", client_message_id: "c-m9", delivery: delivery("waiting", { reason: "busy", updated_at: ago(1_000) }) }];
  await open(page);
  await expect(page.getByRole("article").filter({ hasText: "Please continue" }).locator("[data-delivery]")).toContainText("Waiting for Dora · busy, delivers when free");
  await expect(page.locator("[data-conversation-live]")).toHaveText("Your latest message: Waiting for Dora · busy, delivers when free");
});

test("an open supervision notice offers Mark resolved, which posts the resolve route; a resolved one does not", async ({ page }) => {
  const state = await fixtures(page);
  const notice = "5b5b5b5b-5b5b-4b5b-8b5b-5b5b5b5b5b5b";
  state.row = session({ notices: [{ id: notice, severity: "important", summary: "Task supervision needs attention: handoff unanswered", since: ago(60_000) }] });
  state.events = [
    { cursor: ++cursor, session_id: ID, type: "attention", source: "server", payload: { notice_id: notice, severity: "important", summary: "Task supervision needs attention: handoff unanswered" }, created_at: ago(60_000) },
    { cursor: ++cursor, session_id: ID, type: "attention", source: "server", payload: { notice_id: "6c6c6c6c-6c6c-4c6c-8c6c-6c6c6c6c6c6c", severity: "important", summary: "Task supervision needs attention: provider error" }, created_at: ago(50_000) },
  ];
  await open(page);
  const open_ = page.getByRole("article").filter({ hasText: "handoff unanswered" });
  const settled = page.getByRole("article").filter({ hasText: "provider error" });
  await expect(settled.getByRole("button", { name: "Mark resolved" })).toHaveCount(0);
  await open_.getByRole("button", { name: "Mark resolved" }).click();
  await expect.poll(() => state.posts.find((post) => post.path === `/admin/agent-sessions/${ID}/notices/resolve`)?.body.notice_id).toBe(notice);
  await expect(new AxeBuilder({ page }).include("#client-detail").analyze().then((r) => r.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")))).resolves.toEqual([]);
});

// 2026-12-15: an important message stayed red for good. It now asks once:
// amber until "Got it", then an ordinary message with a muted marker, also
// after a reload. Opening and reading the conversation acknowledges nothing.
test("an important message stays amber until Got it, then reads as an ordinary message after a reload", async ({ page }) => {
  const state = await fixtures(page);
  const important = { cursor: ++cursor, session_id: ID, type: "assistant_message", source: "engine", payload: { text: "Release notes are ready: read them before you deploy.", important: true }, created_at: ago(60_000) };
  const plain = { cursor: ++cursor, session_id: ID, type: "assistant_message", source: "engine", payload: { text: "Routine progress update." }, created_at: ago(50_000) };
  const notice = "7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d";
  const noticed = { cursor: ++cursor, session_id: ID, type: "assistant_message", source: "engine", payload: { text: "Disk nearly full on build-02.", severity: "critical", notice_id: notice, important: true }, created_at: ago(40_000) };
  state.row = session({ notices: [{ id: notice, severity: "critical", summary: "Disk nearly full on build-02.", since: ago(40_000) }] });
  state.events = [important, plain, noticed];
  const path = `/admin/agent-sessions/${ID}/important/acknowledge`;
  await page.route(`**${path}`, async (route) => {
    const body = route.request().postDataJSON() as { event_cursor: number };
    state.posts.push({ path, body });
    const receipt = { cursor: ++cursor, session_id: ID, type: "important_acknowledged", source: "portal", payload: { event_cursor: body.event_cursor }, created_at: new Date().toISOString() };
    if (!state.events.some((e) => e.type === "important_acknowledged")) state.events = [...state.events, receipt];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(receipt) });
  });
  await open(page);
  const message = page.getByRole("article", { name: "Important message from Dora" }).filter({ hasText: "Release notes" });
  await expect(message).toContainText("Release notes are ready");
  await expect(message).toHaveClass(/bg-warning-muted/);
  await expect(page.getByRole("article", { name: "Message from Dora" }).filter({ hasText: "Routine progress" }).getByRole("button", { name: "Got it" })).toHaveCount(0);
  await expect(new AxeBuilder({ page }).include("#client-detail").analyze().then((r) => r.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")))).resolves.toEqual([]);
  expect(state.posts.filter((post) => post.path === path)).toHaveLength(0);
  // An open notice keeps its own action and its highlight.
  const open_ = page.getByRole("article", { name: "Important message from Dora" }).filter({ hasText: "Disk nearly full" });
  await expect(open_.getByRole("button", { name: "Mark resolved" })).toBeVisible();
  await expect(open_.getByRole("button", { name: "Got it" })).toHaveCount(0);

  // Keyboard only: focus the action and press Enter.
  await message.getByRole("button", { name: "Got it" }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => state.posts.find((post) => post.path === path)?.body).toEqual({ event_cursor: important.cursor });
  const settled = page.getByRole("article", { name: "Message from Dora" }).filter({ hasText: "Release notes are ready" });
  await expect(settled).toBeVisible();
  await expect(settled).not.toHaveClass(/bg-warning-muted/);
  await expect(settled.getByText("Important", { exact: true })).toBeVisible();
  await expect(settled.getByRole("button", { name: "Got it" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Important message from Dora" }).filter({ hasText: "Release notes" })).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Dora", level: 2 })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("article", { name: "Message from Dora" }).filter({ hasText: "Release notes are ready" })).not.toHaveClass(/bg-warning-muted/);
  await expect(page.getByRole("article", { name: "Important message from Dora" }).filter({ hasText: "Release notes" })).toHaveCount(0);
  expect(state.posts.filter((post) => post.path === path)).toHaveLength(1);
});

test("a message that answered the agent's question quotes it and jumps to it", async ({ page }) => {
  const state = await fixtures(page);
  const question = { cursor: ++cursor, session_id: ID, type: "waiting_input", source: "engine", payload: { prompt_id: "q-1", prompt_version: 1, question: "How wide is the shelf?", answer_mode: "both" }, created_at: ago(30_000) };
  const answer = own("82 cm", "m8", delivery("queued"));
  answer.payload = { ...answer.payload, prompt_id: "q-1" } as typeof answer.payload;
  state.events = [question, answer];
  await open(page);
  const message = page.getByRole("article").filter({ hasText: "82 cm" });
  const quote = message.getByRole("button", { name: /Answer to the question/ });
  await expect(quote).toContainText("How wide is the shelf?");
  await quote.click();
  await expect(page.locator(`#session-event-${question.cursor}`)).toBeFocused();
});

test("withdraw sends the cancel route; a refusal stays beside the message", async ({ page }) => {
  const state = await fixtures(page);
  state.events = [own("Wrong instruction", "m7", delivery("queued"))];
  await open(page);
  const message = page.getByRole("article").filter({ hasText: "Wrong instruction" });
  await message.getByRole("button", { name: "Withdraw" }).click();
  await expect.poll(() => state.posts.some((post) => post.path === `/admin/agent-sessions/${ID}/messages/m7/cancel`)).toBe(true);
  state.cancel = { status: 409, body: { status: "error", message: "Already leased", code: "agent_message_not_cancelable" } };
  await message.getByRole("button", { name: "Withdraw" }).click();
  await expect(message).toContainText("Couldn't withdraw · it may already be on its way");
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});

test("409 agent_offline is 'Not sent' with Edit and Discard; Discard offers an inline Undo, no toast", async ({ page }) => {
  const state = await fixtures(page);
  state.send = { status: 409, body: { status: "error", message: "The agent is offline. Messages cannot be queued for it.", code: "agent_offline" } };
  await open(page);
  const composer = page.getByLabel("Message this agent");
  await composer.fill("Deploy now");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const line = page.locator('[data-local-send="not_sent"]');
  await expect(line).toContainText("Not sent: agent offline");
  // The list says it on the agent's own row (AGENTS-07): a refusal was not sent, for good.
  await expect(page.locator('[data-send-issue="not_sent"]')).toHaveText("Not sent · open to edit or discard");
  await expect(composer).toHaveValue("Deploy now");
  await line.getByRole("button", { name: "Edit" }).click();
  await expect(composer).toBeFocused();
  await line.getByRole("button", { name: "Discard" }).click();
  await expect(composer).toHaveValue("");
  const discarded = page.locator('[data-local-send="discarded"]');
  await expect(discarded).toContainText("Discarded");
  await discarded.getByRole("button", { name: "Undo" }).click();
  await expect(composer).toHaveValue("Deploy now");
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});

test("a busy agent takes messages, but its question waits until it is ready", async ({ page }) => {
  const state = await fixtures(page);
  const receiver = { generation: "g", protocol: "claude-hooks-v1", native_session_id: "n", state: "busy", failure: null, heartbeat_at: ago(1_000), sources: [{ source: "portal", state: "busy", delivery_id: null, delivered_at: null, acknowledged_at: null, latency_ms: null }] };
  state.row = session({ relay_ready: false, presence: "idle", receiver });
  await open(page);
  await expect(detail(page).locator("[data-agent-state]")).toHaveText("Busy · messages wait");
  await page.getByLabel("Message this agent").fill("Queue this");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.posts.some((post) => post.path.endsWith("/messages") && post.body.content === "Queue this")).toBe(true);
  state.row = session({ relay_ready: false, presence: "idle", receiver, pending_prompt: { id: "q1", version: 1, question: "Merge now?", options: [], answer_mode: "both", choices: [{ label: "Merge", value: "merge" }], created_at: ago(1_000) } });
  await page.reload();
  const bar = page.getByRole("region", { name: "Question", exact: true });
  await expect(bar.getByRole("button", { name: "Merge" })).toBeDisabled();
  await expect(bar).toContainText("typed text goes through now");
  // Typed text is taken: the server holds it and delivers it as the answer to the open question.
  await page.getByLabel("Message this agent").fill("Merge after lunch");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.posts.some((post) => post.path.endsWith("/messages") && post.body.content === "Merge after lunch")).toBe(true);
  expect(state.posts.some((post) => post.path.includes("/prompts/"))).toBe(false);
  // A buttons-only question has nothing to type: it waits for the agent.
  state.row = session({ relay_ready: false, presence: "idle", receiver, pending_prompt: { id: "q2", version: 1, question: "Merge now?", options: [], answer_mode: "buttons", choices: [{ label: "Merge", value: "merge" }], created_at: ago(1_000) } });
  await page.reload();
  await expect(bar).toContainText("Answer when Dora is ready");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
});

test("an answer by button goes alone; the message half written in the field stays", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixtures(page);
  state.events = [own("Earlier note", "m1", delivery("replied", { replied_at: ago(2_000) }))];
  state.row = session({ pending_prompt: { id: "q3", version: 1, question: "Merge now?", options: [], answer_mode: "both", choices: [{ label: "Merge", value: "merge" }], created_at: ago(1_000) } });
  await open(page);
  await page.getByRole("article").filter({ hasText: "Earlier note" }).getByRole("button", { name: "Reply", exact: true }).click();
  const composer = page.getByLabel("Message this agent");
  await composer.fill("About the log");
  await page.getByRole("region", { name: "Question", exact: true }).getByRole("button", { name: "Merge" }).click();
  await expect.poll(() => state.posts.find((post) => post.path.endsWith("/prompts/q3/answer"))?.body).toMatchObject({ answer: "merge", metadata: { attachments: [], choice_value: "merge" } });
  expect(state.posts.find((post) => post.path.endsWith("/prompts/q3/answer"))!.body.metadata).not.toHaveProperty("reply_to");
  await expect(page.locator("[data-local-send]")).toHaveCount(0);
  await expect(composer).toHaveValue("About the log");
  await expect(detail(page)).toContainText("Replying to You");
});

for (const scheme of ["light", "dark"] as const) {
  test(`the decision bar uses the attention tone, clamps a long question and points at the text field (${scheme})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: scheme });
    const state = await fixtures(page);
    const question = "Should I deploy the release candidate to every production host now? ".repeat(8).trim();
    state.row = session({ pending_prompt: { id: "q2", version: 4, question, options: [], answer_mode: "both", choices: [{ label: "Deploy", value: "deploy" }, { label: "Wait", value: "wait" }], created_at: ago(1_000) } });
    state.events = [own("Earlier note", "m1", delivery("replied", { replied_at: ago(2_000) }))];
    await open(page);
    const bar = page.getByRole("region", { name: "Question", exact: true });
    // Amber is the mark, not the card: the question itself reads in the text ink.
    await expect(bar.locator('[data-status="attention"]')).toBeVisible();
    await expect(bar).not.toContainText("Your answer");
    await bar.getByRole("button", { name: "Show the whole question" }).click();
    await expect(bar.getByRole("button", { name: "Show less" })).toBeVisible();
    const deploy = bar.getByRole("button", { name: "Deploy" });
    expect((await deploy.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    // Only answers are buttons; the field below takes a typed one.
    await expect(bar).toContainText("Or type your own answer below.");
    await expect(bar.getByRole("button")).toHaveText(["Show less", "Deploy", "Wait"]);
    await expect(page.getByLabel("Message this agent")).toHaveAttribute("placeholder", "Your answer");
    await deploy.click();
    await expect.poll(() => state.posts.some((post) => post.path.endsWith("/prompts/q2/answer") && post.body.answer === "deploy" && post.body.version === 4)).toBe(true);
    await detail(page).screenshot({ path: info.outputPath(`decision-bar-${scheme}.png`) });
    const results = await new AxeBuilder({ page }).include("#client-detail").analyze();
    expect(results.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
  });
}

test("a terminal-approval wait says where to decide and offers no Reply; an ordinary attention keeps Reply", async ({ page }) => {
  // Claude waits for its tool call to be approved on the host; a portal reply cannot approve it.
  const state = await fixtures(page);
  state.row = session({ attention: { since: ago(5_000), summary: "Claude needs your permission to use Bash", wait_reason: "approval" } });
  await open(page);
  const bar = page.getByRole("region", { name: "Needs attention", exact: true });
  await expect(bar).toContainText("Approve or deny in the terminal on build-02.example.test.");
  await expect(bar.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
  state.row = session({ attention: { since: ago(5_000), summary: "Which branch should I use?" } });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Dora", level: 2 })).toBeVisible({ timeout: 15_000 });
  await expect(bar.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  await expect(bar).not.toContainText("Approve or deny in the terminal");
});

test("a terminal-approval notice can be dismissed, which posts its cursor", async ({ page }) => {
  // An older cxx can keep reporting a finished wait; a reply cannot clear the notice.
  const state = await fixtures(page);
  state.row = session({ attention: { since: ago(3 * 3600_000), summary: "Claude has been waiting for terminal approval for two minutes.", wait_reason: "approval", cursor: 4711 } });
  await open(page);
  const bar = page.getByRole("region", { name: "Needs attention", exact: true });
  await expect(bar).toContainText("Raised 3 hours ago");
  await bar.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect.poll(() => state.posts.find((post) => post.path === `/admin/agent-sessions/${ID}/attention/dismiss`)?.body.event_cursor).toBe(4711);
  await expect(new AxeBuilder({ page }).include("#client-detail").analyze().then((r) => r.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")))).resolves.toEqual([]);
});

test("a viewer also learns where a terminal approval is decided, without its text", async ({ page }) => {
  const state = await fixtures(page, { manage: false });
  state.row = session({ attention: { since: ago(5_000), summary: null, wait_reason: "approval" }, needs_operator: { kind: "attention", since: ago(5_000), wait_reason: "approval" } });
  await open(page);
  const bar = page.getByRole("region", { name: "Needs attention", exact: true });
  await expect(bar).toContainText("Approve or deny in the terminal on build-02.example.test.");
  await expect(bar.getByRole("button")).toHaveCount(0);
});

test("the conversation has exactly one polite live region", async ({ page }) => {
  const state = await fixtures(page);
  state.events = [own("Count me", "m1", delivery("delivered", { accepted_at: ago(1_000) })), { cursor: 99, session_id: ID, type: "assistant_message", source: "engine", payload: { text: "On it" }, created_at: ago(500) }];
  state.row = session({ reboot: { request_id: "r", state: "resumed", old_session_id: "old", new_session_id: ID } });
  await open(page);
  await expect(page.locator("[data-conversation-live]")).toHaveText("Your latest message: Delivered");
  await expect(detail(page).locator('[aria-live], [role="status"], [role="alert"]')).toHaveCount(1);
  await expect(detail(page).locator("[aria-live]")).toHaveAttribute("aria-live", "polite");
});

test("a viewer sees that a question is open without its text and without answer controls", async ({ page }) => {
  const state = await fixtures(page, { manage: false });
  state.row = session({ pending_prompt: null, needs_operator: { kind: "question", since: ago(5_000) } });
  await open(page);
  const bar = page.getByRole("region", { name: "Question", exact: true });
  await expect(bar).toContainText("Reading the question needs transcript access");
  await expect(bar.getByRole("button")).toHaveCount(0);
  await expect(page.getByLabel("Message this agent")).toHaveCount(0);
});

test("Stop agent… uses the native stop with its receipt when the wrapper offers process control", async ({ page }) => {
  await fixtures(page, { topology: { agents: [{ kind: "agent", id: ID, daemon: null, native_control: { instance_id: "i-1", binding_generation: 3, status: "attached", request_id: null, available: true, updated_at: ago(1_000) } }] } });
  await open(page);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop agent…" }).click();
  const dialog = page.getByRole("dialog", { name: "Stop this agent?" });
  await expect(dialog).toContainText("Dora on build-02.example.test");
  await dialog.getByRole("button", { name: "Stop agent", exact: true }).click();
  await expect(dialog).toContainText("Process exited");
});

test("Stop agent… says why a close cannot reach a busy agent instead of offering it", async ({ page }) => {
  const state = await fixtures(page);
  const receiver = { generation: "g", protocol: "claude-hooks-v1", native_session_id: "n", state: "busy", failure: null, heartbeat_at: ago(1_000), sources: [{ source: "portal", state: "busy", delivery_id: null, delivered_at: null, acknowledged_at: null, latency_ms: null }] };
  state.row = session({ relay_ready: false, presence: "idle", receiver });
  await open(page);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop agent…" }).click();
  const dialog = page.getByRole("dialog", { name: "Can't ask this agent to close" });
  await expect(dialog).toContainText("Dora is not listening");
  await expect(dialog).toContainText("It is busy");
  await expect(dialog).not.toContainText("queued");
  await expect(dialog.getByRole("button", { name: "Ask to close" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  expect(state.posts.some((post) => post.path.endsWith("/close"))).toBe(false);
});

test("Stop agent… asks to close when no process control is known, and reports it in the dialog", async ({ page }) => {
  const state = await fixtures(page);
  await open(page);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop agent…" }).click();
  const dialog = page.getByRole("dialog", { name: "Ask this agent to close?" });
  await dialog.getByRole("button", { name: "Ask to close", exact: true }).click();
  await expect(dialog).toContainText("Close request queued");
  expect(state.posts.some((post) => post.path === `/admin/agent-sessions/${ID}/close`)).toBe(true);
});

/** Nothing outside the timeline and the list scrolls: their hidden (sr-only) words stay inside them. */
const overflow = (page: Page) => page.evaluate(() => {
  const main = document.querySelector("main.app-main")!;
  const root = document.documentElement;
  return { main: main.scrollHeight - main.clientHeight, document: root.scrollHeight - root.clientHeight };
});

test("a long timeline and a long list scroll inside themselves, never the page", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixtures(page);
  state.events = Array.from({ length: 80 }, (_, i) => own(`Step ${i}`, `s${i}`, delivery("read", { read_at: ago(1_000) })));
  state.others = Array.from({ length: 30 }, (_, i) => session({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, launch_name: `Agent ${i}`, preview: { summary: "Done", cursor: 1, created_at: ago(1_000) } }));
  await open(page);
  const timeline = page.getByRole("region", { name: "Session timeline" });
  await expect(page.getByRole("article").filter({ hasText: "Step 79" })).toBeVisible();
  expect(await timeline.evaluate((element) => element.scrollHeight > element.clientHeight * 3)).toBe(true);
  expect(await overflow(page)).toEqual({ main: 0, document: 0 });
});

test("a table wider than a phone scrolls in its own box, also with the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await fixtures(page);
  const text = "| State | Contract test | Provider answer | Ledger entry | Owner |\n|---|---|---|---|---|\n| requested | refund.requested.spec | 202 Accepted | reserved | payments |";
  state.events = [{ cursor: ++cursor, session_id: ID, type: "assistant_message", source: "engine", payload: { text }, created_at: ago(5_000) }];
  await open(page);
  const table = page.getByRole("article").locator("table");
  await expect(table).toHaveAttribute("tabindex", "0");
  await table.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  const timeline = page.getByRole("region", { name: "Session timeline" });
  expect(await timeline.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
});

test("Enter sends the message and Shift+Enter adds a line", async ({ page }) => {
  const state = await fixtures(page);
  await open(page);
  const input = page.locator("#portal-composer");
  await input.fill("First line");
  await input.press("Shift+Enter");
  await input.pressSequentially("second line");
  await expect(input).toHaveValue("First line\nsecond line");
  expect(state.posts.filter((post) => post.path.endsWith("/messages"))).toHaveLength(0);
  await expect(page.locator("#portal-composer-hint")).toContainText("Enter sends · Shift+Enter adds a line");
  await input.press("Enter");
  await expect.poll(() => state.posts.filter((post) => post.path.endsWith("/messages")).length).toBe(1);
  expect(state.posts.find((post) => post.path.endsWith("/messages"))?.body.content).toBe("First line\nsecond line");
});

test.describe("on a touch keyboard", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("Enter adds a line and the arrow sends", async ({ page }) => {
    const state = await fixtures(page);
    await open(page);
    const input = page.locator("#portal-composer");
    await input.fill("First line");
    await input.press("Enter");
    await expect(input).toHaveValue("First line\n");
    expect(state.posts.filter((post) => post.path.endsWith("/messages"))).toHaveLength(0);
    await input.pressSequentially("second line");
    await detail(page).getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.posts.filter((post) => post.path.endsWith("/messages")).length).toBe(1);
  });
});

test("the conversation list folds to icons, keeps the choice after a reload and still opens a row", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixtures(page);
  state.others = [session({ id: "55555555-5555-4555-8555-555555555555", launch_name: "Edda" })];
  await open(page);
  const list = page.getByRole("region", { name: "Conversation list" });
  const width = async () => (await list.boundingBox())!.width;
  expect(await width()).toBeGreaterThan(300);
  await list.getByRole("button", { name: "Collapse conversation list" }).click();
  await expect.poll(width).toBeLessThan(90);
  await expect(list.getByRole("textbox", { name: "Find a conversation" })).toHaveCount(0);
  await page.reload();
  await expect(list.getByRole("button", { name: "Expand conversation list" })).toBeVisible({ timeout: 15_000 });
  // The row keeps its name for assistive technology and as a tooltip.
  const edda = list.getByRole("button", { name: /Edda/ });
  await expect(edda).toHaveAttribute("title", /^Edda · build-02/);
  await expect(edda.locator("[data-rail-name]")).toHaveText("Edda");
  await edda.click();
  await expect(page.getByRole("heading", { name: "Edda", level: 2 })).toBeVisible();
  expect((await new AxeBuilder({ page }).include("#conversation-list-items").analyze()).violations).toEqual([]);
  await list.getByRole("button", { name: "Expand conversation list" }).click();
  await expect.poll(width).toBeGreaterThan(300);
});
