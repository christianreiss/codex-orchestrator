import { ownerStream } from "./owner-stream";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSessionRow } from "../src/lib/api/agentSessions";
import { withServerFields } from "./agent-server-fields";
import { fixture as adminFixture } from "./admin-fixtures";

/** The Agents list's kind filter (AGT-1): All · Agents · Groups · Projects · Server, Needs you under every kind, the built-in group All. */
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ID = { question: "10000000-0000-4000-8000-000000000001", blocker: "10000000-0000-4000-8000-000000000002", ready: "10000000-0000-4000-8000-000000000004" };
const ROOM = {
  all: "20000000-0000-4000-8000-0000000000a1",
  release: "20000000-0000-4000-8000-000000000001",
  idle: "20000000-0000-4000-8000-000000000002",
  project: "20000000-0000-4000-8000-000000000003",
  chat: "20000000-0000-4000-8000-000000000004",
  oldConference: "20000000-0000-4000-8000-000000000005",
};

function agent(id: string, name: string, patch: Partial<AgentSessionRow> = {}): AgentSessionRow {
  return {
    id, engine: "codex", launch_name: name, host_id: 1, host: "build-02.example.org", username: "operator", cwd: "/srv/fleet",
    invocation_kind: "interactive", upstream_session_id: null, status: "active", presence: "listening", relay_ready: true, relay_enabled: true,
    relay_heartbeat_at: ago(2_000), active_turn_id: null, active_turn_started_at: null, started_at: ago(3_600_000), heartbeat_at: ago(1_000),
    last_event_at: ago(60_000), attention: null, ended_at: null, expires_at: null, close_requested_at: null, close: null, read_only: false,
    pending_prompt: null, preview: { summary: `${name} finished the checks`, cursor: 1, created_at: ago(60_000) },
    work: { task: null, branch: null, target_branch: null, declared_paths: [], worktree_path: null, address: null, address_alias: null },
    ...patch,
  };
}
const agents = (): AgentSessionRow[] => [
  agent(ID.question, "Quinn", { pending_prompt: { id: "prompt-1", version: 4, question: "Deploy this change?", answer_mode: "buttons", options: [], choices: [{ label: "Approve", value: "approve" }, { label: "Reject", value: "reject" }], created_at: ago(120_000) } }),
  agent(ID.blocker, "Bea", { notices: [{ id: "n1", severity: "blocker", summary: "Cannot reach the database", since: ago(30_000) }] }),
  agent(ID.ready, "Rita"),
];

const member = (id: string, name: string, reachable: boolean) => ({ id, name, engine: "codex", session_id: null, reachable, role: "member" });
const room = (id: string, kind: string, title: string, patch: Record<string, unknown> = {}) => ({
  id, kind, title, description: "", status: "open", created_at: ago(86_400_000), members: [member("m1", "Rita", true), member("m2", "Olga", false)],
  online_count: 1, member_count: 2, working_count: 0, unread: 0, last_activity_at: ago(5_000), ...patch,
});
const ALL = room(ROOM.all, "group", "All", { slug: "all", builtin: "all", online_count: 1, member_count: 2, description: "Announcements from the operator to every agent that is online." });
const RELEASE = room(ROOM.release, "group", "Release team", { slug: "release", last_event: { id: "e", at: ago(5_000), author_name: "Rita", kind: "chat", snippet: "Checks are green" } });
const IDLE = room(ROOM.idle, "group", "Idle group", { slug: "idle", online_count: 0, members: [member("m2", "Olga", false)], member_count: 1 });
const PROJECT = room(ROOM.project, "project", "Fleet project", { members: [member("m1", "Rita", true)], member_count: 1 });
const CHAT = room(ROOM.chat, "group", "Standup room", { slug: "chat-4d2f" });
const OLD = room(ROOM.oldConference, "conference", "Old review", { status: "adjourned", online_count: 0, members: [] });

/** What the server returns for `view` and `filter`: the same partition the API applies before paging. */
const rooms = (view: string, filter: string | null) => {
  if (view === "live") return filter === "groups" ? [ALL, RELEASE] : filter === "projects" ? [PROJECT, CHAT] : [ALL, RELEASE, PROJECT, CHAT];
  if (view === "all") return filter === "groups" ? [ALL, RELEASE, IDLE] : [];
  return filter === "projects" ? [OLD] : [OLD];
};

type Options = { manage?: boolean; reveal?: boolean };
async function fixture(page: Page, options: Options = {}) {
  const manage = options.manage ?? true, reveal = options.reveal ?? true;
  const state = { chats: [] as string[], published: [] as Record<string, unknown>[], serverReads: 0 };
  await page.routeWebSocket("**/inbox-ws", (ws) => ownerStream(ws));
  await page.addInitScript(() => {
    class Feed extends EventTarget { constructor(_url: string) { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); } close() {} }
    window.EventSource = Feed as unknown as typeof EventSource;
  });
  await page.route("**/admin/**", async (route) => {
    const req = route.request();
    if (!req.headers().accept?.includes("application/json")) return route.continue();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["agent_portal.read", "agent_messaging.read", "agent_portal.manage", ...(reveal ? ["agent_portal.reveal_transcript", "agent_messaging.reveal_content"] : []), ...(manage ? ["agent_messaging.manage"] : [])] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: ago(0), dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: true, url: new URL("/inbox-ws", req.url()).href.replace(/^http/, "ws") });
    if (path === "/admin/host-daemons") return json({ hosts: [] });
    if (path === "/admin/topology") return json(adminFixture(path));
    if (path === "/admin/agent-sessions") return json({ enabled: true, generated_at: ago(0), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60 }, sessions: withServerFields(agents()) });
    if (path === "/admin/agent-messaging/chats") {
      const view = url.searchParams.get("view") ?? "", filter = url.searchParams.get("filter");
      state.chats.push(`${view}${filter ? `:${filter}` : ""}`);
      return json({ enabled: true, rooms: rooms(view, filter), has_more: false, next_offset: null });
    }
    if (path === "/admin/agent-messaging/chats/read") {
      const body = req.postDataJSON() as { room_id: string };
      const found = [ALL, RELEASE, IDLE, PROJECT, CHAT, OLD].find((r) => r.id === body.room_id) ?? ALL;
      return json({ room: found, events: [{ id: "ev1", created_at: ago(60_000), actor: "agent:server", name: "Server", content: "Maintenance window at noon.", kind: "publication", attachments: [] }], next_before: null, pinned: [] });
    }
    if (path === "/admin/agent-messaging/publish" && req.method() === "POST") {
      state.published.push(req.postDataJSON());
      return json({ publication_id: "p1", topic: "group:all", created: true, recipient_count: 2, deliveries: [], skipped: [] });
    }
    if (path === "/admin/agent-messaging/messages/read" && req.method() === "POST") {
      state.serverReads++;
      const message = (id: string, sender: string, content: string) => ({ id, conversation_id: `c-${id}`, sequence: 1, kind: "presence_notice", status: "completed", created_at: ago(120_000), content_bytes: content.length, content,
        sender: { id: sender === "server" ? "00000000-0000-4000-8000-000000000001" : "agent-1", engine: sender, name: sender === "server" ? "Server" : "Rita", address: "agent:x" }, target: { id: "t", engine: "codex", name: "Quinn", address: "agent:t" } });
      return json({ messages: [message("s1", "server", "QUOTA/1 account switched to the second Claude account"), message("s2", "codex", "A peer message that is not the server's")] });
    }
    if (path.endsWith("/events")) return json({ events: [], next_cursor: 0 });
    return json({});
  });
  return state;
}

const main = (page: Page) => page.getByRole("region", { name: "Conversation list" });
/** The kind is the first question of the one filter menu; a choice applies at once. */
const filterButton = (page: Page) => main(page).getByRole("button", { name: /^Filter conversations/ });
const kinds = (page: Page) => page.getByRole("radiogroup", { name: "Show" });
const kindChoice = (page: Page, name: string) => kinds(page).getByRole("radio", { name, exact: true });
async function chooseKind(page: Page, name: string) {
  await filterButton(page).click();
  await kindChoice(page, name).click();
  await page.keyboard.press("Escape");
  await expect(kinds(page)).toHaveCount(0);
}
/** A narrowed list names its kind in a chip that removes it. */
const kindChip = (page: Page, name: string) => main(page).getByRole("button", { name: `${name}, remove filter`, exact: true });
const recentHeading = (page: Page) => main(page).getByRole("button", { name: /^Recent( \d+)?$/ });
const sectionList = (page: Page, name: string) => page.getByRole("list", { name: new RegExp(`^${name} \\d+$`) });
async function openAgents(page: Page, query = "") {
  await page.goto(`/admin/agents${query}`);
  await expect(page.getByRole("heading", { name: "Agents", exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
}
const serious = async (page: Page, capture?: string) => {
  const { violations } = await new AxeBuilder({ page }).analyze();
  if (capture) writeFileSync(capture.replace(/\.png$/, ".axe.json"), JSON.stringify(violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target.join(" ")) })), null, 2));
  return violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")).map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
};

test("the kind filter narrows one list, lives in the URL and survives Back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await openAgents(page, "?session=" + ID.ready);
  // One list: no tab roles anywhere, five labelled choices, All is the default.
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(filterButton(page)).toHaveAccessibleName("Filter conversations");
  await filterButton(page).click();
  await expect(kinds(page).getByRole("radio")).toHaveCount(5);
  for (const name of ["All", "Agents", "Groups", "Projects", "Server"]) await expect(kindChoice(page, name)).toBeVisible();
  await expect(kindChoice(page, "All")).toBeChecked();
  await kindChoice(page, "Groups").click();
  await expect(page).toHaveURL(/kind=groups/);
  await expect(kindChoice(page, "Groups")).toBeChecked();
  await kindChoice(page, "Projects").click();
  await expect(page).toHaveURL(/kind=projects/);
  await page.keyboard.press("Escape");
  await expect(kindChip(page, "Projects")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/kind=groups/);
  await expect(kindChip(page, "Groups")).toBeVisible();
  await page.reload();
  await expect(kindChip(page, "Groups")).toBeVisible();
  await expect(filterButton(page)).toHaveAccessibleName("Filter conversations, 1 set");
  // All removes the parameter and keeps the open conversation.
  await chooseKind(page, "All");
  await expect(kindChip(page, "Groups")).toHaveCount(0);
  await expect(page).not.toHaveURL(/kind=/);
  await expect(page).toHaveURL(new RegExp(`session=${ID.ready}`));
});

test("each kind lists its own rows", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  await openAgents(page, "?kind=agents");
  const rows = main(page);
  await expect(rows.locator(`#client-${ID.ready}`)).toBeVisible();
  await expect(rows.locator("[id^=room-]")).toHaveCount(0);
  // Rooms of other kinds are not even requested while Agents shows.
  await chooseKind(page, "Groups");
  await expect(rows.locator(`#room-${ROOM.all}`)).toContainText("All");
  await expect(rows.locator(`#room-${ROOM.release}`)).toContainText("Release team");
  await expect(rows.locator(`#room-${ROOM.project}`)).toHaveCount(0);
  await expect(rows.locator(`#room-${ROOM.chat}`)).toHaveCount(0);
  await expect(rows.locator(`#client-${ID.ready}`)).toHaveCount(0);
  // Recent holds the groups that are not live, idle ones included.
  await expect(rows.locator(`#room-${ROOM.idle}`)).toHaveCount(0);
  await recentHeading(page).click();
  const recent = sectionList(page, "Recent");
  await expect(recent.locator(`#room-${ROOM.idle}`)).toContainText("Idle group");
  await expect(recent.locator(`#room-${ROOM.all}`)).toHaveCount(0);
  await chooseKind(page, "Projects");
  await expect(recent.locator(`#room-${ROOM.oldConference}`)).toBeVisible();
  await expect(rows.locator(`#room-${ROOM.idle}`)).toHaveCount(0);
  await recentHeading(page).click();
  await expect(rows.locator(`#room-${ROOM.oldConference}`)).toHaveCount(0);
  await expect(rows.locator(`#room-${ROOM.project}`)).toContainText("Fleet project");
  await expect(rows.locator(`#room-${ROOM.chat}`)).toContainText("Standup room");
  await expect(rows.locator(`#room-${ROOM.release}`)).toHaveCount(0);
  await expect(rows.locator(`#room-${ROOM.all}`)).toHaveCount(0);
  expect(state.chats).toEqual(expect.arrayContaining(["live:groups", "all:groups", "live:projects"]));
  // Server: one read-only stream row, no conversation rows.
  await chooseKind(page, "Server");
  await expect(rows.locator("#server-stream-row")).toContainText("Server messages");
  await expect(rows.locator(`#client-${ID.ready}, [id^=room-]`)).toHaveCount(0);
  // All is the unfiltered list: agents and rooms of every kind, as before.
  await chooseKind(page, "All");
  await expect(rows.locator(`#client-${ID.ready}`)).toBeVisible();
  for (const id of [ROOM.all, ROOM.release, ROOM.project, ROOM.chat]) await expect(rows.locator(`#room-${id}`)).toBeVisible();
});

test("Needs you stays visible under every kind", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await openAgents(page, "?session=" + ID.ready);
  // Agents and All list the waiting agents themselves; the count sits on Agents only.
  for (const query of ["", "?kind=agents"]) {
    await openAgents(page, query + (query ? "&" : "?") + "session=" + ID.ready);
    await expect(sectionList(page, "Needs you").locator("li")).toHaveCount(2);
  }
  await filterButton(page).click();
  await expect(kinds(page).locator("label").filter({ hasText: /^\s*Agents/ })).toContainText("2 need you");
  await expect(kinds(page).getByText(/needs? you/)).toHaveCount(1);
  await page.keyboard.press("Escape");
  // The empty pane does not claim that they lead a list they are not in, and leaves the count to the list (INT-7).
  await openAgents(page, "?kind=groups");
  const pane = page.getByRole("region", { name: "Conversation view" });
  await expect(pane.getByRole("heading", { name: "Choose a conversation" })).toBeVisible();
  await expect(pane).not.toContainText("need you");
  // Every other kind keeps the place and says where the waiting agents are.
  for (const kind of ["groups", "projects", "server"]) {
    await openAgents(page, `?kind=${kind}&session=${ID.ready}`);
    const hint = page.locator("[data-other-needs]");
    await expect(hint).toContainText("2 agents need you");
    await expect(sectionList(page, "Needs you")).toHaveCount(0);
  }
  await page.locator("[data-other-needs]").getByRole("button", { name: "Show agents" }).click();
  await expect(page).toHaveURL(/kind=agents/);
  await expect(sectionList(page, "Needs you").locator("li")).toHaveCount(2);
});

test("a kind filter keeps the list from opening the first waiting agent by itself", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await page.goto("/admin/agents?kind=agents");
  await expect(sectionList(page, "Needs you").locator("li")).toHaveCount(2);
  await expect(page).not.toHaveURL(/session=/);
});

test("the Server kind opens a read-only stream of what the server sent", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  await openAgents(page, "?kind=server");
  await page.locator("#server-stream-row").click();
  await expect(page).toHaveURL(/stream=server/);
  const pane = page.locator("#server-stream");
  await expect(pane.getByRole("heading", { name: "Server messages" })).toBeVisible();
  await expect(pane).toContainText("account switched to the second Claude account");
  // Only what the server sent: a peer's message in the same listing is not part of the stream.
  await expect(pane).not.toContainText("A peer message that is not the server's");
  await expect(pane.getByRole("textbox")).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /send|reply/i })).toHaveCount(0);
  expect(state.serverReads).toBe(1);
  // Read once, never polled or re-read by list events.
  await page.reload();
  await expect(pane).toContainText("QUOTA/1");
  // Settled: nothing re-reads it by itself. Refresh is the only way to read again.
  const settled = state.serverReads;
  await page.waitForTimeout(600);
  expect(state.serverReads).toBe(settled);
  await pane.getByRole("button", { name: "Refresh server messages" }).click();
  await expect.poll(() => state.serverReads).toBeGreaterThan(settled);
  await page.goBack();
  await page.goBack();
  await expect(page).not.toHaveURL(/stream=/);
});

test("the group All shows its composer only to an operator who may manage messaging", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  await openAgents(page, `?kind=groups&room=${ROOM.all}`);
  await expect(page.locator("[data-builtin-group]")).toContainText("Built-in group");
  const form = page.getByRole("form", { name: "Announce to all agents" });
  await expect(form).toBeVisible();
  // It is not the room composer: no recipients, no "ask everyone to answer".
  await expect(page.getByRole("button", { name: /choose recipients/ })).toHaveCount(0);
  await expect(form).toContainText("not woken");
  // One keystroke would reach every online agent: a bare Enter only adds a line, and the form names the key that sends.
  await expect(form).toContainText("Ctrl/⌘+Enter sends.");
  await form.getByRole("textbox").fill("Maintenance window at noon.");
  await form.getByRole("textbox").press("Enter");
  await expect(form.getByRole("textbox")).toHaveValue("Maintenance window at noon.\n");
  expect(state.published).toHaveLength(0);
  await form.getByRole("textbox").press("Backspace");
  await form.getByRole("textbox").press("Control+Enter");
  await expect.poll(() => state.published.length).toBe(1);
  expect(state.published[0]).toMatchObject({ topic: "group:all", content: "Maintenance window at noon." });
  await expect(form).toContainText("Delivered to 2 online agents.");
  // Another group keeps the room composer.
  await openAgents(page, `?kind=groups&room=${ROOM.release}`);
  await expect(page.getByRole("form", { name: "Announce to all agents" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message this conversation" })).toBeVisible();
});

test("without the messaging manage capability the group All has no composer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { manage: false });
  await openAgents(page, `?kind=groups&room=${ROOM.all}`);
  await expect(page.locator("[data-builtin-group]")).toBeVisible();
  await expect(page.getByRole("form", { name: "Announce to all agents" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: /Announcement|Message this conversation/ })).toHaveCount(0);
});

test("a refused announcement says why and keeps the draft", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await page.route("**/admin/agent-messaging/publish", (route) => route.fulfill({ status: 409, json: { status: "error", code: "agent_messaging_group_builtin", message: "The group all is built in" } }));
  await openAgents(page, `?kind=groups&room=${ROOM.all}`);
  const form = page.getByRole("form", { name: "Announce to all agents" });
  await form.getByRole("textbox").fill("Hello fleet");
  await form.getByRole("button", { name: "Send" }).click();
  await expect(form.getByRole("alert")).toContainText("Not sent");
  await expect(form.getByRole("textbox")).toHaveValue("Hello fleet");
});

test("an announcement whose answer was lost is sent again as the same one, also after All was left", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  let lost = 2;
  await page.route("**/admin/agent-messaging/publish", (route) => {
    if (!lost) return route.fallback();
    lost--;
    state.published.push(route.request().postDataJSON());
    return route.abort("failed");
  });
  await openAgents(page, `?kind=groups&room=${ROOM.all}`);
  const form = page.getByRole("form", { name: "Announce to all agents" });
  const field = form.getByRole("textbox");
  await field.fill("Maintenance at noon");
  await form.getByRole("button", { name: "Send", exact: true }).click();
  const retry = form.getByRole("button", { name: "Retry send" });
  await expect(retry).toBeVisible();
  await page.locator(`#room-${ROOM.release}`).click();
  await expect(form).toHaveCount(0);
  await page.locator(`#room-${ROOM.all}`).click();
  await expect(field).toHaveValue("Maintenance at noon");
  await retry.click();
  await expect.poll(() => state.published.length).toBe(2);
  expect(state.published[1]).toEqual(state.published[0]);
  // Changed, it is another announcement.
  await field.fill("Maintenance at one");
  await form.getByRole("button", { name: "Send", exact: true }).click();
  await expect(form).toContainText("Delivered to 2 online agents.");
  await expect(field).toHaveValue("");
  expect(state.published[2]).toMatchObject({ content: "Maintenance at one" });
  expect(state.published[2].client_message_id).not.toBe(state.published[0].client_message_id);
});

test("on a phone the kind waits behind the filter button and the first row stays within 200 px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await openAgents(page);
  await expect(kinds(page)).toHaveCount(0);
  const first = await main(page).locator("li").first().boundingBox();
  expect(first!.y).toBeLessThanOrEqual(200);
  await filterButton(page).click();
  // The menu fits the screen, nothing scrolls sideways.
  const menu = (await page.locator("[data-popover-content]").boundingBox())!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await kindChoice(page, "Groups").click();
  await expect(page).toHaveURL(/kind=groups/);
  await page.keyboard.press("Escape");
  // A narrowed list says so and carries its way back; the button counts what is set.
  await expect(filterButton(page)).toHaveAccessibleName("Filter conversations, 1 set");
  await kindChip(page, "Groups").click();
  await expect(page).not.toHaveURL(/kind=/);
});

// Captures and Axe for the kind filter: list under each kind and the group All, light and dark, 1440 and 390 px.
const SHOTS = process.env.AGENTS_KIND_SHOTS ?? "";
for (const width of [1440, 390]) {
  for (const scheme of ["light", "dark"] as const) {
    test(`kind filter captures ${width}px ${scheme}`, async ({ browser, baseURL }) => {
      test.skip(!SHOTS, "captures run with AGENTS_KIND_SHOTS=<dir>");
      mkdirSync(SHOTS, { recursive: true });
      const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: width < 1024, colorScheme: scheme });
      const page = await context.newPage();
      await fixture(page);
      const findings: string[] = [];
      const capture = async (name: string) => {
        await page.waitForFunction(() => document.getAnimations().every((a) => !(a.timeline instanceof DocumentTimeline) || a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));
        const file = join(SHOTS, `kind-${name}-${width}-${scheme}.png`);
        await page.screenshot({ path: file, fullPage: true });
        findings.push(...(await serious(page, file)).map((f) => `${name}: ${f}`));
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${name} scrolls sideways`).toBeLessThanOrEqual(0);
      };
      for (const kind of ["all", "agents", "groups", "projects", "server"]) {
        await page.goto(kind === "all" ? "/admin/agents" : `/admin/agents?kind=${kind}`);
        await expect(page.getByRole("heading", { name: "Agents", exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
        if (kind !== "all") await expect(kindChip(page, kind[0].toUpperCase() + kind.slice(1))).toBeVisible();
        await page.waitForTimeout(300);
        await capture(`list-${kind}`);
      }
      await page.goto(`/admin/agents?kind=groups&room=${ROOM.all}`);
      await expect(page.getByRole("form", { name: "Announce to all agents" })).toBeVisible({ timeout: 15_000 });
      await capture("group-all");
      await page.goto(`/admin/agents?kind=server&stream=server`);
      await expect(page.locator("#server-stream")).toContainText("QUOTA/1", { timeout: 15_000 });
      await capture("server-stream");
      await context.close();
      expect(findings).toEqual([]);
    });
  }
}
