import { chooseOption } from "./select-option";
import { withServerFields } from "./agent-server-fields";
import { ownerStream } from "./owner-stream";
import { fixture as adminFixture } from "./admin-fixtures";
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import type { AgentSessionRow } from "../src/lib/api/agentSessions";
import type { DaemonHost, RemoteSession } from "../src/lib/api/hostDaemons";

// Remote (host-daemon) sessions are ordinary rows of the one Agents list
// (PLAN WA6): Working, Sleeping (Ready) and Ended (Recent). There is no
// separate Remote sessions view; "Start agent" opens the start sheet.
const NATIVE = "11111111-1111-4111-8111-111111111111";
const REMOTE = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const RERUN = "44444444-4444-4444-8444-444444444444";
const stamp = () => new Date().toISOString();
function agent(id: string): AgentSessionRow {
  return { id, engine: "codex", launch_name: id === NATIVE ? "Rebecca" : "Judith", session_name: "Review", host_id: 1, host: "worker.test", username: "operator", cwd: "/srv/project", invocation_kind: "interactive", upstream_session_id: "upstream", status: "active", presence: "listening", liveness: "live", relay_ready: true, relay_heartbeat_at: stamp(), active_turn_id: null, active_turn_started_at: null, started_at: stamp(), heartbeat_at: stamp(), last_event_at: stamp(), attention: null, ended_at: null, expires_at: null, close_requested_at: null, close: null, read_only: false, pending_prompt: null, work: { task: "Review release", branch: null, target_branch: null, declared_paths: [], worktree_path: null, address: null, address_alias: null } };
}
type Event = { cursor: number; session_id: string; type: string; source: string; payload: Record<string, unknown>; created_at: string };
async function fixture(page: Page, read = true, manage = true, fleet: { id: number; fqdn: string }[] | null = null) {
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/remote-clients-ws", ws => { ownerStream(ws); emit = data => ws.send(data); });
  const remote: RemoteSession = { id: REMOTE, engine: "codex", title: "Review release on worker", cwd: "/srv/project", status: "idle", sessionId: NATIVE, addressId: "address", createdAt: stamp(), lastActivityAt: stamp(), operations: [{ id: "op", status: "completed", result: { reply: "Diagnostic operation output" } }] };
  const host: DaemonHost = { host_id: 1, fqdn: "worker.test", enabled: true, username: "operator", default_cwd: "/srv/project", engines: ["codex", "claude", "grok", "kimi"], max_parallel: 8, idle_minutes: 60, question_minutes: 1440, health: { state: "green", reasons: [], heartbeat_at: stamp(), evaluated_at: stamp(), used_slots: 0, max_slots: 8 }, access: { allowed: true, reason: null, secure: true, enabled_until: null }, sessions: [remote] };
  const events: Event[] = [{ cursor: 1, session_id: NATIVE, type: "assistant_message", source: "engine", payload: { text: "The real conversation is here." }, created_at: stamp() }];
  const state = { update: async (type = "host.daemon.changed") => {
    await expect.poll(() => Boolean(emit)).toBe(true);
    emit!(JSON.stringify({ type, payload: {}, ts: new Date().toISOString() }));
  }, host, remote, events, agents: [agent(NATIVE), agent(OTHER)], failStart: 0, failTurn: 0, failHosts: 0, calls: [] as string[], posts: [] as { path: string; body: Record<string, unknown> }[] };
  await page.addInitScript(() => {
    class Feed extends EventTarget { constructor(_url: string) { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); } close() {} }
    window.EventSource = Feed as unknown as typeof EventSource;
  });
  await page.route("**/admin/**", async route => {
    const req = route.request();
    if (!req.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(req.url()).pathname;
    state.calls.push(path);
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["admin.read", "agent_portal.read", ...(fleet ? ["hosts.read"] : []), ...(read ? ["agent_portal.reveal_transcript"] : []), ...(manage ? ["agent_messaging.manage", "agent_portal.manage"] : [])] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: stamp(), dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: true, url: new URL("/remote-clients-ws", req.url()).href.replace(/^http/, "ws") });
    if (path === "/admin/host-daemons") return state.failHosts-- > 0 ? json({ message: "Host status unavailable" }, 503) : json({ hosts: [host] });
    if (path === "/admin/hosts" && fleet) return json({ hosts: fleet });
    if (path === "/admin/topology") return json(adminFixture(path));
    if (path === "/admin/agent-sessions") return json({ enabled: true, generated_at: stamp(), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60 }, sessions: withServerFields(state.agents) });
    if (path.endsWith("/events")) return json({ events: state.events.filter(event => path.includes(event.session_id)), next_cursor: state.events.at(-1)?.cursor ?? 0 });
    if (req.method() === "POST") {
      state.posts.push({ path, body: req.postDataJSON() });
      if (path === "/admin/daemon-sessions") {
        if (state.failStart-- > 0) return route.abort("failed");
        return json({ session_id: REMOTE });
      }
      if (path === `/admin/daemon-sessions/${REMOTE}/messages`) {
        if (state.failTurn-- > 0) return route.abort("failed");
        return json({ operation_id: "op-resume", session_id: REMOTE });
      }
      if (path.endsWith("/permission-mode")) return json({ id: REMOTE, permissionMode: "default" });
      if (path.endsWith("/stop")) { remote.status = "closed"; return json({ id: REMOTE, status: "stopping" }); }
      return json({ session_id: REMOTE, message_id: "accepted", status: "queued" });
    }
    if (path.startsWith("/admin/daemon-sessions/")) return json(host.sessions.find(row => path.endsWith(row.id)) ?? remote);
    return json({});
  });
  return state;
}
const section = (page: Page, title: string) => page.locator("section").filter({ has: page.getByRole("heading", { name: new RegExp(`^${title}`) }) }).first();
const composer = (page: Page) => page.getByLabel("Message this agent");
const directory = (page: Page) => page.getByRole("region", { name: "Conversation list" });
/** The engine is a question of the list's one filter menu; the choice stands under the controls as a chip that removes it. */
async function chooseEngine(page: Page, name: string) {
  await directory(page).getByRole("button", { name: /^Filter conversations/ }).click();
  await expect(page.getByRole("radiogroup", { name: "Engine" })).toHaveCount(1);
  await page.getByRole("radiogroup", { name: "Engine" }).getByRole("radio", { name, exact: true }).click();
  await page.keyboard.press("Escape");
}

test("daemon sessions are ordinary rows: Sleeping in Ready, Working, Ended in Recent", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  state.host.sessions.push({ ...state.remote, id: "queued-run", title: "Queued build", status: "queued", sessionId: null, addressId: null });
  state.host.sessions.push({ ...state.remote, id: "ended-run", title: "Finished audit", status: "closed", sessionId: null, addressId: "audit" });
  await page.goto("/admin/agents");
  // The bound Portal session is the daemon conversation's one row; it sleeps and wakes on a message.
  await expect(page.locator(`#client-${NATIVE}`)).toContainText("Sleeping · wakes on message");
  await expect(page.locator(`#client-${OTHER}`)).toBeVisible();
  await expect(page.locator("#client-queued-run")).toContainText("Queued build");
  await expect(page.locator("#client-queued-run")).toContainText("Working");
  await expect(page.locator("#client-ended-run")).toHaveCount(0);
  await directory(page).getByRole("button", { name: /^Recent( \d+)?$/ }).click();
  await expect(page.locator("#client-ended-run")).toContainText("Ended · Continue on worker");
  await page.locator("#client-ended-run").click();
  await expect(page.getByText("Starts the session again on worker.test · text only", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.filter(v => ["serious", "critical"].includes(v.impact ?? "")), `axe at ${width}`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no horizontal scroll at ${width}`).toBe(true);
  }
});

test("one switch picks Chats or Graph, one engine filter, one Start agent", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await page.goto("/admin/agents?view=graph");
  // One view switch beside the title: it names both views and marks the one that shows.
  const view = page.getByRole("group", { name: "View" });
  await expect(view.getByRole("button")).toHaveText(["Chats", "Graph"]);
  await expect(view.getByRole("button", { name: "Graph" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Start agent", exact: true })).toHaveCount(1);
  await view.getByRole("button", { name: "Chats" }).click();
  await expect(page).not.toHaveURL(/view=graph/);
  await expect(view.getByRole("button", { name: "Chats" })).toHaveAttribute("aria-pressed", "true");
  await expect(view.getByRole("button", { name: "Graph" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(`#client-${NATIVE}`)).toBeVisible();
  await chooseEngine(page, "Claude");
  await expect(page.locator(`#client-${NATIVE}`)).toHaveCount(0);
  await directory(page).getByRole("button", { name: "Claude, remove filter" }).click();
  await expect(page.locator(`#client-${NATIVE}`)).toBeVisible();
  await expect(page.getByText("Remote sessions", { exact: true })).toHaveCount(0);
});

test("deep links land on the daemon row or open Start agent for the host", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await fixture(page);
  // An earlier run of the same conversation (same agent address) folds into it.
  state.agents.push({ ...agent(RERUN), work: { ...agent(RERUN).work, address: "agent:address" }, last_event_at: new Date(Date.now() - 3_600_000).toISOString() });
  state.host.sessions.push({ ...state.remote, id: OTHER + "-r", title: "Second remote", status: "queued", sessionId: null, addressId: null });
  for (const query of [`remote=${REMOTE}`, `session=${NATIVE}`, `session=${RERUN}`, `view=remote&remote=${REMOTE}`]) {
    await page.goto(`/admin/agents?${query}`);
    await expect(page.getByRole("region", { name: "Session timeline" }), query).toContainText("The real conversation is here.");
    await expect(page.locator(`#client-${NATIVE}`)).toHaveAttribute("aria-current", "true");
    await expect(page).not.toHaveURL(/view=remote/);
    // Later selection is not pinned by the link.
    await page.locator(`#client-${OTHER}-r`).click();
    await expect(page.getByRole("heading", { name: "Second remote", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Session timeline" })).toHaveCount(0);
  }
  await expect(page.locator(`#client-${RERUN}`)).toHaveCount(0);
  // The retired view and host links open the list and the start sheet for that host.
  await page.goto("/admin/clients?view=remote&host=1");
  await expect(page).toHaveURL(/\/admin\/agents$/);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").getByLabel("Host", { exact: true })).toHaveText("worker.test");
});

test("Start agent supports all engines and keeps one request ID after a lost response", async ({ page }) => {
  const state = await fixture(page); state.failStart = 1;
  await page.goto("/admin/agents");
  await page.getByRole("button", { name: "Start agent", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await chooseOption(dialog.getByLabel("Engine", { exact: true }), "Grok");
  await dialog.getByRole("button", { name: "More options" }).click();
  await dialog.getByLabel("Title", { exact: true }).fill("Build helper");
  await dialog.getByLabel("Instruction", { exact: true }).fill("Run the build");
  await dialog.getByRole("button", { name: "Start agent", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Your instruction is kept");
  await expect(dialog.getByLabel("Instruction", { exact: true })).toHaveValue("Run the build");
  await dialog.getByRole("button", { name: "Start agent", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(state.posts[0].body).toEqual(state.posts[1].body);
  expect(state.posts[0].body).toMatchObject({ host_id: 1, engine: "grok", cwd: "/srv/project", title: "Build helper", prompt: "Run the build" });
  // The started session opens as its row.
  await expect(page).toHaveURL(new RegExp(`remote=${REMOTE}`));
});

test("Start agent without an instruction says so at the field and starts nothing (INT-2)", async ({ page }) => {
  const state = await fixture(page);
  await page.goto("/admin/agents");
  await page.getByRole("button", { name: "Start agent", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  const instruction = dialog.getByLabel("Instruction", { exact: true });
  await dialog.getByRole("button", { name: "Start agent", exact: true }).click();
  await expect(instruction).toBeFocused();
  await expect(instruction).toHaveAttribute("aria-invalid", "true");
  await expect(instruction).toHaveAccessibleDescription("Say what the agent should do.");
  expect(state.posts).toEqual([]);
  // Writing is the answer: the message goes at once.
  await page.keyboard.type("Run the build");
  await expect(instruction).not.toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByText("Say what the agent should do.")).toHaveCount(0);
});

test("Start agent says which hosts it leaves out, and why", async ({ page }) => {
  // Remote starts were never turned on for two hosts, so neither has a daemon row.
  const fleet = [{ id: 1, fqdn: "worker.test" }, { id: 7, fqdn: "never.test" }, { id: 8, fqdn: "other.test" }];
  await fixture(page, true, true, fleet);
  const dialog = page.getByRole("dialog");
  const start = async () => { await page.goto("/admin/agents"); await page.getByRole("button", { name: "Start agent", exact: true }).first().click(); };
  await start();
  await expect(dialog.getByText("2 hosts are not listed: Remote starts are off there.")).toBeVisible();
  // One missing host is named, and its name leads to the switch.
  fleet.pop();
  await start();
  await expect(dialog.getByText("never.test is not listed: Remote starts are off there.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "never.test" })).toHaveAttribute("href", "/admin/hosts/7#host-remote");
  // With every host in the list there is nothing to say.
  fleet.pop();
  await start();
  await expect(dialog.getByLabel("Host", { exact: true })).toHaveText("worker.test");
  await expect(dialog.getByText("not listed", { exact: false })).toHaveCount(0);
});

test("Start agent waits for a host read it can refresh itself, not for the live link (AGENTS-09)", async ({ page }) => {
  // The host list fails until the sheet's own Refresh hosts reads it again.
  const state = await fixture(page); state.failHosts = 100;
  await page.routeWebSocket("**/remote-clients-ws", (ws) => { void ws.close(); });
  await page.goto("/admin/agents");
  await page.getByRole("button", { name: "Start agent", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("status")).toContainText("Refresh host status before starting work.", { timeout: 15_000 });
  const refresh = dialog.getByRole("button", { name: "Refresh hosts" });
  const reads = () => state.calls.filter((path) => path === "/admin/host-daemons").length;
  const before = reads();
  await refresh.click();
  await expect.poll(reads).toBeGreaterThan(before);
  state.failHosts = 0;
  // A background re-read may win the race; either way the next read succeeds.
  await refresh.click({ timeout: 2_000 }).catch(() => undefined);
  // Fresh hosts start work even though the live link is down.
  await expect(dialog.getByText("Refresh host status before starting work.")).toHaveCount(0);
  // The instruction is all it needs: a title and the directory have their defaults under More options.
  await dialog.getByLabel("Instruction", { exact: true }).fill("Run the build");
  await expect(dialog.getByRole("button", { name: "Start agent", exact: true })).toBeEnabled();
});

test("a sleeping session wakes through the composer: stable retry, Waking agent… → Working → Replied", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const state = await fixture(page); state.failTurn = 1;
  await page.goto(`/admin/agents?remote=${REMOTE}`);
  await expect(page.getByText(`Wakes Rebecca on worker.test · text only`, { exact: false })).toBeVisible();
  await composer(page).fill("Continue the review");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  // The lost first response is retried once with the same request id; the draft clears on success.
  await expect(composer(page)).toHaveValue("");
  expect(state.posts.map(post => post.path)).toEqual([`/admin/daemon-sessions/${REMOTE}/messages`, `/admin/daemon-sessions/${REMOTE}/messages`]);
  expect(state.posts[0].body).toEqual(state.posts[1].body);
  expect(state.posts[0].body).toMatchObject({ prompt: "Continue the review" });
  // The resume is a transcript event without S6 delivery: the word follows the daemon's status.
  state.events.push({ cursor: 2, session_id: NATIVE, type: "user_message", source: "operator", payload: { text: "Continue the review" }, created_at: stamp() });
  state.remote.status = "queued";
  await state.update();
  await state.update("agent_portal.sessions.changed");
  await expect(page.getByRole("region", { name: "Session timeline" })).toContainText("Waking agent…");
  state.remote.status = "running";
  state.agents[0].relay_ready = false;
  await state.update();
  await state.update("agent_portal.sessions.changed");
  await expect(page.locator(`#client-${NATIVE}`)).toContainText("Working");
  await expect(page.getByText("Wait until the agent has finished its current work.")).toBeVisible();
  state.events.push({ cursor: 3, session_id: NATIVE, type: "assistant_message", source: "engine", payload: { text: "Done reviewing." }, created_at: stamp() });
  state.remote.status = "idle";
  state.agents[0].relay_ready = true;
  await state.update();
  await state.update("agent_portal.sessions.changed");
  await expect(page.getByRole("region", { name: "Session timeline" })).toContainText("Replied");
  // No transcript address: nothing to continue.
  state.remote.addressId = null;
  await state.update();
  await expect(page.getByText(/No native transcript is available/)).toBeVisible();
  // Stop goes through the one stop dialog, never without confirming.
  state.remote.status = "running";
  await state.update();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop agent…" }).click();
  await expect(page.getByRole("dialog")).toContainText("worker.test");
  expect(state.posts.some(post => post.path.endsWith("/stop"))).toBe(false);
  await page.getByRole("dialog").getByRole("button", { name: "Stop session", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Stop requested");
  expect(state.posts.at(-1)?.path).toBe(`/admin/daemon-sessions/${REMOTE}/stop`);
  expect(errors).toEqual([]);
});

test("running remote sessions send through the ordinary Portal route", async ({ page }) => {
  const state = await fixture(page); state.remote.status = "running";
  await page.goto(`/admin/agents?remote=${REMOTE}`);
  await composer(page).fill("Inspect the logs");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.posts.length).toBe(1);
  expect(state.posts[0].path).toBe(`/admin/agent-sessions/${NATIVE}/messages`);
});

test("an ended session with a transcript continues on its host (decision 8); a disabled host cannot", async ({ page }) => {
  const state = await fixture(page); state.remote.status = "closed";
  state.agents[0] = { ...state.agents[0], liveness: "ended", read_only: true, relay_ready: false, presence: "ended", ended_at: stamp() };
  await page.goto(`/admin/agents?remote=${REMOTE}`);
  await expect(page.getByText("Starts the session again on worker.test · text only", { exact: false })).toBeVisible();
  await composer(page).fill("Pick it up again");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect.poll(() => state.posts.at(-1)?.path).toBe(`/admin/daemon-sessions/${REMOTE}/messages`);
  state.host.enabled = false;
  await state.update();
  // Nothing can continue it now: the composer gives the reason instead of a send button.
  await expect(page.getByText("Remote starts are off on this host.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Send|Continue)$/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Start agent", exact: true }).first().click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Start agent", exact: true })).toBeDisabled();
  expect(state.posts).toHaveLength(1);
});

test("transcript permission gates the timeline and the daemon detail", async ({ page }) => {
  const state = await fixture(page, false);
  await page.goto(`/admin/agents?remote=${REMOTE}`);
  await expect(page.getByRole("heading", { name: "Timeline hidden" })).toBeVisible();
  await expect(page.getByText("Diagnostic operation output")).toHaveCount(0);
  await expect(composer(page)).toHaveCount(0);
  expect(state.calls.some(path => path.endsWith("/events") || path.startsWith("/admin/daemon-sessions/"))).toBe(false);
});

test("non-managers neither start nor see remote work, and never ask for daemon hosts", async ({ page }) => {
  const state = await fixture(page, true, false);
  await page.goto("/admin/agents?view=remote");
  await expect(page.locator(`#client-${NATIVE}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Start agent", exact: true })).toHaveCount(0);
  expect(state.calls).not.toContain("/admin/host-daemons");
});

test("mobile keeps a single pane, fits long titles and returns focus to the row", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await fixture(page);
  state.agents[0].launch_name = "A very long remote task title that must never force the conversation outside the phone screen";
  await page.goto("/admin/agents");
  await page.locator(`#client-${NATIVE}`).click();
  await expect(page.getByRole("region", { name: "Session timeline" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Conversation list" })).not.toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Back to conversations", exact: true }).click();
  await expect(page.locator(`#client-${NATIVE}`)).toBeFocused();
  await expect(page.getByRole("region", { name: "Session timeline" })).toHaveCount(0);
});

test("search and engine filters handle a long retained list in Recent", async ({ page }) => {
  const state = await fixture(page);
  for (let i = 0; i < 50; i++) state.host.sessions.push({ ...state.remote, id: `history-${i}`, title: `Archived review ${i}`, engine: i % 2 ? "claude" : "grok", sessionId: null, addressId: null, status: "closed" });
  await page.goto("/admin/agents?list=recent");
  await expect(page.locator('[id^="client-history-"]')).toHaveCount(50);
  await chooseEngine(page, "Grok");
  await expect(page.locator('[id^="client-history-"]')).toHaveCount(25);
  await page.getByLabel("Find a conversation").fill("Archived review 48");
  await expect(page.locator('[id^="client-history-"]')).toHaveCount(1);
  await page.locator("#client-history-48").click();
  await expect(page.getByRole("heading", { name: "Archived review 48", exact: true })).toBeVisible();
  // Without a transcript an ended session cannot continue.
  await expect(page.getByText(/No native transcript is available/)).toBeVisible();
});

test("an open question on a sleeping session is answered through the Portal answer route", async ({ page }) => {
  const state = await fixture(page); state.remote.status = "waiting";
  state.agents[0].pending_prompt = { id: "question", version: 1, question: "Which check?", answer_mode: "buttons", choices: [{ label: "Run checks", value: "checks" }], options: [], created_at: stamp() };
  await page.goto(`/admin/agents?remote=${REMOTE}`);
  await page.getByRole("region", { name: "Question" }).getByRole("button", { name: "Run checks", exact: true }).click();
  await expect.poll(() => state.posts.length).toBe(1);
  expect(state.posts[0].path).toBe(`/admin/agent-sessions/${NATIVE}/prompts/question/answer`);
  expect(state.posts[0].body).toMatchObject({ answer: "checks", version: 1 });
});

test("Approve plan sits in the decision bar of a plan-mode session", async ({ page }) => {
  const state = await fixture(page); state.remote.permissionMode = "plan";
  await page.goto(`/admin/agents?remote=${REMOTE}`);
  const bar = page.getByRole("region", { name: "Plan" });
  await expect(bar).toContainText("changes nothing until you approve it");
  await bar.getByRole("button", { name: "Approve plan", exact: true }).click();
  await expect.poll(() => state.posts.at(-1)?.path).toBe(`/admin/daemon-sessions/${REMOTE}/permission-mode`);
  expect(state.posts.at(-1)?.body).toMatchObject({ mode: "default" });
  expect(typeof state.posts.at(-1)?.body.client_message_id).toBe("string");
});

test("Back and a vanished row clear the conversation without errors; local unread marks new replies", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const state = await fixture(page);
  state.agents[1].preview = { summary: "First reply", cursor: 1, created_at: new Date(Date.now() - 60_000).toISOString() };
  await page.goto("/admin/agents");
  await expect(page.locator(`#client-${OTHER}`)).toContainText("First reply");
  await expect(page.locator(`#client-${OTHER} [data-unread]`)).toHaveCount(0);
  // A newer reply than the one first seen is unread until the conversation is open.
  state.agents[1].preview = { summary: "Second reply", cursor: 2, created_at: stamp() };
  await state.update("agent_portal.sessions.changed");
  await expect(page.locator(`#client-${OTHER} [data-unread]`)).toHaveCount(1);
  await page.locator(`#client-${OTHER}`).click();
  await expect(page.locator(`#client-${OTHER} [data-unread]`)).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Choose a conversation" })).toBeVisible();
  await page.goForward();
  await expect(page.locator(`#client-${OTHER}`)).toHaveAttribute("aria-current", "true");
  // The open row leaves the snapshot: the pane says so instead of crashing.
  state.agents.splice(1, 1);
  await state.update("agent_portal.sessions.changed");
  await expect(page.getByRole("heading", { name: "This conversation is no longer listed" })).toBeVisible();
  await page.getByRole("button", { name: "Back to the list", exact: true }).click();
  await expect(page).not.toHaveURL(/session=/);
  // Reloading keeps the read state (per browser, per operator).
  await page.reload();
  await expect(page.locator(`#client-${NATIVE}`)).toBeVisible();
  expect(errors).toEqual([]);
});
