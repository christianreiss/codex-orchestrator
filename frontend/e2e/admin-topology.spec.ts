import { chooseOption } from "./select-option";
import { installOwnerUpdates } from "./owner-stream";
import { expect, test, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import type { Topology, TopologyAgent, TopologyCommunicator } from "../src/lib/api/topology";

const C1 = "c1111111-1111-4111-8111-111111111111";
const C2 = "c2222222-2222-4222-8222-222222222222";
const A1 = "a1111111-1111-4111-8111-111111111111";
const A2 = "a2222222-2222-4222-8222-222222222222";
const A3 = "a3333333-3333-4333-8333-333333333333";

function communicator(id: string, username: string, host: string, agent_ids: string[]): TopologyCommunicator {
  const now = Date.now();
  return {
    kind: "communicator", id, label: `${username}@${host.split(".")[0]}`, host_id: id === C1 ? 4 : 5, host, username, version: "0.9.76",
    connected_at: new Date(now - 600_000).toISOString(), last_frame_at: new Date(now - 2_000).toISOString(), last_heartbeat_at: new Date(now - 3_000).toISOString(),
    health: "live", idle_s: 2, leases_reported: agent_ids.length, requests: 12, synced_at: null, sync_scopes: 0, sync_errors: 0, remote_address: "192.0.2.4",
    daemon_attached: false, agent_ids,
    // C1's owner announced that it can be stopped remotely; C2's predates the control frame.
    process: id === C1 ? { pid: 4242, started_at: new Date(now - 600_000).toISOString(), instance_id: "11111111-aaaa-4aaa-8aaa-111111111111", runtime_id: "rt0123456789abcd" } : null, can_terminate: id === C1,
  };
}
function agent(id: string, name: string, engine: string, parent: string, overrides: Partial<TopologyAgent> = {}): TopologyAgent {
  const now = Date.now();
  const direct = parent === "server";
  return {
    kind: "agent", id, name, engine, host_id: 4, host: "web01.example", username: "alice", cwd: "/srv/work", invocation_kind: "interactive", presence: "listening", status: "active",
    relay_ready: true, started_at: new Date(now - 900_000).toISOString(), heartbeat_at: new Date(now - 2_000).toISOString(), heartbeat_age_s: 2, address: `agent:${id}`, address_alias: null,
    binding_generation: 1, close: null, daemon: null,
    association: direct
      ? { state: "unattributed", basis: "none", parent_id: "server", last_seen_at: null, age_s: null, also_seen_on: [] }
      : { state: "attributed", basis: "session_traffic", parent_id: parent, last_seen_at: new Date(now - 4_000).toISOString(), age_s: 4, also_seen_on: [] },
    actions: { request_close: { allowed: true, reason: null }, stop_process: { allowed: false, reason: "not_daemon_managed" }, end_record: { allowed: true, reason: null } },
    ...overrides,
  };
}
function tree(): Topology {
  return {
    generated_at: new Date().toISOString(),
    server: { id: "server", label: "orchestrator.example", started_at: new Date(Date.now() - 86_400_000).toISOString(), uptime_s: 86_400, communicator_enabled: true, portal_enabled: true, scope: "api_process" },
    communicators: [communicator(C1, "alice", "web01.example", [A1, A2]), communicator(C2, "bob", "app02.example", [])],
    agents: [agent(A1, "Raffaela", "claude", C1), agent(A2, "Britta", "codex", C1), agent(A3, "Lisanne", "grok", "server")],
    recent_disconnects: [],
    counts: { communicators: 2, agents: 3, attributed: 2, stale: 0, unattributed: 1 },
  };
}

async function fixtures(page: Page, capabilities = ["hosts.read", "agent_portal.read", "agent_portal.manage", "agent_messaging.manage"]) {
  const state = { topology: tree(), posts: [] as Array<{ path: string; body: Record<string, unknown> }>, disconnectStatus: 200, terminateOutcome: "acknowledged_closed" as string, departure: {} as Record<string, unknown> };
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!request.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(request.url()).pathname;
    const json = (data: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: "2026-09-28T00:00:00Z", dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: false });
    if (path === "/admin/topology") return json(state.topology);
    if (request.method() === "POST" && path.endsWith("/terminate")) {
      state.posts.push({ path, body: request.postDataJSON() });
      const done = state.terminateOutcome === "acknowledged_closed";
      if (done) state.topology = { ...state.topology, communicators: state.topology.communicators.filter((c) => c.id !== C1) };
      return json({ outcome: state.terminateOutcome, connection_id: C1, host_id: 4, username: "alice", version: "0.9.76", process: { pid: 4242, started_at: null }, acknowledged: done || state.terminateOutcome === "acknowledged", connection_closed: done, affected: { agent_ids: [A1, A2], leases_reported: 2 }, replayed: false });
    }
    if (request.method() === "POST" && path.startsWith("/admin/communicators/")) {
      state.posts.push({ path, body: request.postDataJSON() });
      if (state.disconnectStatus !== 200) return json({ status: "error", message: "Communicator is not connected", code: "communicator_not_connected" }, state.disconnectStatus);
      // The server closed it: the old node is gone and a successor is listed.
      state.topology = { ...state.topology, communicators: state.topology.communicators.filter((c) => c.id !== C1), recent_disconnects: [{ id: C1, label: "alice@web01", host_id: 4, host: "web01.example", username: "alice", version: "0.9.76", connected_at: "", ended_at: new Date().toISOString(), reason: "admin_disconnect", actor: "operator", affected_agent_ids: [A1, A2], pid: null, successor_id: null, successor_basis: null, candidate_ids: [], ...state.departure }] };
      return json({ outcome: "closed", connection_id: C1, host_id: 4, username: "alice", version: "0.9.76", reconnect_expected: true, affected: { agent_ids: [A1, A2], leases_reported: 2 }, replayed: false });
    }
    if (path === "/admin/agent-messaging/scopes") return json({ enabled: false, rooms: [], claims: [] });
    return json({});
  });
  return state;
}

async function open(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/agents?view=graph");
  await expect(page.getByRole("heading", { name: "Agents", exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("[data-node]")).toHaveCount(5);
}

/** Status, engine, host and grouping live behind one button; Escape closes the menu again. */
async function inFilter(page: Page, act: (menu: Locator) => Promise<unknown>) {
  await page.getByRole("button", { name: /^Filter/ }).click();
  const menu = page.locator("[data-popover-content]");
  await expect(menu).toBeVisible();
  await act(menu);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
}
const outline = (menu: Locator) => menu.getByRole("checkbox", { name: "Outline agents in the same project and directory" });
/** The rooms of hosts and projects: a menu of the toolbar, on a phone part of its one actions menu. */
async function openGroupChats(page: Page) {
  const wide = page.getByRole("button", { name: "Group chats", exact: true });
  await ((await wide.isVisible()) ? wide : page.getByRole("button", { name: "Graph actions", exact: true })).click();
  await expect(page.getByRole("menu")).toBeVisible();
}
/** The page's sentence over the graph carries its counts. */
const verdict = (page: Page) => page.locator('[data-testid="verdict"]:visible');

test('the graph links to the single coordination settings home and keeps state when rooms fail', async ({ page }) => {
  const state = await fixtures(page, ['hosts.read', 'agent_portal.read', 'agent_messaging.read', 'agent_messaging.manage']);
  await page.route('**/admin/agent-messaging/scopes**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/state')) return route.fulfill({ json: { enabled: true, protocol: 1, shell_enforcement: false } });
    return route.fulfill({ status: 500, json: { status: 'error', message: 'Room snapshot unavailable' } });
  });
  await open(page);
  await inFilter(page, async (menu) => {
    await expect(menu.getByRole('status').filter({ hasText: 'Agent coordination: On' })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Agent coordination settings', exact: true })).toHaveAttribute('href', '/admin/settings#agent-coordination');
  });
  await expect(page.getByRole('button', { name: 'Enable project rooms', exact: true })).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Could not load the project and host rooms', { timeout: 15000 });
  await expect(page.locator('[data-node]')).toHaveCount(5);
  expect(state.posts).toEqual([]);
});

test("draws the server, communicators and agents and says who carries whom", async ({ page }) => {
  const state = await fixtures(page);
  state.topology.communicators[0].host = "web01.office.long-domain.example";
  await open(page);
  await expect(verdict(page)).toContainText("3 agents on 2 connections");
  await expect(verdict(page)).toContainText("1 without a known connection");

  await page.locator(`[data-node="${C1}"] .hit`).click();
  await expect(page.locator(`[data-node="${C1}"] .node-label--strong`)).toHaveText("web01.office.long-domain.example");
  const details = page.getByRole("complementary", { name: "Selection details" });
  await expect(details.getByRole("heading", { name: "web01.office.long-domain.example" })).toBeVisible();
  await expect(details.getByText("Agents on this connection (2)")).toBeVisible();
  await expect(details.getByRole("button", { name: /Raffaela/ })).toBeVisible();
  await expect(details.getByRole("button", { name: /Lisanne/ })).toHaveCount(0);

  await page.locator(`[data-node="${A3}"] .hit`).click();
  await details.getByText("Session details", { exact: true }).click();
  await expect(details.getByText("Communicator not established", { exact: true })).toBeVisible();
  await page.locator(`[data-node="${A1}"] .hit`).click();
  await expect(details.getByText("Carried by")).toBeVisible();
  await expect(details.getByRole("button", { name: "Stop the process…" })).toBeDisabled();
  await expect(details.getByText(/not launched by a host daemon/)).toBeVisible();
});

test("disconnecting a communicator names the target and its agents, then reports the result", async ({ page }) => {
  const state = await fixtures(page);
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole("button", { name: "Disconnect this communicator…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("web01.example").first()).toBeVisible();
  await expect(dialog.getByText("Raffaela · Claude · Ready")).toBeVisible();
  await expect(dialog.getByText("Britta · Codex · Ready")).toBeVisible();
  await expect(dialog.getByText(/redials within 1–30 s/)).toBeVisible();
  await dialog.getByLabel(/Note for the audit record/).fill("stuck sync");
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByText("Connection closed")).toBeVisible();
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]!.path).toBe(`/admin/communicators/${C1}/disconnect`);
  expect(state.posts[0]!.body).toMatchObject({ expect: { host_id: 4, username: "alice" }, note: "stuck sync" });
  expect(typeof state.posts[0]!.body.client_message_id).toBe("string");
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  // It lingers as a ghost for a few seconds, then leaves the canvas.
  await expect(page.locator(`[data-node="${C1}"]`)).toHaveCount(0, { timeout: 20_000 });
});

test("a target that is already gone is reported as such, not as a failure to retry blindly", async ({ page }) => {
  const state = await fixtures(page);
  state.disconnectStatus = 404;
  await open(page);
  await page.locator(`[data-node="${C2}"] .hit`).click();
  await page.getByRole("button", { name: "Disconnect this communicator…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("already gone");
});

test("controls are unavailable without the management permission", async ({ page }) => {
  await fixtures(page, ["hosts.read", "agent_portal.read"]);
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await expect(page.getByRole("button", { name: "Disconnect this communicator…" })).toBeDisabled();
  await page.locator(`[data-node="${A1}"] .hit`).click();
  await expect(page.getByRole("button", { name: "Ask the agent to close…" })).toBeDisabled();
  await page.getByText("More actions", { exact: true }).click();
  await expect(page.getByRole("button", { name: "End the session record…" })).toBeDisabled();
});

test("works from the keyboard and offers the same tree as a list", async ({ page }) => {
  await fixtures(page);
  await open(page);
  await page.locator(`[data-node="${C1}"]`).focus();
  await page.keyboard.press("PageDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary", { name: "Selection details" }).getByRole("heading", { name: "Raffaela" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("complementary", { name: "Selection details" })).toBeHidden();

  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByRole("region", { name: "Communicator web01.example" })).toContainText("Raffaela");
  await expect(page.getByRole("region", { name: "Agents with no established communicator" })).toContainText("Lisanne");
  await page.getByLabel("Find a node").fill("britta");
  await expect(page.getByRole("button", { name: /Raffaela/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Britta/ })).toBeVisible();
});

test("has no serious accessibility violations and respects reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const state = await fixtures(page);
  state.topology.agents[0]!.presence = "working";
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  const results = await new AxeBuilder({ page }).include("main").analyze();
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  // The one thing that moves in the map is the mark of a working agent.
  const live = page.locator(`[data-node="${A1}"] .live`);
  await expect(live).toHaveCount(1);
  await expect(live).toHaveCSS("animation-name", "none");
});

test("stopping the communicator process is only offered to an owner that said it can be stopped, and reported as observed", async ({ page }) => {
  const state = await fixtures(page);
  await open(page);
  await page.locator(`[data-node="${C2}"] .hit`).click();
  await expect(page.getByRole("button", { name: /Stop the communicator process/ })).toHaveCount(0);
  await expect(page.getByText(/did not announce that it can be stopped remotely/)).toBeVisible();

  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByText("Connection details", { exact: true }).click();
  await expect(page.getByText("pid 4242", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "Stop the communicator process…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("pid 4242 (self-reported)")).toBeVisible();
  await expect(dialog.getByText(/Native agent sessions are not signalled/)).toBeVisible();
  await dialog.getByRole("button", { name: "Stop process", exact: true }).click();
  await expect(dialog.getByText("Stop accepted, connection closed")).toBeVisible();
  await expect(dialog.getByText(/acknowledged the request and its connection to the server then closed/)).toBeVisible();
  // Honest about what was not observed: no claim that the process has exited.
  await expect(dialog.getByText(/not a confirmed exit/)).toBeVisible();
  await expect(dialog.getByText("Process stopped")).toHaveCount(0);
  expect(state.posts.at(-1)!.path).toBe(`/admin/communicators/${C1}/terminate`);
  expect(state.posts.at(-1)!.body).toMatchObject({ expect: { host_id: 4, username: "alice" } });
});

test("a process that declines (or was not the one addressed) is a warning, not a success", async ({ page }) => {
  const state = await fixtures(page);
  state.terminateOutcome = "refused";
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole("button", { name: "Stop the communicator process…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop process", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("The process declined")).toBeVisible();
  await expect(page.getByRole("dialog").getByText(/Nothing was stopped/)).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Stop accepted, connection closed")).toHaveCount(0);
});

test("a stop nobody acknowledged is a warning, not a success", async ({ page }) => {
  const state = await fixtures(page);
  state.terminateOutcome = "unacknowledged";
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole("button", { name: "Stop the communicator process…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop process", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("No acknowledgement")).toBeVisible();
  await expect(page.getByRole("dialog").getByText(/still running/)).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Stop accepted, connection closed")).toHaveCount(0);
  // The node is still there: the server did not see it go.
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).first().click();
  await expect(page.locator(`[data-node="${C1}"]`)).toHaveCount(1);
});

test("a connection that merely shares host and user is an unverified candidate, never a reconnect", async ({ page }) => {
  const state = await fixtures(page);
  state.departure = { candidate_ids: [C2] };
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole("button", { name: "Disconnect this communicator…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByText("Connection closed")).toBeVisible();
  await expect(dialog.getByText("Unverified:")).toBeVisible();
  await expect(dialog.getByText(/nothing proves it is this owner coming back/)).toBeVisible();
  await expect(dialog.getByText(/reconnected as/)).toHaveCount(0);
});

test("a reconnect is stated only when the owner's identity proves it", async ({ page }) => {
  const state = await fixtures(page);
  state.departure = { successor_id: C2, successor_basis: "same_process" };
  await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole("button", { name: "Disconnect this communicator…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByText(/The same process reconnected as/)).toBeVisible();
  await expect(dialog.getByText("Unverified:")).toHaveCount(0);
});


test("the Graph says the Chats state words in muted tones, and its sentence only counts what it read (AGENTS-13..15)", async ({ page }) => {
  const state = await fixtures(page);
  // Paused: connected without a relay. A quiet communicator and a quiet link recover by themselves.
  Object.assign(state.topology.agents[1], { presence: "idle", relay_ready: false });
  state.topology.communicators[0].health = "stale";
  state.topology.counts = { ...state.topology.counts, stale: 1 };
  // A preference saved before the state words (a raw presence code) falls back to all statuses.
  await page.addInitScript(() => localStorage.setItem("topology-view-v1:1", JSON.stringify({ view: "radial", filters: { engine: "all", status: "listening", host: "all" } })));
  // A wrapper behind the rollout target updates by itself once its agents are idle.
  await page.route("**/admin/wrapper/rollout", (route) => route.fulfill({ json: { enabled: true, rollout: { status: "completed", target_version: "9.9.9", from_version: "0.9.76", admitted_host_ids: [4] } } }));
  await open(page);
  await inFilter(page, (menu) => expect(menu.getByRole("radio", { name: "All statuses", exact: true })).toBeChecked());
  await expect(verdict(page)).toContainText("1 gone quiet");
  await expect(verdict(page).locator('[class*="text-success"], [class*="text-warning"]')).toHaveCount(0);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  const details = page.getByRole("complementary", { name: "Selection details" });
  await expect(details.getByText("Gone quiet", { exact: true })).not.toHaveClass(/warning/);
  const pending = details.getByText("update pending · cxx 9.9.9", { exact: true });
  await expect(pending).toBeVisible();
  await expect(pending).not.toHaveClass(/warning/);
  // D-R1: an agent's Ready in the inspector is plain text in the text ink, never a success badge.
  await page.locator(`[data-node="${A1}"] .hit`).click();
  const ready = details.getByText("Ready", { exact: true }).first();
  await expect(ready).toBeVisible();
  await expect(ready).not.toHaveClass(/success/);
  await inFilter(page, (menu) => menu.getByRole("radio", { name: "Paused · can't take messages", exact: true }).click());
  // Two communicators and the one paused agent.
  await expect(page.locator("[data-node]")).toHaveCount(3);
});

test("the Graph counts nothing when the topology could not be read (AGENTS-15)", async ({ page }) => {
  await fixtures(page);
  await page.route("**/admin/topology", (route) => route.fulfill({ status: 500, json: { status: "error", message: "Topology unavailable" } }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/admin/agents?view=graph");
  await expect(page.getByText(/Could not load the graph/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/\d+ agents? on \d+ connections?/)).toHaveCount(0);
});

test("filters, collapses and persists preferences", async ({ page }) => {
  await fixtures(page); await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole('button', { name: 'Collapse agents (2)' }).click();
  await expect(page.locator(`[data-node="${A1}"]`)).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand agents (2)' }).click();
  await expect(page.locator(`[data-node="${A1}"]`)).toHaveCount(1);
  await inFilter(page, (menu) => chooseOption(menu.getByRole('combobox', { name: 'Host', exact: true }), 'app02.example'));
  await expect(page.locator(`[data-node="${C1}"]`)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Filter, 1 set', exact: true })).toBeVisible();
  await inFilter(page, (menu) => expect(menu.getByRole('combobox', { name: 'Host', exact: true })).toHaveText('app02.example'));
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.locator('[data-node]')).toHaveCount(5);
  await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Exit fullscreen' })).toBeVisible();
  // The details of a node belong to the full screen too; Escape first closes them, then leaves it.
  await page.locator(`[data-node="${A1}"] .hit`).click();
  await expect(page.getByRole('complementary', { name: 'Selection details' }).getByRole('heading', { name: 'Raffaela' })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('alicia-topology.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: 'Selection details' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Exit fullscreen' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Fullscreen', exact: true })).toBeVisible();
});

test("native stop keeps its target and waits for an exit receipt", async ({ page }) => {
  const state = await fixtures(page);
  const publish = await installOwnerUpdates(page);
  state.topology.agents[0].native_control = { instance_id: C2, binding_generation: 3, status: 'ready', request_id: null, available: true, updated_at: new Date().toISOString() };
  let status = 'requested';
  await page.route(`**/admin/agent-sessions/${A1}/stop`, async route => {
    if (route.request().method() === 'POST') state.posts.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    await route.fulfill({ json: { status } });
  });
  await open(page);
  await page.locator(`[data-node="${A1}"] .hit`).click();
  await page.getByRole('button', { name: 'Stop the process…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop process', exact: true }).click();
  await expect(page.getByText('Process stop requested', { exact: true })).toBeVisible();
  expect(state.posts[0].body).toMatchObject({ expect: { instance_id: C2, binding_generation: 3 } });
  status = 'unknown';
  await publish('agent_session.native_stop', { session_id: A1 });
  await expect(page.getByText('Stop outcome unknown', { exact: true })).toBeVisible();
  status = 'exited';
  await publish('agent_session.native_stop', { session_id: A1 });
  await expect(page.getByText('Process exited', { exact: true })).toBeVisible();
});

test("embedded chat preserves drafts and spawn preselects the communicator host", async ({ page }) => {
  const state = await fixtures(page, ['hosts.read','agent_portal.read','agent_portal.manage','agent_portal.reveal_transcript','agent_messaging.manage']);
  await installOwnerUpdates(page);
  const stamp = () => new Date().toISOString();
  const sessions = state.topology.agents.map(a => ({ ...a, launch_name: a.name, read_only: false, ended_at: null, pending_prompt: null, attention: null, active_turn_id: null, close_requested_at: null, relay_enabled: true, relay_heartbeat_at: stamp(), last_event_at: stamp(), work: { task: 'Topology fixture', declared_paths: [], address: a.address } }));
  await page.route('**/admin/agent-sessions', route => route.fulfill({ json: { enabled: true, generated_at: stamp(), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60 }, sessions } }));
  await page.route('**/admin/agent-sessions/events?*', route => route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': fixture\n\n' }));
  await page.route('**/admin/agent-sessions/*/events*', route => route.fulfill({ json: { events: [], next_cursor: 0 } }));
  const daemonSessions: Record<string, unknown>[] = [];
  await page.route('**/admin/host-daemons', route => route.fulfill({ json: { hosts: [{ host_id: 4, fqdn: 'web01.example', enabled: true, username: 'alice', default_cwd: '/srv/work', max_parallel: 4, idle_minutes: 60, question_minutes: 60, health: { state: 'green', reasons: [], used_slots: 0, max_slots: 4, heartbeat_at: stamp(), evaluated_at: stamp() }, access: { allowed: true, reason: null }, engines: ['codex', 'claude', 'grok', 'kimi'], sessions: daemonSessions }] } }));
  await open(page);
  await page.locator(`[data-node="${A1}"] .hit`).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const chat = page.getByRole('complementary', { name: 'Topology conversation' });
  const composer = chat.locator('textarea');
  await expect(composer).toBeVisible();
  await composer.fill('Keep this draft on Raffaela');
  await page.locator(`[data-node="${A2}"] .hit`).click();
  await expect(composer).toHaveValue('Keep this draft on Raffaela');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(composer).toHaveValue('');
  await page.locator(`[data-node="${A1}"] .hit`).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(composer).toHaveValue('Keep this draft on Raffaela');
  await page.getByRole('button', { name: 'Close chat', exact: true }).click();
  await page.locator(`[data-node="${C1}"] .hit`).click();
  await page.getByRole('complementary', { name: 'Selection details' }).getByRole('button', { name: 'Start agent' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Host', { exact: true })).toHaveText('web01.example');
  await dialog.getByRole('button', { name: 'More options' }).click();
  await dialog.getByLabel('Title', { exact: true }).fill('Inspect host');
  await dialog.getByLabel('Instruction', { exact: true }).fill('Inspect this host');
  await page.route('**/admin/daemon-sessions', async route => {
    state.posts.push({ path: '/admin/daemon-sessions', body: route.request().postDataJSON() });
    daemonSessions.push({ id: C2, title: 'Inspect host', engine: 'codex', cwd: '/srv/work', status: 'queued', sessionId: null, addressId: null, createdAt: stamp() });
    await route.fulfill({ json: { session_id: C2 } });
  });
  await page.route(`**/admin/daemon-sessions/${C2}`, route => route.fulfill({ json: { id: C2, title: 'Inspect host', engine: 'codex', cwd: '/srv/work', status: 'queued', sessionId: null, addressId: null } }));
  await dialog.getByRole('button', { name: 'Start agent', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(state.posts.at(-1)?.body).toMatchObject({ host_id: 4, cwd: '/srv/work', prompt: 'Inspect this host' });
  // The started session opens in the drawer as the embedded conversation (a stand-in until its Portal session registers).
  await expect(chat.getByRole('heading', { name: 'Inspect host' })).toBeVisible();
  await expect(chat.locator('[data-daemon-status="queued"]')).toBeVisible();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Topology conversation"]').analyze()).violations.filter(v => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual([]);
  await expect(page.locator('[data-node]')).toHaveCount(5);
  await page.screenshot({ path: test.info().outputPath('alicia-topology-spawn.png') });
});

test("mobile inspector stays within the viewport and closes without losing the graph", async ({ page }) => {
  await fixtures(page); await open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(`[data-node="${C1}"] .hit`).click();
  const inspector = page.getByRole('complementary', { name: 'Selection details' });
  await expect(inspector).toBeVisible();
  const box = await inspector.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.y + box!.height).toBeLessThanOrEqual(845);
  await page.screenshot({ path: test.info().outputPath('alicia-topology-mobile.png') });
  await page.getByRole('button', { name: 'Close inspector' }).click();
  await expect(inspector).toBeHidden();
  await expect(page.locator('[data-node]')).toHaveCount(5);
});

test("the details of a node belong to the Graph: Chats closes them and drops them from the address", async ({ page }) => {
  await fixtures(page); await open(page);
  await page.locator(`[data-node="${C1}"] .hit`).click();
  const details = page.getByRole("complementary", { name: "Selection details" });
  await expect(details).toBeVisible();
  await expect(page).toHaveURL(/[?&]node=/);
  const chats = page.getByRole("button", { name: "Chats", exact: true });
  await chats.click();
  await expect(chats).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-node]")).toHaveCount(0);
  await expect(details).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&](node|view)=/);
});

test('groups agents by project and directory and posts an operator message to the project room', async ({ page }) => {
  await fixtures(page, ['hosts.read', 'agent_portal.read', 'agent_portal.manage', 'agent_messaging.manage', 'agent_messaging.read', 'agent_messaging.reveal_content']);
  const project = '11111111-2222-4333-8444-555555555555';
  const members = tree().agents.map(a => ({ session_id: a.id, agent_id: a.address, name: a.name, engine: a.engine, host_id: a.host_id, host: a.host, cwd: a.cwd, workspace: { git_root: '/srv/work', git_common_dir: '/srv/work/.git', branch: 'main' }, coordinated: true }));
  const rooms = [{ id: project, key: 'repo:test', kind: 'project', title: 'Shared project', cursor: 1, member_count: 3, members, next_member_offset: null }, { id: '22222222-2222-4333-8444-555555555555', key: 'host:4', kind: 'host', title: 'web01.example', cursor: 1, member_count: 2, members: members.slice(0,2), next_member_offset: null }];
  const messages: Array<Record<string, unknown>> = [];
  await page.route('**/admin/agent-messaging/scopes**', route => route.fulfill({ json: { enabled: true, rooms, claims: [] } }));
  // Scope rooms are shared rooms: the chat posts and reads through the shared chat routes.
  await page.route('**/admin/agent-messaging/chats/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/chats/send')) {
      const body = route.request().postDataJSON();
      expect(body.room_id).toBe(project);
      expect(body.client_request_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.ask_all).toBe(true);
      messages.push({ id: body.client_request_id, kind: 'chat', actor: 'operator:1', name: 'Operator', content: body.content, attachments: [], created_at: new Date().toISOString() });
      return route.fulfill({ json: { id: body.client_request_id, status: 'stored' } });
    }
    if (path.endsWith('/chats/read')) return route.fulfill({ json: { room: { id: project, kind: 'project', title: 'Shared project', description: '', status: 'open', created_at: new Date().toISOString(), members: [] }, events: messages, next_before: null } });
    return route.fallback();
  });
  await open(page);
  await inFilter(page, (menu) => outline(menu).check());
  await expect(page.locator('[data-node]')).toHaveCount(5);
  await expect(page.locator('[data-scope]')).toHaveCount(1);
  await expect(page.locator(`[data-node="${A1}"]`)).toHaveCount(1);
  await openGroupChats(page);
  await page.getByRole('menuitem', { name: /^Open Shared project · \d+ agents, chat$/ }).click();
  await page.getByLabel('Message all active members').fill('Coordinate this deployment first.');
  await page.getByRole('region', { name: 'Shared project scope chat' }).getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Coordinate this deployment first.', { exact: true })).toBeVisible();
  expect(messages).toHaveLength(1);
  // One grouping is offered: the outline, on or off.
  await inFilter(page, async (menu) => {
    await expect(menu.getByRole('checkbox')).toHaveCount(1);
    await outline(menu).uncheck();
  });
  await expect(page.locator('[data-scope]')).toHaveCount(0);
  await inFilter(page, (menu) => outline(menu).check());
  await expect(page.locator('[data-scope]')).toHaveCount(1);
  await expect(page.locator('[data-node]')).toHaveCount(5);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.screenshot({ path: test.info().outputPath('sofia-agent-clouds.png') });
});

test('a claim of a room names the agent that holds it, also when that agent has gone', async ({ page }) => {
  await fixtures(page, ['hosts.read', 'agent_portal.read', 'agent_messaging.read', 'agent_messaging.manage', 'agent_messaging.reveal_content']);
  const project = '11111111-2222-4333-8444-555555555555';
  const members = tree().agents.slice(0, 2).map(a => ({ session_id: a.id, agent_id: a.address, name: a.name, engine: a.engine, host_id: a.host_id, host: a.host, cwd: a.cwd, workspace: null, coordinated: true }));
  // The third agent held the folder when it disappeared: it is no member any more, but its session is still listed.
  const claim = { id: 'claim', session_id: A3, scope_ids: [project], state: 'uncertain', purpose: 'Deploying the API', resources: [{ kind: 'path', host_id: 4, path: '/srv/work' }], blockers: [], isolation_available: false, expires_at: new Date().toISOString() };
  await page.route('**/admin/agent-messaging/scopes**', route => route.fulfill({ json: { enabled: true, protocol: 1, rooms: [{ id: project, key: 'repo:test', kind: 'project', title: 'Shared project', cursor: 1, member_count: 2, members, next_member_offset: null }], claims: [claim] } }));
  await page.route('**/admin/agent-messaging/chats/read', route => route.fulfill({ json: { room: { id: project, kind: 'project', title: 'Shared project', description: '', status: 'open', created_at: new Date().toISOString(), members: [] }, events: [], next_before: null } }));
  const gone = { ...tree().agents[2], launch_name: 'Lisanne', host_id: 5, host: 'app02.example', presence: 'ended', liveness: 'ended', needs_operator: null, read_only: true, ended_at: new Date().toISOString(), pending_prompt: null, attention: null, active_turn_id: null, close_requested_at: null, last_event_at: null, work: { task: null, declared_paths: [], address: null } };
  await page.route('**/admin/agent-sessions', route => route.fulfill({ json: { enabled: true, generated_at: new Date().toISOString(), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60 }, sessions: [gone] } }));
  await open(page);
  await openGroupChats(page);
  await page.getByRole('menuitem', { name: /^Open Shared project · \d+ agents, chat$/ }).click();
  const chat = page.getByRole('region', { name: 'Shared project scope chat' });
  await chat.getByRole('button', { name: /^Members and claims/ }).click();
  await expect(chat.getByText('Unclear · Lisanne on app02 · Deploying the API')).toBeVisible();
});

test('host group chats reach the full host room independently of filters and clouds', async ({ page }) => {
  await fixtures(page, ['hosts.read', 'agent_portal.read', 'agent_messaging.read', 'agent_messaging.manage', 'agent_messaging.reveal_content']);
  const hostId = '22222222-2222-4333-8444-555555555555';
  const members = tree().agents.map(a => ({ session_id: a.id, agent_id: a.address, name: a.name, engine: a.engine, host_id: a.host_id, host: a.host, cwd: a.cwd, workspace: null, coordinated: true }));
  const rooms = [{ id: hostId, key: 'host:4', kind: 'host', title: 'web01.example', cursor: 0, member_count: 3, members, next_member_offset: null },
    { id: 'singleton', key: 'host:5', kind: 'host', title: 'single.example', cursor: 0, member_count: 1, members: members.slice(0, 1), next_member_offset: null }];
  const messages: Array<Record<string, unknown>> = [];
  await page.route('**/admin/agent-messaging/scopes**', route => route.fulfill({ json: { enabled: true, protocol: 1, rooms, claims: [] } }));
  await page.route('**/admin/agent-messaging/chats/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/chats/send')) {
      const body = route.request().postDataJSON();
      expect(body.room_id).toBe(hostId);
      expect(body.client_request_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(body).toMatchObject({ attachments: [], recipients: [], ask_all: true });
      expect(Object.keys(body).sort()).toEqual(['ask_all', 'attachments', 'client_request_id', 'content', 'recipients', 'room_id']);
      messages.push({ id: body.client_request_id, kind: 'chat', actor: 'operator:1', name: 'Operator', content: body.content, attachments: [], created_at: new Date().toISOString() });
      return route.fulfill({ json: { id: body.client_request_id, status: 'stored' } });
    }
    if (path.endsWith('/chats/read')) {
      expect(route.request().postDataJSON().room_id).toBe(hostId);
      return route.fulfill({ json: { room: { id: hostId, kind: 'host', title: 'web01.example', description: '', status: 'open', created_at: new Date().toISOString(), members: [] }, events: messages, next_before: null } });
    }
    return route.fallback();
  });
  await open(page);
  await inFilter(page, (menu) => expect(outline(menu)).not.toBeChecked());
  const shortcut = page.getByRole('menuitem', { name: /^Open web01\.example · \d+ members, host chat$/ });
  await openGroupChats(page);
  await expect(shortcut).toHaveText(/web01\.example\s*3/);
  await expect(page.getByRole('menuitem', { name: /^Open single\.example · / })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await inFilter(page, (menu) => chooseOption(menu.getByRole('combobox', { name: 'Engine', exact: true }), 'Claude'));
  await expect(page.locator('.node--agent')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Find a node' }).fill('Raffaela');
  await openGroupChats(page);
  await expect(shortcut).toHaveText(/web01\.example\s*3/);
  await shortcut.click();
  const chat = page.getByRole('region', { name: 'web01.example scope chat' });
  await expect(chat).toContainText('Host room · 3 members');
  // The search word is still on its way into the address while the message is typed. That leaves nothing, so nothing asks.
  await page.getByRole('textbox', { name: 'Find a node' }).fill('Raffa');
  await chat.getByLabel('Message all active members').fill('Please coordinate this host.');
  await page.waitForTimeout(400);
  await expect(page).toHaveURL(/[?&]q=Raffa(&|$)/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await chat.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(chat.getByText('Please coordinate this host.', { exact: true })).toBeVisible();
  expect(messages).toHaveLength(1);
  await page.screenshot({ path: test.info().outputPath('cxx-host-chat-1440.png'), fullPage: true });
  await chat.getByRole('button', { name: 'Close', exact: true }).click();
  await inFilter(page, (menu) => outline(menu).check());
  await expect(page.locator('path[data-scope]')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await openGroupChats(page);
  await shortcut.click();
  await expect(chat).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  const accessibility = await new AxeBuilder({ page }).include('main').analyze();
  expect(accessibility.violations).toEqual([]);
  await page.screenshot({ path: test.info().outputPath('cxx-host-chat-390.png'), fullPage: true });
  rooms[0].title = 'web01.with-an-extraordinarily-long-name.office.example';
  await page.setViewportSize({ width: 320, height: 844 });
  await page.reload();
  await expect(page.locator('[data-node]').first()).toBeVisible();
  await openGroupChats(page);
  await expect(page.getByRole('menuitem', { name: `Open ${rooms[0].title} · ${rooms[0].member_count} members, host chat` })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('clouds omit singletons and avoid unrelated rendered nodes and labels across themes, sizes and zoom', async ({ page }) => {
  test.setTimeout(90_000);
  const state = await fixtures(page, ['hosts.read', 'agent_portal.read', 'agent_messaging.read']);
  state.topology.agents[2] = agent(A3, 'Lisanne', 'grok', C1);
  state.topology.agents[1].name = 'Unrelated label';
  state.topology.communicators[0].agent_ids.push(A3);
  const rooms = [
    { id: 'pair', key: 'repo:pair', kind: 'project', title: 'Pair', members: [state.topology.agents[0], state.topology.agents[2]] },
    { id: 'single', key: 'repo:single', kind: 'project', title: 'Singleton', members: [state.topology.agents[1]] },
  ].map(r => ({ ...r, cursor: 0, member_count: r.members.length, next_member_offset: null,
    members: r.members.map(a => ({ session_id: a.id, agent_id: a.address, name: a.name, engine: a.engine, host_id: a.host_id, host: a.host, cwd: a.cwd, workspace: null, coordinated: true })) }));
  await page.route('**/admin/agent-messaging/scopes**', route => route.fulfill({ json: { enabled: true, protocol: 1, rooms, claims: [] } }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  await inFilter(page, (menu) => outline(menu).check());
  const cloud = page.locator('path[data-scope]').filter({ has: page.locator('title', { hasText: /^Pair ·/ }) });
  await expect(cloud).toHaveCount(1);
  await expect(page.locator('path[data-scope]').filter({ has: page.locator('title', { hasText: /^Singleton ·/ }) })).toHaveCount(0);
  await openGroupChats(page);
  await expect(page.getByRole('menuitem', { name: /^Open Singleton · \d+ agents, chat$/ })).toBeVisible();
  await page.keyboard.press('Escape');
  const checkClearance = async () => {
    await expect(cloud).toHaveCount(1);
    const contacts = await cloud.evaluate((outline, memberIds) => {
      const path = outline as SVGGeometryElement;
      const inverse = path.getCTM()!.inverse();
      const contacts: string[] = [];
      for (const g of document.querySelectorAll<SVGGElement>('[data-node]')) {
        if (memberIds.includes(g.dataset.node!)) continue;
        const matrix = inverse.multiply(g.getCTM()!);
        const rects = [g.querySelector<SVGGraphicsElement>('.halo')!.getBBox(),
          ...[...g.querySelectorAll<SVGTextElement>('text.node-label')].map(text => text.getBBox())];
        for (const r of rects) for (let x = r.x - 4; x <= r.x + r.width + 4; x += 3) for (let y = r.y - 4; y <= r.y + r.height + 4; y += 3) {
          const p = new DOMPoint(x, y).matrixTransform(matrix);
          if (path.isPointInFill(p) || path.isPointInStroke(p)) { contacts.push(g.dataset.node!); break; }
        }
      }
      return contacts;
    }, [A1, A3]);
    expect(contacts).toEqual([]);
  };
  // A name is never smaller than 12 px on screen, however small the drawing gets (VIS-2).
  const nameSize = () => page.locator(`[data-node="${A2}"] text.node-label`).evaluate(text => parseFloat(getComputedStyle(text).fontSize) * (text as SVGTextElement).getScreenCTM()!.a);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const theme of ['light', 'dark', 'system']) {
    await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)), theme);
    for (const width of [1920, 1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await checkClearance();
      expect(await nameSize()).toBeGreaterThanOrEqual(11.99);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if (width === 1440 || width === 390) await page.screenshot({ path: test.info().outputPath(`topology-clouds-${theme}-${width}.png`), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  for (const direction of ['Zoom in', 'Zoom out']) {
    await page.getByRole('button', { name: direction, exact: true }).click();
    await checkClearance();
    expect(await nameSize()).toBeGreaterThanOrEqual(11.99);
  }
  await page.locator('svg[aria-label="Connection topology: server, communicators and agents"]').screenshot({ path: test.info().outputPath('topology-cloud-contour-detail.png') });
  await page.locator(`[data-node="${A1}"]`).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('complementary', { name: 'Selection details' })).toContainText('Raffaela');
  const accessibility = await new AxeBuilder({ page }).include('main').analyze();
  expect(accessibility.violations).toEqual([]);
});

test('retained offline sessions are not described as direct active connections', async ({ page }) => {
  const state = await fixtures(page);
  Object.assign(state.topology.agents[2], { presence: 'offline', status: 'offline' });
  await open(page);
  await page.locator(`[data-node="${A3}"] .hit`).click();
  const details = page.getByRole('complementary', { name: 'Selection details' });
  await details.getByText('Session details', { exact: true }).click();
  await expect(details).toContainText('This does not prove a direct connection.');
  await expect(details).toContainText('its retained record is not an active server connection');
  await expect(page.locator(`[data-node="${A3}"]`)).toHaveAttribute('aria-label', /Offline, communicator not established/);
});

for (const grouping of ['host', 'scopes']) test(`migrates saved ${grouping} grouping and keeps separate worktrees out of a cloud`, async ({ page }) => {
  const state = await fixtures(page, ['hosts.read', 'agent_portal.read', 'agent_messaging.read']);
  state.topology.agents[2].cwd = '/srv/other-worktree';
  const members = state.topology.agents.map(a => ({ session_id: a.id, agent_id: a.address, name: a.name, engine: a.engine, host_id: a.host_id, host: a.host, cwd: a.cwd, workspace: null, coordinated: true }));
  const rooms = ['project', 'host'].map(kind => ({ id: kind, kind, key: `${kind}:4`, title: kind, cursor: 0, member_count: 3, members, next_member_offset: null }));
  await page.route('**/admin/agent-messaging/scopes**', route => route.fulfill({ json: { enabled: true, protocol: 1, rooms, claims: [] } }));
  await page.addInitScript(grouping => localStorage.setItem('topology-view-v1', JSON.stringify({ view: 'radial', grouping })), grouping);
  await open(page);
  await inFilter(page, (menu) => expect(outline(menu)).toBeChecked());
  await expect(page.locator('path[data-scope]')).toHaveCount(1);
  expect(JSON.parse((await page.locator('path[data-scope]').getAttribute('data-scope'))!)).toEqual(['project', 4, '/srv/work']);
  state.topology.agents[1].cwd = '/srv/third-worktree';
  await page.reload();
  await expect(page.locator('[data-node]')).toHaveCount(5);
  await openGroupChats(page);
  await expect(page.getByRole('menuitem', { name: /^Open project · \d+ agents, chat$/ })).toBeVisible();
  await expect(page.locator('path[data-scope]')).toHaveCount(0);
});

test('preserves the complete graph with a saved project preference and no scope assignments', async ({ page }) => {
  await fixtures(page);
  await page.addInitScript(() => localStorage.setItem('topology-view-v1', JSON.stringify({ view: 'radial', grouping: 'project' })));
  await open(page);
  await expect(page.locator('[data-node]')).toHaveCount(5);
  await expect(page.getByText(/Unassigned/)).toHaveCount(0);
  await expect(page.getByText('Project rooms are off.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Zoom in' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('sofia-restored-agent-graph.png') });
});
