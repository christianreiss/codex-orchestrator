import { ownerStream } from "./owner-stream";
import { fixture as adminFixture } from "./admin-fixtures";
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import type { DaemonHost, RemoteSession } from "../src/lib/api/hostDaemons";

// The shared stop dialog, mounted through the remote sessions page (its only
// wired caller in this package). The daemon mechanism runs end to end here; the
// native and ask-to-close mechanisms, and their success/failure/uncertain
// outcomes, are covered against the same module in src/lib/api/agent-stop.test.ts
// because no page mounts the dialog with those targets until the chat rebuild
// wires it.
const REMOTE = "22222222-2222-4222-8222-222222222222";
const stamp = () => new Date().toISOString();

type Stop = { status: number; body?: unknown; abort?: boolean; delayMs?: number };
async function fixture(page: Page) {
  await page.routeWebSocket("**/remote-clients-ws", ws => ownerStream(ws));
  const remote: RemoteSession = { id: REMOTE, engine: "codex", title: "Review release on worker", cwd: "/srv/project", status: "running", sessionId: null, addressId: null, createdAt: stamp(), lastActivityAt: stamp(), operations: [] };
  const host: DaemonHost = { host_id: 1, fqdn: "worker.test", enabled: true, username: "operator", default_cwd: "/srv/project", engines: ["codex", "claude", "grok", "kimi"], max_parallel: 8, idle_minutes: 60, question_minutes: 1440, health: { state: "green", reasons: [], heartbeat_at: stamp(), evaluated_at: stamp(), used_slots: 0, max_slots: 8 }, access: { allowed: true, reason: null, secure: true, enabled_until: null }, sessions: [remote] };
  const state = { stops: [] as Stop[], stopPosts: [] as { body: Record<string, unknown> }[] };
  await page.addInitScript(() => {
    class Feed extends EventTarget { constructor(_url: string) { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); } close() {} }
    window.EventSource = Feed as unknown as typeof EventSource;
  });
  await page.route("**/admin/**", async route => {
    const req = route.request();
    if (!req.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["admin.read", "agent_portal.read", "agent_portal.reveal_transcript", "agent_messaging.manage", "agent_portal.manage"] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: stamp(), dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: true, url: new URL("/remote-clients-ws", req.url()).href.replace(/^http/, "ws") });
    if (path === "/admin/host-daemons") return json({ hosts: [host] });
    if (path === "/admin/topology") return json(adminFixture(path));
    if (path === "/admin/agent-sessions") return json({ enabled: true, generated_at: stamp(), timings: { heartbeat_fresh_seconds: 45, relay_fresh_seconds: 60 }, sessions: [] });
    if (path === `/admin/daemon-sessions/${REMOTE}/stop` && req.method() === "POST") {
      state.stopPosts.push({ body: req.postDataJSON() });
      const next = state.stops.shift() ?? { status: 200, body: { id: REMOTE, status: "stopping" } };
      if (next.delayMs) await new Promise(resolve => setTimeout(resolve, next.delayMs));
      if (next.abort) return route.abort("failed");
      return json(next.body ?? {}, next.status);
    }
    if (path.startsWith("/admin/daemon-sessions/")) return json(remote);
    return json({});
  });
  return state;
}

async function openDialog(page: Page) {
  await page.goto("/admin/agents?view=remote");
  await page.locator(`#remote-${REMOTE}`).click();
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await page.getByRole("button", { name: "End session…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("the stop dialog names agent and host, sends nothing before confirming, and explains force end", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await fixture(page);
  const dialog = await openDialog(page);
  await expect(dialog.getByRole("heading", { name: "Stop this session?" })).toBeVisible();
  await expect(dialog).toContainText("Review release on worker");
  await expect(dialog).toContainText("worker.test");
  // A host-daemon session has no registered agent behind it, so there is no record to force-end.
  await expect(dialog.getByRole("button", { name: "Force end (record only)" })).toHaveCount(0);
  expect(state.stopPosts).toEqual([]);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(state.stopPosts).toEqual([]);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("daemon stop: pending disables both buttons, then the result", async ({ page }) => {
  const state = await fixture(page);
  state.stops.push({ status: 200, body: { id: REMOTE, status: "stopping" }, delayMs: 600 });
  const dialog = await openDialog(page);
  await dialog.getByRole("button", { name: "Stop session", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Stopping…", exact: true })).toBeDisabled();
  await expect(dialog).toContainText("Stop requested");
  await expect(dialog.getByRole("button", { name: "Close", exact: true }).first()).toBeFocused();
  expect(state.stopPosts).toHaveLength(1);
});

test("daemon stop failure shows inside the dialog, focuses Cancel, and Try again succeeds", async ({ page }) => {
  const state = await fixture(page);
  state.stops.push({ status: 409, body: { error: "conflict", message: "The daemon refused to stop this session." } });
  const dialog = await openDialog(page);
  await dialog.getByRole("button", { name: "Stop session", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("The daemon refused to stop this session.");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(dialog).toContainText("Stop requested");
  expect(state.stopPosts).toHaveLength(2);
});

test("daemon stop with a lost response is reported as not confirmed", async ({ page }) => {
  const state = await fixture(page);
  state.stops.push({ status: 200, abort: true }, { status: 200, abort: true });
  const dialog = await openDialog(page);
  await dialog.getByRole("button", { name: "Stop session", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Outcome not confirmed");
  await expect(dialog.getByRole("alert")).toContainText("may or may not have arrived");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
});

test("daemon stop that the server does not report as stopping is a warning, not a success", async ({ page }) => {
  const state = await fixture(page);
  state.stops.push({ status: 200, body: { id: REMOTE, status: "running" } });
  const dialog = await openDialog(page);
  await dialog.getByRole("button", { name: "Stop session", exact: true }).click();
  await expect(dialog).toContainText("Stop not confirmed");
  await expect(dialog).toContainText("“running”");
});
