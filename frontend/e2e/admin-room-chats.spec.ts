import { answerDraft, fixture as adminFixture, LEAVE, SECTION_FIXTURES } from "./admin-fixtures";
import { withServerFields } from "./agent-server-fields";
import { ownerStream } from "./owner-stream";
import { chooseOption } from "./select-option";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
const GROUP = "44444444-4444-4444-8444-444444444444",
  CONF = "55555555-5555-4555-8555-555555555555",
  AGENT = "11111111-1111-4111-8111-111111111111";
async function fixture(page: Page) {
  const now = new Date().toISOString();
  const member = {
    id: AGENT,
    name: "Liliana",
    engine: "codex",
    session_id: AGENT,
    reachable: true,
    role: "member",
  };
  const rooms: (Record<string, unknown> & { id: string; kind: string; status: string; members: typeof member[] })[] = [
    {
      id: GROUP,
      kind: "group",
      title: "Release workshop",
      description: "A shared place for the next release.",
      status: "open",
      members: [member],
      created_at: now,
      last_activity_at: now,
      unread: 2,
    },
    {
      id: CONF,
      kind: "conference",
      title: "Architecture review",
      description: "Review the delivery model together.",
      status: "open",
      members: [member],
      created_at: now,
      last_activity_at: now,
      owner_admin_id: 1,
      deadline_at: new Date(Date.now() + 3600000).toISOString(),
    },
  ];
  const events: Record<string, unknown>[] = [
    {
      id: "66666666-6666-4666-8666-666666666666",
      actor: `agent:${AGENT}`,
      name: "Liliana",
      created_at: now,
      content:
        "The release candidate is ready for review.\n\n- Authentication checks passed\n- The room keeps its own history\n\nWhich scenario should we exercise next?",
      attachments: [],
      kind: "chat",
      reactions: [],
    },
  ];
  const sends: Record<string, unknown>[] = [];
  let pinned: string[] = [];
  // The member's agent: rooms only count as current while it is an online agent.
  const agents: Record<string, unknown>[] = [{
    id: AGENT, engine: "codex", host_id: 1, host: "host01.example", username: "operator", cwd: "/srv/fleet",
    invocation_kind: "interactive", upstream_session_id: null, status: "active", presence: "listening",
    relay_ready: true, relay_enabled: true, relay_heartbeat_at: now, active_turn_id: null, active_turn_started_at: null,
    started_at: now, heartbeat_at: now, last_event_at: now, attention: null, ended_at: null, expires_at: null,
    close_requested_at: null, close: null, read_only: false, pending_prompt: null,
    work: { task: null, branch: null, target_branch: null, declared_paths: [], worktree_path: null, address: null, address_alias: null },
  }];
  let loseResponse = false;
  // A history read that began before a toggle committed: it is answered late, with the
  // state from before the toggle (N-02).
  let armStale = false;
  let staleServed = false;
  // Reads answered late after that one, with the current state (the refetch after the toggle).
  let slowReads = 0;
  // While set, every history read fails, as during a network blip.
  let failReads = false;
  let failedReads = 0;
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket("**/room-ws", ws => { ownerStream(ws); emit = data => ws.send(data); });
  // The server announces every change of a room, also a reaction or a pin.
  const announce = () => emit?.(JSON.stringify({ type: "agent_room_chat.changed", payload: { room_id: GROUP }, ts: new Date().toISOString() }));
  await page.addInitScript(() => {
    class MockSource extends EventTarget {
      close() {}
    }
    window.EventSource = MockSource as unknown as typeof EventSource;
  });
  await page.route("**/admin/**", async (route) => {
    const req = route.request();
    if (!req.headers().accept?.includes("application/json"))
      return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    if (path === "/admin/auth/status")
      return json({
        authenticated: true,
        enforced: true,
        user: { id: 1, username: "Ada", roles: ["owner"] },
        capabilities: [
          "agent_portal.read",
          "agent_portal.manage",
          "agent_portal.reveal_transcript",
          "agent_messaging.read",
          "agent_messaging.manage",
          "agent_messaging.reveal_content",
        ],
      });
    if (path === "/admin/setup/status")
      return json({
        setup_complete: true,
        critical_complete: true,
        checks: [],
        next_actions: [],
        wizard: { completed_at: now },
      });
    if (path === "/admin/ws/info")
      return json({
        enabled: true,
        url: new URL("/room-ws", req.url()).href.replace(/^http/, "ws"),
      });
    if (path === "/admin/agent-sessions")
      return json({ enabled: true, generated_at: now, sessions: withServerFields(agents) });
    if (path === "/admin/agent-messaging/chats") {
      const closed = rooms.filter(
        (r) =>
          (r.status === "closed" && !!r.workflow_run_id) || (r.kind === "conference" &&
          r.status === "adjourned" &&
          r.members.every((m) => !m.reachable)),
      );
      const history = new URL(req.url()).searchParams.get("view") === "history";
      return json({
        enabled: true,
        rooms: history ? closed : rooms.filter((r) => !closed.includes(r)),
        has_more: false,
      });
    }
    if (path === "/admin/agent-messaging/addresses")
      return json({
        addresses: [
          {
            ...member,
            address: `agent:${AGENT}`,
            alias: null,
            fqdn: "host01.example",
          },
        ],
      });
    if (path === "/admin/agent-messaging/chats/read") {
      const body = req.postDataJSON();
      if (failReads) {
        failedReads++;
        return json({ error: { message: "unavailable" } }, 503);
      }
      if (armStale) {
        armStale = false;
        staleServed = true;
        slowReads = 1;
        const old = { events: structuredClone(events), pinned: [...pinned] };
        await new Promise((r) => setTimeout(r, 1500));
        return json({ room: rooms.find((r) => r.id === body.room_id), ...old, next_before: null });
      }
      if (slowReads > 0) {
        slowReads--;
        const snapshot = { events: structuredClone(events), pinned: [...pinned] };
        await new Promise((r) => setTimeout(r, 600));
        return json({ room: rooms.find((r) => r.id === body.room_id), ...snapshot, next_before: null });
      }
      return json({
        room: rooms.find((r) => r.id === body.room_id),
        events,
        next_before: null,
        pinned,
      });
    }
    if (path.endsWith("/reactions")) {
      const b = req.postDataJSON();
      const reactions = b.on ? [{ emoji: b.emoji, count: 1, mine: true }] : [];
      events[0].reactions = reactions;
      announce();
      return json({ reactions });
    }
    if (path.endsWith("/pin")) {
      const b = req.postDataJSON();
      pinned = b.on ? [String(events[0].id)] : [];
      announce();
      return json({ pinned });
    }
    if (path === "/admin/agent-messaging/chats/send") {
      const b = req.postDataJSON();
      sends.push(b);
      if (loseResponse) {
        loseResponse = false;
        return route.abort("failed");
      }
      if (!events.some((e) => e.id === b.client_request_id))
        events.push({
          id: b.client_request_id,
          actor: "admin:1",
          name: "Ada",
          created_at: new Date().toISOString(),
          content: b.content,
          attachments: b.attachments,
          reply_to: b.reply_to,
          kind: "chat",
        });
      return json({ id: b.client_request_id });
    }
    if (path === "/admin/agent-messaging/chats/manage") {
      const b = req.postDataJSON();
      if (b.action === "close") rooms[1].status = "adjourning";
      return json({ room_id: b.room_id });
    }
    if (path === "/admin/agent-messaging/chats/create")
      return json({ room_id: GROUP });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return {
    update: async () => {
      await expect.poll(() => Boolean(emit)).toBe(true);
      announce();
    },
    rooms,
    agents,
    events,
    sends,
    dropNext: () => {
      loseResponse = true;
    },
    failReads: (on: boolean) => {
      failReads = on;
    },
    failedReads: () => failedReads,
    // Someone else unpins, and the server announces it.
    unpinElsewhere: () => {
      pinned = [];
      announce();
    },
    // The next history read is answered late with the state as it is now.
    staleNext: async () => {
      armStale = true;
      staleServed = false;
      await expect.poll(() => Boolean(emit)).toBe(true);
      announce();
      await expect.poll(() => staleServed).toBe(true);
    },
  };
}
/** Recent is the list's last section: its heading opens it in place. */
const recentHeading = (page: Page) => page.getByRole("region", { name: "Conversation list" }).getByRole("button", { name: /^Recent( \d+)?$/ });
test("Recent keeps closed conferences readable independently of the session toolbar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixture(page);
  state.rooms[1].status = "adjourned";
  // The members share one object; the conference needs its own unreachable copy.
  state.rooms[1].members = [{ ...state.rooms[1].members[0], reachable: false }];
  await page.goto("/admin/agents");
  await expect(page.locator(`#room-${GROUP}`)).toBeVisible();
  await expect(page.locator(`#room-${CONF}`)).toHaveCount(0);
  const recent = recentHeading(page);
  const rows = page.getByRole("list", { name: /^Recent \d+$/ });
  await recent.click();
  await expect(recent).toHaveAttribute("aria-expanded", "true");
  await expect(page).toHaveURL(/list=recent/);
  await expect(rows.locator(`#room-${CONF}`)).toContainText("Ended");
  // Recent lists what is not current: the live room and agent keep their one row above it.
  await expect(rows.locator(`#room-${GROUP}`)).toHaveCount(0);
  await expect(rows.locator(`#client-${AGENT}`)).toHaveCount(0);
  await expect(page.locator(`#room-${GROUP}`)).toHaveCount(1);
  await page.locator(`#room-${CONF}`).click();
  await expect(page.getByText("This conference has ended.")).toBeVisible();
  // Recent is part of the address: closing it leaves the live conversations, and Back opens it again.
  await recent.click();
  await expect(page).not.toHaveURL(/list=recent/);
  await expect(page.locator(`#room-${GROUP}`)).toBeVisible();
  await expect(page.locator(`#room-${CONF}`)).toHaveCount(0);
  await page.goBack();
  await expect(page.locator(`#room-${CONF}`)).toBeVisible();
});
test("current rooms come from the server's live view with its counters", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixture(page);
  const views: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/admin/agent-messaging/chats") views.push(url.searchParams.get("view") ?? "");
  });
  Object.assign(state.rooms[0], { online_count: 1, member_count: 2, working_count: 0, last_event: { id: "e1", at: new Date().toISOString(), author_name: "Liliana", kind: "chat", snippet: "Ready for review" } });
  // The server's live view decides; a room it lists without an online member is hidden.
  Object.assign(state.rooms[1], { online_count: 0, member_count: 1 });
  state.agents[0].presence = "offline";
  await page.goto("/admin/agents");
  await expect(page.locator(`#room-${GROUP}`)).toContainText("1 of 2 online · Liliana: Ready for review");
  await expect(page.locator(`#room-${CONF}`)).toHaveCount(0);
  await expect(page.locator(`#client-${AGENT}`)).toHaveCount(0);
  expect(views).toContain("live");
  expect(views).not.toContain("history");
  expect(views).not.toContain("active");
  // Working members of the agent snapshot count first.
  state.agents[0].presence = "working";
  state.agents[0].activity = { state: "working", wait_reason: null, source: "engine", changed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() };
  await page.reload();
  await expect(page.getByRole("list", { name: /^Working \d+$/ }).locator(`#room-${GROUP}`)).toContainText("1 of 2 online · 1 working");
  // No agent online: a full state with the next actions.
  state.agents[0].presence = "offline";
  state.rooms[0].online_count = 0;
  await page.reload();
  await expect(page.getByRole("heading", { name: "No agent is online" })).toBeVisible();
  // The empty list offers Start agent beside the toolbar's.
  await expect(page.getByLabel("Conversation list").getByRole("button", { name: "Start agent" })).toBeVisible();
});
test("shared rooms sit beside direct chats; switching preserves drafts and targeted retry IDs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixture(page);
  await page.goto("/admin/agents");
  await page.locator(`#room-${GROUP}`).click();
  await expect(
    page.getByRole("heading", { name: "Release workshop" }),
  ).toBeVisible();
  await page
    .getByLabel("Message this conversation")
    .fill("Review the edge cases");
  await page.getByRole("button", { name: "Choose recipients" }).click();
  await page.getByRole("radio", { name: "Choose agents", exact: true }).check();
  await page.getByRole("checkbox", { name: "Liliana · Listening", exact: true }).check();
  await page.keyboard.press("Escape");
  await page.locator(`#room-${CONF}`).click();
  // Typed only once the other room is open: until then the field on the page is still the workshop's.
  await expect(page.getByRole("heading", { name: "Architecture review" })).toBeVisible();
  await page.getByLabel("Message this conversation").fill("Conference draft");
  await page.locator(`#room-${GROUP}`).click();
  await expect(page.getByLabel("Message this conversation")).toHaveValue(
    "Review the edge cases",
  );
  state.dropNext();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry send" })).toBeVisible();
  await page.getByRole("button", { name: "Retry send" }).click();
  await expect.poll(() => state.sends.length).toBe(2);
  expect(state.sends[0].client_request_id).toBe(
    state.sends[1].client_request_id,
  );
  expect(state.sends[0].recipients).toEqual([AGENT]);
  expect(state.sends[0].ask_all).toBe(false);
  await expect(page.getByLabel("Message this conversation")).toHaveValue("");
  await page.getByRole("button", { name: "New group chat" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("group", { name: "Conversation type" }).getByRole("button", { name: "Conference", exact: true }).click();
  await expect(page.getByText("You chair it; it ends by itself.", { exact: true })).toBeVisible();
  await page.getByLabel("Topic", { exact: true }).fill("Design review");
  await page.getByRole("button", { name: "Open conference" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
});
test("room drafts survive chat switches and protect leaving the workspace", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  await page.getByLabel("Message this conversation").fill("Keep this draft");
  await page.locator(`#room-${CONF}`).click();
  await expect(
    page.getByRole("heading", { name: "Architecture review" }),
  ).toBeVisible();
  await page.locator(`#room-${GROUP}`).click();
  await expect(page.getByLabel("Message this conversation")).toHaveValue(
    "Keep this draft",
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.locator('a[href="/admin/dashboard"]').first().click();
  await answerDraft(page, LEAVE, "Keep editing");
  await expect(page.getByLabel("Message this conversation")).toHaveValue(
    "Keep this draft",
  );
  await expect(page).toHaveURL(new RegExp(`room=${GROUP}`));
});
test("a room's draft survives the graph", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  await input.fill("For the workshop");
  const view = page.getByRole("group", { name: "View" });
  await view.getByRole("button", { name: "Graph" }).click();
  await expect(input).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await view.getByRole("button", { name: "Chats" }).click();
  await expect(input).toHaveValue("For the workshop");
});
test("a send answered late leaves the draft of the room opened meanwhile alone", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await fixture(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/admin/agent-messaging/chats/send", async (route) => { await held; await route.fallback(); });
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  await input.fill("For the workshop");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator(`#room-${CONF}`).click();
  await expect(page.getByRole("heading", { name: "Architecture review" })).toBeVisible();
  await input.fill("For the conference");
  release();
  await expect.poll(() => state.sends.length).toBe(1);
  await page.locator(`#room-${GROUP}`).click();
  await expect(page.getByRole("heading", { name: "Release workshop" })).toBeVisible();
  await expect(input).toHaveValue("");
  await page.locator(`#room-${CONF}`).click();
  await expect(page.getByRole("heading", { name: "Architecture review" })).toBeVisible();
  await expect(input).toHaveValue("For the conference");
});
test("a refused message says why until it is changed, and then goes as a new one", async ({ page }) => {
  const state = await fixture(page);
  const refused: Record<string, unknown>[] = [];
  await page.route("**/admin/agent-messaging/chats/send", (route) => {
    if (refused.length) return route.fallback();
    refused.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { status: "error", message: "Liliana left the room", code: "conflict" } });
  });
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  await input.fill("Is the rollout done?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const reason = page.getByRole("alert").filter({ hasText: "Not sent: Liliana left the room" });
  await expect(reason).toBeVisible();
  await expect(input).toHaveValue("Is the rollout done?");
  await input.fill("Is the rollout done everywhere?");
  await expect(reason).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(input).toHaveValue("");
  expect(state.sends).toHaveLength(1);
  expect(state.sends[0]).toMatchObject({ content: "Is the rollout done everywhere?" });
  expect(state.sends[0].client_request_id).not.toBe(refused[0].client_request_id);
});
test("a refresh that fails while somebody writes takes neither the text field nor the focus (INT-6)", async ({ page }) => {
  const state = await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  await input.fill("Half a ");
  state.failReads(true);
  await state.update();
  await expect(page.getByText("Could not refresh this conversation")).toBeVisible({ timeout: 15_000 });
  await expect(input).toBeFocused();
  await input.press("End");
  await page.keyboard.type("message");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0]).toMatchObject({ content: "Half a message" });
});
test("a refused invitation says why in the sheet, and the choice stays open", async ({ page }) => {
  await fixture(page);
  await page.route("**/admin/agent-messaging/addresses", (route) => route.fulfill({ json: { addresses: [{ id: "77777777-7777-4777-8777-777777777777", name: "Morgan", engine: "codex", address: "agent:morgan", alias: null, fqdn: "host02.example" }] } }));
  await page.route("**/admin/agent-messaging/chats/manage", (route) => route.fulfill({ status: 409, json: { status: "error", message: "Room is full", code: "conflict" } }));
  await page.goto(`/admin/agents?room=${GROUP}`);
  await page.getByRole("button", { name: "1 of 1 online", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await chooseOption(sheet.getByLabel("Invite an agent", { exact: true }), "Morgan");
  await sheet.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(sheet.getByRole("alert")).toHaveText("Not invited: Room is full");
  await expect(sheet.getByRole("button", { name: "Invite", exact: true })).toBeEnabled();
});
test("a conference seats eight agents, and one that was refused is changed and opened", async ({ page }) => {
  await fixture(page);
  const crew = Array.from({ length: 9 }, (_, i) => ({ id: `7777777${i + 1}-7777-4777-8777-777777777777`, name: `Agent ${i + 1}`, engine: "codex", address: `agent:${i + 1}`, alias: null, fqdn: "host01.example" }));
  await page.route("**/admin/agent-messaging/addresses", (route) => route.fulfill({ json: { addresses: crew } }));
  const asked: Record<string, unknown>[] = [];
  await page.route("**/admin/agent-messaging/chats/create", (route) => {
    asked.push(route.request().postDataJSON());
    return asked.length === 1 ? route.fulfill({ status: 409, json: { status: "error", message: "Agent 2 is already in a conference", code: "conflict" } }) : route.fallback();
  });
  await page.goto("/admin/agents");
  await page.getByRole("button", { name: "New group chat" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByLabel("Name", { exact: true }).fill("Design review");
  for (const agent of crew) await sheet.getByRole("checkbox", { name: agent.name }).check();
  // A group takes all nine; as a conference that is one too many.
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await sheet.getByRole("group", { name: "Conversation type" }).getByRole("button", { name: "Conference", exact: true }).click();
  await expect(sheet.getByRole("alert")).toHaveText("A conference holds at most 8 agents. Take 1 out.");
  await sheet.getByRole("button", { name: "Open conference" }).click();
  expect(asked).toHaveLength(0);
  const last = sheet.getByRole("checkbox", { name: "Agent 9" });
  await last.uncheck();
  await expect(last).toBeDisabled();
  await sheet.getByRole("button", { name: "Open conference" }).click();
  await expect(sheet.getByRole("alert")).toHaveText("Not created: Agent 2 is already in a conference");
  await sheet.getByRole("checkbox", { name: "Agent 2" }).uncheck();
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Open conference" }).click();
  await expect(sheet).toHaveCount(0);
  expect(asked).toHaveLength(2);
  expect(asked[1].client_request_id).not.toBe(asked[0].client_request_id);
});
test("operator conference closes gracefully", async ({ page }) => {
  await fixture(page);
  await page.goto(`/admin/agents?room=${CONF}`);
  await page.getByRole("button", { name: "1 of 1 online", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("codex · Listening")).toBeVisible();
  await page
    .getByRole("button", { name: "End conference", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "End Architecture review?" })
    .getByRole("button", { name: "End conference", exact: true })
    .click();
  await expect(
    page.getByText(
      "This conference is closing. Outstanding answers can still arrive.",
    ),
  ).toBeVisible();
});
for (const width of [1920, 1440, 768, 390, 320])
  for (const theme of ["light", "dark"] as const)
    test(`room conversation ${width}px ${theme}: reflow and accessibility`, async ({
      page,
    }, info) => {
      await page.setViewportSize({
        width,
        height:
          width === 1920
            ? 1080
            : width === 1440
              ? 900
              : width === 768
                ? 1024
                : 844,
      });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await fixture(page);
      await page.goto(`/admin/agents?room=${GROUP}`);
      await expect(page.getByLabel("Message this conversation")).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        )
        .toBe(true);
      const results = await new AxeBuilder({ page })
        .include('[aria-label="Shared conversation"]')
        .analyze();
      expect(results.violations).toEqual([]);
      await page.screenshot({
        path: info.outputPath(`shared-room-${width}-${theme}.png`),
        fullPage: true,
      });
      if (width < 1024) {
        await page
          .getByRole("button", { name: "Back to conversations" })
          .click();
        await expect(page.locator(`#room-${CONF}`)).toBeVisible();
      }
    });


test("managed run groups link to their report, fence generic membership and retain closed history", async ({page}) => {
  const state=await fixture(page);
  state.rooms[0].workflow_managed=true;state.rooms[0].workflow_run_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await page.goto(`/admin/agents?view=live&room=${GROUP}`);
  await expect(page.getByRole("link",{name:"Run report and controls"})).toHaveAttribute("href","/admin/workflows/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  await page.getByRole("button",{name:"Participants",exact:true}).click();
  await expect(page.getByText("Invitations, membership and closure are managed by the run.",{exact:false})).toBeVisible();
  await expect(page.getByText("Invite an agent",{exact:true})).toHaveCount(0);await expect(page.getByRole("button",{name:/^Remove .+ from the room$/})).toHaveCount(0);
  await page.keyboard.press("Escape");state.rooms[0].status="closed";await page.reload();
  await expect(page.getByText("This run is complete. Its group is closed; history remains readable.")).toBeVisible();
  await expect(page.getByLabel("Message this conversation")).toHaveCount(0);
  await expect(page.getByText("The release candidate is ready for review.",{exact:false})).toBeVisible();
  await recentHeading(page).click();await expect(page.locator(`#room-${GROUP}`)).toBeVisible();
});

test("one Send defaults to everyone, notes are explicit, and replies select the author", async ({ page }) => {
  const state = await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  const target = page.getByRole("button", { name: "Choose recipients" });
  await expect(target).toHaveText("To: Everyone");
  await expect(page.getByText("Nobody you ask is online right now")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ask the room" })).toHaveCount(0);
  await input.fill("Review together");
  await input.press("Shift+Enter");
  expect(state.sends).toHaveLength(0);
  await input.press("Enter");
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0]).toMatchObject({ ask_all: true, recipients: [] });
  expect(state.sends[0]).not.toHaveProperty("delivery_timing");
  await expect(input).toHaveValue("");
  await target.click();
  await page.getByRole("radio", { name: "Post without requesting replies" }).check();
  await page.keyboard.press("Escape");
  await input.fill("For the record");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.sends.length).toBe(2);
  expect(state.sends[1]).toMatchObject({ ask_all: false, recipients: [] });
  await expect(target).toHaveText("To: Everyone");
  const original = page.getByRole("article", { name: "Message from Liliana" });
  await original.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(target).toHaveText("To: Liliana");
  await input.fill("Please explain the authentication checks");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.sends.length).toBe(3);
  expect(state.sends[2]).toMatchObject({ ask_all: false, recipients: [AGENT], reply_to: "66666666-6666-4666-8666-666666666666" });
  const quote = page.getByRole("button", { name: /Reply to Liliana/ });
  await expect(quote).toContainText("release candidate");
  await quote.click();
  await expect(original).toBeFocused();
  await page.getByRole("article", { name: "Message from Ada" }).first().getByRole("button", { name: "Reply", exact: true }).click();
  await expect(target).toHaveText("To: Everyone");
});

test("deliver during the current turn is sent per message, kept for the room, and off for notes", async ({ page }) => {
  const state = await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  // It stands with the recipients: the button says who is asked, and that it reaches them during their turn.
  const target = page.getByRole("button", { name: "Choose recipients" });
  const now = page.getByRole("checkbox", { name: "Deliver during the current turn" });
  await target.click();
  await expect(now).not.toBeChecked();
  await now.check();
  await expect(page.getByText("Nothing is interrupted", { exact: false })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(target).toHaveText("To: Everyone · during the current turn");
  await input.fill("Hold the deploy");
  state.dropNext();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry send" })).toBeVisible();
  // Nothing is locked meanwhile; the unchanged message is the same request.
  await expect(target).toBeEnabled();
  await page.getByRole("button", { name: "Retry send" }).click();
  await expect.poll(() => state.sends.length).toBe(2);
  expect(state.sends[0]).toMatchObject({ ask_all: true, delivery_timing: "immediate" });
  expect(state.sends[1]).toEqual(state.sends[0]);
  await expect(input).toHaveValue("");
  await expect(target).toHaveText("To: Everyone · during the current turn");
  await target.click();
  await expect(now).toBeChecked();
  await page.getByRole("radio", { name: "Post without requesting replies" }).check();
  await expect(now).toBeDisabled();
  await expect(now).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(target).toHaveText("To: No reply requested");
  await input.fill("For the record");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.sends.length).toBe(3);
  expect(state.sends[2]).not.toHaveProperty("delivery_timing");
});

test("an empty explicit selection cannot send and unavailable agents stay selectable", async ({ page }) => {
  const state = await fixture(page);
  state.rooms[0].members.push({ ...state.rooms[0].members[0], id: "77777777-7777-4777-8777-777777777777", name: "Morgan", reachable: false });
  await page.goto(`/admin/agents?room=${GROUP}`);
  await page.getByLabel("Message this conversation").fill("A targeted question");
  await page.getByRole("button", { name: "Choose recipients" }).click();
  await page.getByRole("radio", { name: "Choose agents", exact: true }).check();
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await page.getByRole("checkbox", { name: "Morgan · Offline" }).check();
  await page.keyboard.press("Escape");
  // Nobody chosen is online: the composer says so before sending but never blocks.
  await expect(page.getByText("Nobody you ask is online right now")).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0].recipients).toEqual(["77777777-7777-4777-8777-777777777777"]);
});

for (const width of [320, 390, 1440]) for (const theme of ["light", "dark"]) {
  test(`long chat ${width}px ${theme}: continuous reading, keyboard access and full copy`, async ({ page, browserName, context }, info) => {
    if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(theme => localStorage.setItem("codex.theme", theme), theme);
    const state = await fixture(page);
    const text = "## Review outcome\n\n" + Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1}: Authentication and delivery evidence remain independently verifiable.\n\n`).join("") + "```sh\n" + "example-".repeat(80) + "\n```\n\n| Check | Outcome |\n| --- | --- |\n| Auth | Passed |\n\n[Final evidence marker](https://example.org/evidence)";
    state.events[0].content = text;
    await page.goto(`/admin/agents?room=${GROUP}`);
    const message = page.getByRole("article", { name: "Message from Liliana" });
    const history = page.getByRole("region", { name: "Conversation history" });
    const lastLink = message.getByRole("link", { name: "Final evidence marker" });
    await expect(message.getByRole("button", { name: "Show full message" })).toHaveCount(0);
    await history.focus();
    await history.press("Home");
    await expect(lastLink).not.toBeInViewport();
    // WebKit scrolls in steps and drops an End pressed before Home has arrived.
    await expect.poll(() => history.evaluate(node => node.scrollTop)).toBe(0);
    await history.press("End");
    await expect(lastLink).toBeInViewport();
    await lastLink.focus();
    await expect(lastLink).toBeFocused();
    expect(await history.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await message.getByRole("button", { name: "Message actions" }).click();
    await page.getByRole("button", { name: "Copy full message", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Copied full message" })).toBeVisible();
    await page.keyboard.press("Escape");
    const composer = page.getByRole("textbox", { name: "Message this conversation" });
    await composer.focus();
    await page.keyboard.press("Control+v");
    await expect(composer).toHaveValue(text);
    await composer.fill("");
    await history.focus();
    await history.press("Home");
    await expect(lastLink).not.toBeInViewport();
    await page.screenshot({ path: info.outputPath(`long-chat-${width}-${theme}.png`), fullPage: true });
    // Design round (AGENTS_DESIGN_SHOTS=<dir>): the room conversation and its participants sheet.
    const shots = process.env.AGENTS_DESIGN_SHOTS;
    if (shots) {
      await page.screenshot({ path: `${shots}/agents-room-${width}-${theme}.png` });
      await page.getByRole("button", { name: "Participants", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.screenshot({ path: `${shots}/agents-room-participants-${width}-${theme}.png` });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    if (width < 1024) await page.getByRole("button", { name: "Back to conversations" }).click();
    await page.locator(`#room-${CONF}`).click();
    if (width < 1024) await page.getByRole("button", { name: "Back to conversations" }).click();
    await page.locator(`#room-${GROUP}`).click();
    await expect(lastLink).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const axe = await new AxeBuilder({ page }).include('[aria-label="Shared conversation"]').analyze();
    expect(axe.violations).toEqual([]);
  });
}

test("new messages retain the reading position, and unresolvable replies explain missing history", async ({ page }) => {
  const state = await fixture(page);
  state.events.push(...Array.from({ length: 12 }, (_, i) => ({ ...state.events[0], id: `event-${i}`, created_at: new Date(Date.now() + i + 1).toISOString(), content: `Review ${i}. ` + "Further evidence. ".repeat(25) })));
  state.events[0].content = Array.from({length: 45}, (_, i) => `Evidence paragraph ${i + 1}.`).join("\n\n");
  state.events[0].reply_to = "older-event";
  Object.assign(state.events[0], { actor: "admin:1", name: "Ada", deliveries: [{ address_id: AGENT, status: "unreachable", raw_status: null }] });
  await page.goto(`/admin/agents?room=${GROUP}`);
  const history = page.getByRole("region", { name: "Conversation history" });
  await history.evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event("scroll")); });
  await expect(page.getByText("Load earlier history", { exact: false })).toBeVisible();
  await expect(page.getByText("0 of 1 answered · 1 not reached", { exact: true })).toBeVisible();
  await expect(page.getByText("Some agents could not be reached")).toHaveCount(0);
  const paragraph = history.getByText("Evidence paragraph 24.", { exact: true });
  await paragraph.evaluate(node => node.scrollIntoView({ block: "center" }));
  const readingOffset = await paragraph.evaluate(node => node.getBoundingClientRect().top);
  state.events.push({ ...state.events[0], id: "latest-event", reply_to: undefined, deliveries: [], created_at: new Date(Date.now() + 50).toISOString(), content: "A new contribution" });
  await state.update();
  await expect(history).toContainText("A new contribution");
  expect(await paragraph.evaluate(node => node.getBoundingClientRect().top)).toBeCloseTo(readingOffset, 0);
  await page.getByRole("button", { name: "New messages", exact: true }).click();
  const next = { ...state.events.at(-1), id: "following-event", created_at: new Date(Date.now() + 100).toISOString(), content: "Arrived while reading the latest message" };
  state.events.push(next);
  await state.update();
  await expect(history.getByText(next.content)).toBeInViewport();
});

test("More keeps reactions and pins reachable by keyboard and copy failures visible", async ({ page }) => {
  await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } }); });
  const message = page.getByRole("article", { name: "Message from Liliana" });
  const more = message.getByRole("button", { name: "Message actions" });
  await more.focus(); await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Copy full message", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Could not copy." })).toBeVisible();
  await page.getByRole("group", { name: "React" }).getByRole("button", { name: "React with 👍", exact: true }).click();
  await expect(message.getByRole("button", { name: /1 reaction, including yours/ })).toBeVisible();
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await expect(page.getByRole("button", { name: /1 pinned message/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
});

test("a confirmed pin or reaction is not dropped by a history read that began before it", async ({ page }) => {
  const room = await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  const message = page.getByRole("article", { name: "Message from Liliana" });
  await room.staleNext();
  await message.getByRole("button", { name: "Message actions" }).click();
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await expect(page.getByRole("button", { name: /1 pinned message/ })).toBeVisible();
  // The late answer lands after the confirmation, then a slow fresh read follows: the pin
  // must stay the whole time.
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(350);
    await expect(page.getByRole("button", { name: /1 pinned message/ }), `pin at ${i}`).toBeVisible({ timeout: 100 });
  }
  await page.keyboard.press("Escape");
  await room.staleNext();
  await message.getByRole("button", { name: "Message actions" }).click();
  await page.getByRole("group", { name: "React" }).getByRole("button", { name: "React with 👍", exact: true }).click();
  await expect(message.getByRole("button", { name: /1 reaction, including yours/ })).toBeVisible();
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(350);
    await expect(message.getByRole("button", { name: /1 reaction, including yours/ })).toBeVisible({ timeout: 100 });
  }
});

test("after a failed re-read, the next history read replaces a confirmed pin", async ({ page }) => {
  const room = await fixture(page);
  await page.goto(`/admin/agents?room=${GROUP}`);
  const message = page.getByRole("article", { name: "Message from Liliana" });
  await expect(message).toBeVisible();
  room.failReads(true);
  await message.getByRole("button", { name: "Message actions" }).click();
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await expect(page.getByRole("button", { name: /1 pinned message/ })).toBeVisible();
  await expect.poll(() => room.failedReads()).toBeGreaterThan(0);
  // The re-read after the pin and its one retry both fail; give the retry time to run out.
  let seen = -1;
  await expect.poll(async () => {
    const now = room.failedReads();
    const settled = now === seen;
    seen = now;
    return settled;
  }, { intervals: [2500], timeout: 15_000 }).toBe(true);
  await page.keyboard.press("Escape");
  room.failReads(false);
  room.unpinElsewhere();
  await expect(page.getByRole("button", { name: /1 pinned message/ })).toHaveCount(0);
});

test("own room messages summarise who answered in room words, and the header counts who is online and working", async ({ page }) => {
  const state = await fixture(page);
  const now = Date.now();
  const at = (ms: number) => new Date(now + ms).toISOString();
  const morgan = "77777777-7777-4777-8777-777777777777", ada = "88888888-8888-4888-8888-888888888888";
  state.rooms[0].members.push(
    { ...state.rooms[0].members[0], id: morgan, name: "Morgan", session_id: morgan },
    { ...state.rooms[0].members[0], id: ada, name: "Ada", session_id: ada, reachable: false },
  );
  state.agents[0].activity = { state: "working", wait_reason: null, source: "hook", changed_at: at(0), expires_at: null };
  state.events.push(
    { id: "ask", actor: "admin:1", name: "Ada", created_at: at(10), content: "Who checked the rollout?", attachments: [], kind: "chat",
      deliveries: [
        { address_id: AGENT, status: "accepted", raw_status: "accepted" },
        { address_id: morgan, status: "completed", raw_status: "completed" },
        { address_id: ada, status: "unreachable", raw_status: null },
      ] },
    { id: "answer", actor: `agent:${morgan}`, name: "Morgan", created_at: at(20), content: "I did.", attachments: [], kind: "chat", reply_to: "ask" },
    // An agent's own ask is not the operator's delivery to report.
    { id: "agent-ask", actor: `agent:${AGENT}`, name: "Liliana", created_at: at(30), content: "Anyone?", attachments: [], kind: "chat",
      deliveries: [{ address_id: morgan, status: "leased", raw_status: "leased" }] },
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/admin/agents?room=${GROUP}`);
  const own = page.getByRole("article", { name: "Message from Ada" });
  const summary = own.getByText("1 of 3 answered · 1 working · 1 not reached", { exact: true });
  await expect(summary).toBeVisible();
  await summary.click();
  const asked = own.getByRole("list", { name: "Who was asked" });
  await expect(asked.getByRole("listitem")).toHaveText(["Liliana · Working", "Morgan · Answered", "Ada · Not reached (offline)"]);
  // No raw bus status reaches the operator.
  await expect(own).not.toContainText("accepted");
  await expect(own).not.toContainText("unreachable");
  await expect(page.getByRole("article", { name: "Message from Liliana" }).filter({ hasText: "Anyone?" })).not.toContainText("answered");
  // Header: online by the roster, working by the agent snapshot; a click opens the members.
  await page.getByRole("button", { name: "2 of 3 online · 1 working", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("listitem")).toHaveText([/Liliana\s*Codex · Working/, /Morgan\s*Codex · Online/, /Ada\s*Codex · Offline/]);
  const axe = await new AxeBuilder({ page }).include('[aria-label="Shared conversation"]').analyze();
  expect(axe.violations).toEqual([]);
});

test("the header leaves working out when it is unknown, and an ended room shows no live counts", async ({ page }) => {
  const state = await fixture(page);
  await page.route("**/admin/agent-sessions", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.goto(`/admin/agents?room=${GROUP}`);
  await expect(page.getByRole("button", { name: "1 of 1 online", exact: true })).toBeVisible();
  await expect(page.getByText(/· \d+ working/)).toHaveCount(0);
  await expect(page.getByText("Group · 1 of 1 online", { exact: true })).toBeVisible();
  // Without the snapshot the directory row's server count stands in.
  state.rooms[0].working_count = 1;
  await state.update();
  await expect(page.getByRole("button", { name: "1 of 1 online · 1 working", exact: true })).toBeVisible();
  state.rooms[0].status = "closed";
  state.rooms[0].workflow_run_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await state.update();
  await expect(page.getByText("Group · Closed", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "1 of 1 online", exact: true })).toHaveCount(0);
});

test("the composer warns before sending when nobody it asks is online, and never blocks", async ({ page }) => {
  const state = await fixture(page);
  state.rooms[0].members = [{ ...state.rooms[0].members[0], reachable: false }];
  await page.goto(`/admin/agents?room=${GROUP}`);
  const input = page.getByLabel("Message this conversation");
  const warning = page.getByText("Nobody you ask is online right now", { exact: true });
  await expect(page.getByRole("button", { name: "Choose recipients" })).toHaveText("To: Everyone");
  await expect(warning).toBeVisible();
  await expect(input).toHaveAttribute("aria-describedby", "room-nobody-online");
  await input.fill("Status when you are back?");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  // A note asks nobody, so there is nobody to miss.
  await page.getByRole("button", { name: "Choose recipients" }).click();
  await page.getByRole("radio", { name: "Post without requesting replies" }).check();
  await page.keyboard.press("Escape");
  await expect(warning).toHaveCount(0);
  await page.getByRole("button", { name: "Choose recipients" }).click();
  await page.getByRole("radio", { name: "Everyone", exact: true }).check();
  await page.keyboard.press("Escape");
  await expect(warning).toBeVisible();
  await input.press("Control+Enter");
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0]).toMatchObject({ ask_all: true, content: "Status when you are back?" });
});
