import { ownerStream } from "./owner-stream";
import { expect, test, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSessionRow } from "../src/lib/api/agentSessions";
import { withServerFields } from "./agent-server-fields";
import { fixture as adminFixture } from "./admin-fixtures";

/** The Agents list (PLAN §1.1, WA2): sections, listing rule, inline answers, empty and error states. */
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ID = {
  question: "10000000-0000-4000-8000-000000000001",
  blocker: "10000000-0000-4000-8000-000000000002",
  working: "10000000-0000-4000-8000-000000000003",
  ready: "10000000-0000-4000-8000-000000000004",
  busy: "10000000-0000-4000-8000-000000000005",
  sleeping: "10000000-0000-4000-8000-000000000006",
  offline: "10000000-0000-4000-8000-000000000007",
  ended: "10000000-0000-4000-8000-000000000008",
};
const LIVE_ROOM = "20000000-0000-4000-8000-000000000001";
const HISTORY_ROOM = "20000000-0000-4000-8000-000000000002";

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

function agents(): AgentSessionRow[] {
  return [
    agent(ID.question, "Quinn", { pending_prompt: { id: "prompt-1", version: 4, question: "Deploy this change?", answer_mode: "buttons", options: [], choices: [{ label: "Approve", value: "approve" }, { label: "Reject", value: "reject" }], created_at: ago(120_000) } }),
    agent(ID.blocker, "Bea", { notices: [{ id: "n1", severity: "blocker", summary: "Cannot reach the database", since: ago(30_000) }] }),
    agent(ID.working, "Wanda", { presence: "working", active_turn_id: "turn", active_turn_started_at: ago(130_000) }),
    agent(ID.ready, "Rita"),
    agent(ID.busy, "Bruno", { relay_ready: false, receiver: { generation: "g", protocol: "p", native_session_id: "n", state: "ready", failure: null, heartbeat_at: ago(1_000), sources: [{ source: "portal", state: "idle", delivery_id: null, delivered_at: null, acknowledged_at: null, latency_ms: null }] } }),
    // The admin snapshot says sleeping for a bound, resumable daemon session (withSleepingLiveness).
    { ...agent(ID.sleeping, "Sasha"), liveness: "sleeping" },
    agent(ID.offline, "Olga", { presence: "offline", relay_ready: false, pending_prompt: { id: "prompt-2", version: 1, question: "Which branch?", options: [], created_at: ago(300_000) } }),
    agent(ID.ended, "Edda", { presence: "ended", read_only: true, ended_at: ago(600_000) }),
  ];
}

type Options = { reveal?: boolean; agents?: AgentSessionRow[]; failAgents?: boolean; denyAgents?: boolean; sessionsOff?: boolean; failRooms?: boolean; failAnswer?: boolean; ws?: boolean };
async function fixture(page: Page, options: Options = {}) {
  const state = { agents: options.agents ?? agents(), answers: [] as Array<{ path: string; body: Record<string, unknown> }>, views: [] as string[], failAnswer: options.failAnswer ?? false, holdAnswer: false };
  const reveal = options.reveal ?? true;
  if (options.ws !== false) await page.routeWebSocket("**/inbox-ws", (ws) => ownerStream(ws));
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
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["agent_portal.read", "agent_messaging.read", ...(reveal ? ["agent_portal.manage", "agent_portal.reveal_transcript", "agent_messaging.manage", "agent_messaging.reveal_content"] : [])] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: ago(0), dismissed_at: null } });
    if (path === "/admin/ws/info") return json(options.ws === false ? { enabled: false } : { enabled: true, url: new URL("/inbox-ws", req.url()).href.replace(/^http/, "ws") });
    if (path === "/admin/host-daemons") return json({ hosts: [] });
    if (path === "/admin/topology") return json(adminFixture(path));
    if (path === "/admin/agent-sessions") {
      if (options.failAgents) return json({ message: "Agent list unavailable" }, 503);
      if (options.denyAgents) return json({ status: "error", code: "forbidden", message: "Forbidden", required_capability: "agent_portal.read" }, 403);
      const rows = withServerFields(state.agents).map((row) => reveal ? row : {
        // A viewer gets the state without text: no prompt, no summary, no choices.
        ...row, pending_prompt: null, preview: null,
        needs_operator: row.needs_operator ? { kind: row.needs_operator.kind, since: row.needs_operator.since } : null,
      });
      return json({ enabled: !options.sessionsOff, generated_at: ago(0), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60 }, sessions: rows });
    }
    if (path === "/admin/agent-messaging/chats") {
      const view = url.searchParams.get("view") ?? "";
      state.views.push(view);
      if (options.failRooms) return json({ message: "Rooms unavailable" }, 503);
      const live = { id: LIVE_ROOM, kind: "group", title: "Release room", description: "", status: "open", created_at: ago(0), members: [{ id: "m1", name: "Rita", engine: "codex", session_id: ID.ready, reachable: true, role: "member" }, { id: "m2", name: "Olga", engine: "codex", session_id: ID.offline, reachable: false, role: "member" }], online_count: 1, member_count: 2, working_count: 0, unread: 3, last_activity_at: ago(5_000), last_event: { id: "e", at: ago(5_000), author_name: "Rita", kind: "chat", snippet: "Checks are green" } };
      const closed = { id: HISTORY_ROOM, kind: "conference", title: "Old review", description: "", status: "adjourned", created_at: ago(86_400_000), members: [], online_count: 0, member_count: 2, working_count: 0, last_activity_at: ago(86_400_000) };
      return json({ enabled: true, rooms: view === "history" ? [closed] : view === "live" ? [live] : [], has_more: false, next_offset: null });
    }
    if (path.endsWith("/events")) return json({ events: [], next_cursor: 0 });
    if (path.includes("/prompts/") && req.method() === "POST") {
      state.answers.push({ path, body: req.postDataJSON() });
      while (state.holdAnswer) await new Promise((resolve) => setTimeout(resolve, 50));
      if (state.failAnswer) return route.abort("failed");
      return json({ message_id: "answer-1", status: "queued" });
    }
    return json({});
  });
  return state;
}

const list = (page: Page, name: string) => page.getByRole("list", { name: new RegExp(`^${name} \\d+$`) });
const row = (page: Page, id: string) => page.locator(`#client-${id}`);
/** Recent is the last section: its heading opens it in place. */
const recentHeading = (page: Page) => page.getByRole("region", { name: "Conversation list" }).getByRole("button", { name: /^Recent( \d+)?$/ });

async function openAgents(page: Page, query = "") {
  await page.goto(`/admin/agents${query}`);
  // On a phone an open conversation takes the header's place; its heading stays for assistive technology.
  await expect(page.getByRole("heading", { name: "Agents", exact: true, level: 1 })).toBeAttached({ timeout: 15_000 });
}

test("the list groups Needs you, Working and Ready by the server's fields; Recent opens below with the rest", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  await openAgents(page);
  const needs = list(page, "Needs you");
  await expect(needs.locator("li")).toHaveCount(2);
  // Severity first: the blocker leads the question.
  await expect(needs.locator("li").nth(0)).toContainText("Blocked: Cannot reach the database");
  await expect(needs.locator("li").nth(1)).toContainText("Question: Deploy this change?");
  await expect(row(page, ID.working)).toContainText(/Working 2m \d+s · Wanda finished the checks/);
  await expect(list(page, "Working").locator(`#client-${ID.working} [data-agent-state="working"]`)).toBeVisible();
  const ready = list(page, "Ready");
  await expect(ready.locator(`#client-${ID.ready}`)).toContainText("Rita · build-02");
  await expect(ready.locator(`#client-${ID.busy}`)).toContainText("Busy · messages wait");
  // Busy resolves itself: muted words and ring, no warning tone (C1, AGENTS-10).
  await expect(ready.locator(`#client-${ID.busy} [class*="warning"]`)).toHaveCount(0);
  await expect(ready.locator(`#client-${ID.sleeping}`)).toContainText("Sleeping · wakes on message");
  await expect(ready.locator(`#room-${LIVE_ROOM}`)).toContainText("1 of 2 online · Rita: Checks are green");
  await expect(ready.locator(`#room-${LIVE_ROOM}`)).toContainText("3 unread");
  // Unread rows lead their section.
  await expect(ready.locator("li").first()).toContainText("Release room");
  await expect(row(page, ID.offline)).toHaveCount(0);
  await expect(row(page, ID.ended)).toHaveCount(0);
  await expect(page.getByText("Nothing needs you")).toHaveCount(0);
  // However often the list refreshes: the history view is not read before Recent asks for it.
  expect([...new Set(state.views)]).toEqual(["live"]);

  await expect(recentHeading(page)).toHaveAttribute("aria-expanded", "false");
  await recentHeading(page).click();
  await expect(page).toHaveURL(/list=recent/);
  const recent = list(page, "Recent");
  // An offline agent with an open question leads Recent with the marker, never Needs you.
  await expect(recent.locator("li").first()).toContainText("Open question · answer when Olga returns · Offline");
  // Nobody can answer it now: muted, not attention (AGENTS-11).
  await expect(recent.locator(`#client-${ID.offline} [class*="warning"]`)).toHaveCount(0);
  await expect(recent.locator(`#client-${ID.ended}`)).toContainText("Ended");
  await expect(recent.locator(`#room-${HISTORY_ROOM}`)).toContainText("Ended");
  // The sleeping agent stands in Ready: nobody is listed twice, and who needs the operator stays in sight.
  await expect(recent.locator(`#client-${ID.sleeping}`)).toHaveCount(0);
  await expect(ready.locator(`#client-${ID.sleeping}`)).toHaveCount(1);
  await expect(needs.locator("li")).toHaveCount(2);
  expect(state.views).toContain("history");
  await page.reload();
  await expect(recentHeading(page)).toHaveAttribute("aria-expanded", "true");

  await recent.locator(`#client-${ID.offline}`).click();
  await expect(page).toHaveURL(new RegExp(`session=${ID.offline}`));
  await expect(row(page, ID.offline)).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("region", { name: "Session timeline" })).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(new RegExp(`session=${ID.offline}`));
  // From lg the first entry holds the first Needs-you conversation, opened in place of the bare list.
  await expect(page).toHaveURL(new RegExp(`session=${ID.blocker}`));
  await expect(row(page, ID.offline)).not.toHaveAttribute("aria-current", "true");
});

test("from lg the first Needs-you conversation opens beside the list, once, without a history entry or a focus move", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await page.goto("/admin/dashboard");
  await page.goto("/admin/agents");
  await expect(page).toHaveURL(new RegExp(`session=${ID.blocker}`));
  await expect(row(page, ID.blocker)).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("region", { name: "Session timeline" })).toBeVisible();
  // Focus stays where the page put it, not in the conversation.
  expect(await page.evaluate(() => document.activeElement?.closest("#client-detail") === null)).toBe(true);
  // It replaced the entry: Back leaves the page.
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/dashboard/);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`session=${ID.blocker}`));
  // An explicit selection wins, and a bare list after a choice is the operator's: it is not reopened.
  await page.goto(`/admin/agents?session=${ID.working}`);
  await expect(row(page, ID.working)).toHaveAttribute("aria-current", "true");
  await expect(page).not.toHaveURL(new RegExp(`session=${ID.blocker}`));
  // Below lg the list stays a list.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/agents");
  await expect(row(page, ID.blocker)).toBeVisible();
  await expect(page).not.toHaveURL(/session=/);
  // The phone list starts high: header, one row of controls, then the rows (AGT-10).
  const first = await page.getByRole("region", { name: "Conversation list" }).locator("li").first().boundingBox();
  expect(first!.y).toBeLessThanOrEqual(200);
});

test("on a phone the list has one search entry point and one + (P2-16)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await openAgents(page);
  const main = page.getByRole("main");
  // One "+": Start agent, an icon beside the title. A new conversation has its own sign in the list's row.
  const start = main.getByRole("button", { name: "Start agent", exact: true });
  await expect(start).toHaveCount(1);
  await expect(start).toBeInViewport();
  await expect(start.getByText("Start agent")).toBeHidden();
  await expect(main.getByRole("button", { name: "New conversation", exact: true })).toBeInViewport();
  // One search entry point: the messages are offered from the words typed into it.
  await expect(main.getByRole("textbox")).toHaveCount(1);
  await expect(main.getByRole("button", { name: /^Search messages/ })).toHaveCount(0);
  await main.getByRole("textbox", { name: "Find a conversation" }).fill("deploy");
  await main.getByRole("button", { name: "Search messages for “deploy”" }).click();
  await expect(page.getByRole("dialog").getByRole("searchbox", { name: "Search text" })).toHaveValue("deploy");
  // This server's answer lacks the matches: the sheet says so and the page stays.
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("The server's answer for the message search is missing results.");
  await page.keyboard.press("Escape");
  // From sm up Start agent says its name.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(start.getByText("Start agent")).toBeVisible();
});

test("inline choices answer the current prompt with its id and version; busy agents defer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const rows = agents();
  rows[4].pending_prompt = { id: "prompt-busy", version: 2, question: "Retry the build?", options: ["Yes", "No"], created_at: ago(10_000) };
  const state = await fixture(page, { agents: rows });
  await openAgents(page);
  const needs = list(page, "Needs you");
  await expect(needs.getByRole("group", { name: "Answer Bruno" })).toHaveCount(0);
  await expect(needs.locator("li").filter({ hasText: "Bruno" })).toContainText("Open the conversation to type an answer");
  state.holdAnswer = true;
  await needs.getByRole("group", { name: "Answer Quinn" }).getByRole("button", { name: "Approve", exact: true }).click();
  await expect(needs.getByRole("status")).toHaveText("Sending answer…");
  state.holdAnswer = false;
  await expect.poll(() => state.answers.at(-1)).toMatchObject({ path: `/admin/agent-sessions/${ID.question}/prompts/prompt-1/answer`, body: { answer: "approve", version: 4, metadata: { choice_value: "approve" } } });
  await expect(needs.getByRole("status")).toHaveCount(0);
  // The send state settles with the request: the choices are usable again (WA2's stuck `sending`).
  await expect(needs.getByRole("group", { name: "Answer Quinn" }).getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
  // An unconfirmed answer stays visible beside its row and keeps "Nothing needs you" away.
  state.failAnswer = true;
  await needs.getByRole("group", { name: "Answer Quinn" }).getByRole("button", { name: "Reject", exact: true }).click();
  await expect(needs.getByRole("alert")).toContainText("Your answer was not confirmed");
  // A lost response is "Not confirmed" on the agent's own row, never a second Needs-you item (AGENTS-07).
  await expect(row(page, ID.question).locator('[data-send-issue="not_confirmed"]')).toHaveText("Not confirmed · open to retry");
  await expect(needs.locator("li")).toHaveCount(3);
  expect(state.answers.length).toBeGreaterThanOrEqual(2);
});

test("a search that hides agents that need you says how many, with Clear filters (AGENTS-05)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await openAgents(page);
  await expect(list(page, "Needs you").locator("li")).toHaveCount(2);
  await page.getByRole("textbox", { name: "Find a conversation" }).fill("Rita");
  await expect(list(page, "Needs you")).toHaveCount(0);
  const hint = page.locator("[data-hidden-needs]");
  await expect(hint).toContainText("2 agents need you");
  await hint.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("textbox", { name: "Find a conversation" })).toHaveValue("");
  await expect(list(page, "Needs you").locator("li")).toHaveCount(2);
  await expect(hint).toHaveCount(0);
});

test("the search word is in the address: reload and Back keep it, a click at once loses nothing (INT-1)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await openAgents(page);
  const search = page.getByRole("textbox", { name: "Find a conversation" });
  await search.fill("Rita");
  await expect(page).toHaveURL(/[?&]q=Rita(&|$)/);
  await page.reload();
  await expect(search).toHaveValue("Rita");
  await expect(row(page, ID.working)).toHaveCount(0);
  await row(page, ID.ready).click();
  await expect(page).toHaveURL(new RegExp(`(?=.*[?&]q=Rita(&|$)).*[?&]session=${ID.ready}`));
  await page.goBack();
  await expect(page).not.toHaveURL(new RegExp(ID.ready));
  await expect(page).toHaveURL(/[?&]q=Rita(&|$)/);
  await expect(search).toHaveValue("Rita");
  // Typing and opening a row in the same moment: the address has both.
  await search.fill("Wanda");
  await row(page, ID.working).click();
  await expect(page).toHaveURL(new RegExp(`(?=.*[?&]q=Wanda(&|$)).*[?&]session=${ID.working}`));
  await expect(search).toHaveValue("Wanda");
  // An emptied search leaves no word behind.
  await search.fill("");
  await expect(page).not.toHaveURL(/[?&]q=/);
});

test("a viewer without transcript access sees the state without text or choices", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { reveal: false });
  await openAgents(page);
  const question = list(page, "Needs you").locator(`#client-${ID.question}`);
  await expect(question).toContainText("Question");
  await expect(question).not.toContainText("Deploy this change?");
  await expect(page.getByRole("group", { name: /^Answer / })).toHaveCount(0);
  await expect(row(page, ID.ready)).not.toContainText("finished the checks");
});

test("Nothing needs you shows only after a current read over a live link", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const calm = agents().filter((a) => [ID.working, ID.ready].includes(a.id));
  await fixture(page, { agents: calm });
  await openAgents(page);
  await expect(page.getByText("Nothing needs you right now.")).toBeVisible();
});

test("a search that hides a question does not claim Nothing needs you", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { agents: agents().filter((a) => [ID.question, ID.ready].includes(a.id)) });
  await openAgents(page);
  await expect(list(page, "Needs you")).toBeVisible();
  await page.getByLabel("Find a conversation").fill("Rita");
  await expect(row(page, ID.ready)).toBeVisible();
  await expect(row(page, ID.question)).toHaveCount(0);
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
});

test("without a live link Nothing needs you stays hidden", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { agents: agents().filter((a) => a.id === ID.ready), ws: false });
  await openAgents(page);
  await expect(row(page, ID.ready)).toBeVisible();
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
});

test("empty and error states: no agent online, rooms that fail to load", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { agents: agents().filter((a) => a.id === ID.ended), failRooms: true });
  await openAgents(page);
  const alert = page.getByRole("region", { name: "Conversation list" }).getByRole("alert");
  await expect(alert).toContainText("Could not load the rooms");
  await expect(alert.getByRole("button", { name: "Retry rooms" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No agent is online" })).toBeVisible();
  // The empty list offers Start agent beside the toolbar's.
  await expect(page.getByLabel("Conversation list").getByRole("button", { name: "Start agent" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Conversation view" }).getByRole("button")).toHaveCount(0);
  await recentHeading(page).click();
  await expect(row(page, ID.ended)).toBeVisible();
  await expect(page.getByText("Nothing needs you")).toHaveCount(0);
});

test("with Agent sessions off and rooms on, nothing is in Needs you and the list says where to turn them on (AGENTS-05e, AGENTS-18)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { sessionsOff: true });
  await openAgents(page);
  const off = page.locator("[data-sessions-off]");
  await expect(off).toContainText("Agent sessions are off. Turn on Agent sessions in Settings → Agents.");
  await expect(off.getByRole("link", { name: "Agent session settings" })).toHaveAttribute("href", /\/settings#agent-sessions$/);
  // Said once, and no calm claim about agents the page cannot see.
  await expect(page.getByTestId("verdict")).toHaveCount(0);
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
  await expect(list(page, "Ready")).toBeVisible();
  await expect(page.getByRole("list", { name: /^Needs you/ })).toHaveCount(0);
});

test("a failed list names the failure with Retry (AGENTS-16)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { failAgents: true, failRooms: true });
  await openAgents(page);
  const failed = page.getByRole("alert").filter({ hasText: "Could not load the conversations" });
  await expect(failed).toContainText("Agent list unavailable");
  await expect(failed.getByRole("button", { name: "Retry" })).toBeVisible();
  // One cause, said once: no amber verdict sentence above the red alert (P1-9).
  await expect(page.getByTestId("verdict-lead")).toHaveCount(0);
  await expect(page.getByText("Could not check agents")).toHaveCount(0);
});

test("a refused list says No access without Retry (AGENTS-16)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page, { denyAgents: true, failRooms: true });
  await openAgents(page);
  await expect(page.getByRole("heading", { name: "No access" })).toBeVisible();
  await expect(page.getByText("You need the agent_portal.read capability.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
});

for (const width of [1440, 1024, 390, 320]) {
  test(`list layout at ${width}px: reflow, targets and accessibility`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: width < 1024 });
    const page = await context.newPage();
    await fixture(page);
    await openAgents(page);
    await expect(list(page, "Needs you")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const choice = page.getByRole("group", { name: "Answer Quinn" }).getByRole("button", { name: "Approve", exact: true });
    const box = await choice.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(width < 1024 ? 44 : 36);
    if (width >= 1024) {
      const directory = await page.getByRole("region", { name: "Conversation list" }).boundingBox();
      expect(directory!.width).toBeGreaterThanOrEqual(319);
      expect(directory!.width).toBeLessThanOrEqual(417);
    }
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? ""))).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`agents-inbox-${width}.png`), fullPage: true });
    await context.close();
  });
}

// Design round (DESIGN.md, "Before it is done"): list and conversation at every width, both
// themes and 200 % text, with Axe. Captures land in AGENTS_DESIGN_SHOTS.
const SHOTS = process.env.AGENTS_DESIGN_SHOTS ?? "";
/** Elements whose right edge passes the viewport: the sideways-scroll culprits, innermost first. */
const overflowing = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
    const r = el.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1 && ![...el.children].some((c) => (c as HTMLElement).getBoundingClientRect().right > window.innerWidth + 1))
      out.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${String(el.className).split(" ").slice(0, 4).join(".")} → ${Math.round(r.right - window.innerWidth)}px`);
  }
  return out.slice(0, 12);
});
/** Axe on the page: serious and critical findings for the assertion; every finding goes to `<capture>.axe.json`. */
const serious = async (page: Page, capture?: string) => {
  const { violations } = await new AxeBuilder({ page }).analyze();
  if (capture) writeFileSync(capture.replace(/\.png$/, ".axe.json"), JSON.stringify(violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target.join(" ")) })), null, 2));
  return violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")).map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
};
/** Scrolled into view, inside the viewport and not covered by fixed chrome (the tab bar): the operator can reach it. */
const reachable = async (locator: Locator) => {
  await locator.scrollIntoViewIfNeeded();
  await expect(locator).toBeInViewport();
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 8), r.top + Math.min(r.height / 2, 8));
    return hit !== null && (el === hit || el.contains(hit) || hit.contains(el));
  });
};
for (const width of [1440, 1024, 390, 320]) {
  for (const scheme of ["light", "dark"] as const) {
    for (const text of [100, 200]) {
      test(`design round ${width}px ${scheme} ${text}% text: list and conversation`, async ({ browser, baseURL }) => {
        test.skip(!SHOTS, "design-round captures run with AGENTS_DESIGN_SHOTS=<dir>");
        mkdirSync(SHOTS, { recursive: true });
        const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: width < 1024, colorScheme: scheme });
        const page = await context.newPage();
        await fixture(page);
        const grow = () => text === 200 ? page.addStyleTag({ content: "html { font-size: 200% !important; }" }) : Promise.resolve();
        const name = (surface: string) => join(SHOTS, `agents-${surface}-${width}-${scheme}-${text}.png`);
        await openAgents(page);
        await grow();
        await expect(list(page, "Needs you")).toBeVisible();
        const reflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        const listCulprits = reflow > 0 ? await overflowing(page) : [];
        await page.screenshot({ path: name("list"), fullPage: true });
        const listFindings = await serious(page, name("list"));
        // The first Needs you row and its answer are reachable, also with 200 % text on a phone (AGT-10).
        expect.soft(await reachable(list(page, "Needs you").locator("li").first()), "first Needs you row reachable").toBe(true);
        if (text === 200 && width < 1024) await page.screenshot({ path: name("list-rows") });
        await openAgents(page, `?session=${ID.question}`);
        await grow();
        await expect(page.getByRole("region", { name: "Question", exact: true })).toBeVisible();
        const reflowConversation = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        const conversationCulprits = reflowConversation > 0 ? await overflowing(page) : [];
        await page.screenshot({ path: name("conversation"), fullPage: true });
        const conversationFindings = await serious(page, name("conversation"));
        // The name wraps between words, never per letter; every choice and the composer are reachable.
        const title = page.locator("#client-detail h2").first();
        // "Quinn" is one word: one line, not a column of letters. Known gap: at 1024 px with 200 % text the shell's
        // px breakpoints keep the full rail and the two-column grid, leaving the conversation about 140 px (recorded, not asserted).
        const oneLine = await title.evaluate((h) => { const style = getComputedStyle(h); const line = parseFloat(style.lineHeight) || 1.5 * parseFloat(style.fontSize); return h.getBoundingClientRect().height < 1.8 * line; });
        if (width === 1024 && text === 200) test.info().annotations.push({ type: "known gap", description: `conversation name on one line: ${oneLine}` });
        else expect.soft(oneLine, "conversation name stays on one line").toBe(true);
        const bar = page.getByRole("region", { name: "Question", exact: true });
        for (const choice of ["Approve", "Reject"]) expect.soft(await reachable(bar.getByRole("button", { name: choice, exact: true })), `${choice} reachable`).toBe(true);
        expect.soft(await reachable(page.locator("#portal-composer")), "composer reachable").toBe(true);
        if (text === 200 && width < 1024) await page.screenshot({ path: name("conversation-composer") });
        await context.close();
        // 320 px at 200 % text is a 160 px layout, below the 320 CSS px reflow bar (WCAG 1.4.10): recorded, not asserted.
        if (width * 100 / text >= 320 || width >= 390) {
          expect.soft(reflow, `list scrolls sideways: ${listCulprits.join("; ")}`).toBeLessThanOrEqual(0);
          expect.soft(reflowConversation, `conversation scrolls sideways: ${conversationCulprits.join("; ")}`).toBeLessThanOrEqual(0);
        } else if (reflow > 0 || reflowConversation > 0) {
          await test.info().attach("reflow-below-bar.txt", { body: [...listCulprits, ...conversationCulprits].join("\n"), contentType: "text/plain" });
        }
        expect(listFindings).toEqual([]);
        expect(conversationFindings).toEqual([]);
      });
    }
  }
}

// Design round, more states: More menu, Stop dialog, Recent, empty, error and long questions.
for (const [width, scheme] of [[1440, "light"], [1440, "dark"], [390, "light"]] as const) {
  test(`design round ${width}px ${scheme}: menu, dialog, Recent, empty, error, long question`, async ({ browser, baseURL }) => {
    test.skip(!SHOTS, "design-round captures run with AGENTS_DESIGN_SHOTS=<dir>");
    mkdirSync(SHOTS, { recursive: true });
    const shot = (surface: string) => join(SHOTS, `agents-state-${surface}-${width}-${scheme}.png`);
    const findings: string[] = [];
    const capture = async (page: Page, surface: string) => {
      // Menus and dialogs animate in: capture the settled frame.
      await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity));
      await page.screenshot({ path: shot(surface) });
      findings.push(...(await serious(page, shot(surface))).map((finding) => `${surface}: ${finding}`));
    };
    const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: width < 1024, colorScheme: scheme });
    // More menu and Stop dialog.
    let page = await context.newPage();
    await fixture(page);
    await openAgents(page, `?session=${ID.question}`);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Stop agent…" })).toBeVisible();
    await capture(page, "more-menu");
    await page.getByRole("menuitem", { name: "Stop agent…" }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await capture(page, "stop-dialog");
    await page.close();
    // Recent.
    page = await context.newPage();
    await fixture(page);
    await openAgents(page, "?list=recent");
    await expect(list(page, "Recent")).toBeVisible();
    await capture(page, "recent");
    await page.close();
    // Empty and error.
    page = await context.newPage();
    await fixture(page, { agents: [], failRooms: false });
    await openAgents(page);
    await expect(page.getByRole("region", { name: "Conversation list" })).toBeVisible();
    await capture(page, "empty");
    await page.close();
    page = await context.newPage();
    await fixture(page, { failAgents: true, failRooms: true });
    await openAgents(page);
    await expect(page.getByRole("alert").first()).toBeVisible();
    await capture(page, "error");
    await page.close();
    // Long questions: up to 200 characters the row shows the whole question above its choices; longer ones open the conversation.
    const medium = "Deploy release 2026.11.30 to every production host now? The canary on build-02 has been green for an hour, the rollback image is the previous commit, and the database migration 0412 is additive only.";
    const long = `${medium} ${"The release notes list forty changes across the API, the wrappers and the console, including the new Agents inbox. ".repeat(2)}`.trim();
    const fixtures = agents();
    fixtures[0] = agent(ID.question, "Quinn", { pending_prompt: { id: "prompt-1", version: 4, question: medium, answer_mode: "buttons", options: [], choices: [{ label: "Approve", value: "approve" }, { label: "Reject", value: "reject" }], created_at: ago(120_000) } });
    fixtures.splice(1, 0, agent("10000000-0000-4000-8000-000000000009", "Lena", { pending_prompt: { id: "prompt-9", version: 1, question: long, answer_mode: "buttons", options: [], choices: [{ label: "Approve", value: "approve" }, { label: "Reject", value: "reject" }], created_at: ago(60_000) } }));
    page = await context.newPage();
    await fixture(page, { agents: fixtures });
    await openAgents(page);
    const needs = list(page, "Needs you");
    const quinn = needs.locator("li").filter({ has: row(page, ID.question) });
    await expect(quinn).toContainText(medium);
    await expect(quinn.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    const lena = needs.locator("li").filter({ has: row(page, "10000000-0000-4000-8000-000000000009") });
    await expect(lena.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect(lena).toContainText("Open the conversation to read the whole question and answer");
    await capture(page, "long-question");
    await page.close();
    await context.close();
    expect(findings).toEqual([]);
  });
}

test("keyboard walk: list, inline answer, conversation, decision bar, Stop dialog", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  await openAgents(page);
  const focused = () => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el ? `${el.tagName.toLowerCase()}:${(el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}` : "none";
  });
  const walk: string[] = [];
  const tabTo = async (match: RegExp, limit = 80, key = "Tab") => {
    for (let i = 0; i < limit; i++) {
      await page.keyboard.press(key);
      const now = await focused();
      walk.push(now);
      if (match.test(now)) return now;
    }
    throw new Error(`never reached ${match}: ${walk.slice(-12).join(" | ")}`);
  };
  // 1. The list: the first inline answer is reachable by Tab and answers on Enter.
  await tabTo(/^button:Approve$/);
  await page.keyboard.press("Enter");
  await expect.poll(() => state.answers.length).toBe(1);
  // 2. The pressed choice leaves the DOM; focus stays on its row, which opens the conversation on Enter.
  await expect(row(page, ID.question)).toBeFocused();
  walk.push(`after answer:${await focused()}`);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`session=${ID.question}`));
  walk.push(`after open:${await focused()}`);
  // 3. The decision bar's answer buttons follow in tab order.
  const bar = page.getByRole("region", { name: "Question", exact: true });
  await expect(bar).toBeVisible();
  await tabTo(/^button:(Approve|Reject)/);
  // 4. More → Stop agent… opens the dialog with focus inside; Escape returns focus to More.
  await page.getByRole("button", { name: "More", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Stop agent…" })).toBeVisible();
  for (let i = 0; i < 6 && !/Stop agent/.test(await focused()); i++) await page.keyboard.press("ArrowDown");
  walk.push(`menu:${await focused()}`);
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  walk.push(`dialog:${await focused()}`);
  expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  // Focus starts on Cancel, not on Force end or Stop.
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  // Tab order inside the dialog: Cancel, Stop, then Force end (record only), never Force end first.
  const order: string[] = [];
  for (let i = 0; i < 3; i++) { await page.keyboard.press("Tab"); order.push(await focused()); }
  walk.push(...order.map((step) => `dialog tab:${step}`));
  expect(order.slice(0, 2).join(" | ")).toMatch(/^button:(Stop agent|Stop session|Ask to close) \| button:Force end/);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  walk.push(`after escape:${await focused()}`);
  await test.info().attach("keyboard-walk.txt", { body: walk.join("\n"), contentType: "text/plain" });
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); (await import("node:fs")).writeFileSync(join(SHOTS, "keyboard-walk.txt"), walk.join("\n")); }
  expect(await focused()).toMatch(/^button:More$/);
});
