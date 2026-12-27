import { chooseOption } from "./select-option";
import { installOwnerUpdates } from "./owner-stream";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const CODEX = "11111111-1111-4111-8111-111111111111";
const CLAUDE = "22222222-2222-4222-8222-222222222222";
const GROK = "33333333-3333-4333-8333-333333333333";
const KIMI = "55555555-5555-4555-8555-555555555555";
const SERVER = "agent:00000000-0000-4000-8000-000000000001";
function peer(id: string, engine: string) {
  const now = new Date().toISOString();
  return { id, address_id: id, address: `agent:${id}`, alias: `${engine}-review`, engine, host_id: 1, fqdn: `${engine}.example`, username: "operator", cwd: "/srv/fleet", enabled: true, continuity: "native", presence: "listening", readiness: "ready", adapter_protocol: "native", adapter_capabilities: {}, binding_generation: 1, current_session_id: id, receive_heartbeat_at: now, last_seen_at: now, created_at: now, joined_at: now, queue_depth: 0, host_secure: true, host_status: "active", host_engines: [engine], eligible: true, ineligible_reason: null };
}
async function fixtures(page: Page, manage = true) {
  const now = new Date().toISOString();
  const peers = [peer(CODEX, "codex"), peer(CLAUDE, "claude"), peer(GROK, "grok"), peer(KIMI, "kimi")];
  const groups = [{ id: "release", slug: "release", title: "Release review", description: "A scoped release audience", topic: "group:release", member_count: 2, created_at: now, updated_at: now }, { id: "security", slug: "security", title: "Security", description: "Only security subscribers", topic: "group:security", member_count: 1, created_at: now, updated_at: now }];
  const state = { peers, messages: [] as Array<Record<string, unknown>>, enabled: true, dropPublish: 0, failGroups: false, bodies: [] as Array<{path: string; body: Record<string, unknown>}>, calls: [] as string[], errors: [] as string[], groups, watchdogs: [] as Array<Record<string,unknown>> };
  // Firefox reports a module it was still fetching in the background when the test opened the next address.
  page.on("pageerror", (error) => { if (!error.message.startsWith("error loading dynamically imported module")) state.errors.push(error.message); });
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    if (!request.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(request.url()).pathname;
    state.calls.push(`${request.method()} ${path}`);
    const json = (data: unknown, status = 200) => route.fulfill({ status, json: data });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["admin.read", "agent_messaging.read", ...(manage ? ["agent_messaging.manage", "agent_portal.read", "agent_portal.manage"] : [])] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: now, dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: false });
    if (path === "/admin/watchdogs" && request.method() === "GET") {
      const target = new URL(request.url()).searchParams.get("target");
      return json({watchdogs:state.watchdogs.filter(w=>!target || w.target===target)});
    }
    if (path === "/admin/watchdogs" && request.method() === "POST") {
      const body=request.postDataJSON();state.bodies.push({path,body});
      const w={id:`watchdog-${state.watchdogs.length}`, ...body, status:"watching",version:1,deadline_at:new Date(Date.now()+Number(body.duration_seconds)*1000).toISOString(),last_progress_at:now,last_wake_at:null,next_wake_at:null,recovery_count:0,recovery_status:null,last_error:null,server_time:now};
      state.watchdogs.unshift(w);return json(w);
    }
    if (path.startsWith("/admin/watchdogs/") && path.endsWith("/disable")) {
      const body=request.postDataJSON();state.bodies.push({path,body});
      const w=state.watchdogs.find(w=>w.id===path.split("/")[3])!;w.status="disabled";w.version=Number(w.version)+1;return json(w);
    }
    if (path === "/admin/agent-messaging/state") return json({ enabled: state.enabled, addresses: 3, live_addresses: 3, relays: 1, open_conversations: 0, needs_fresh_start: state.messages.filter((m: { needs_fresh_start?: boolean }) => m.needs_fresh_start).length, messages: { queued: 0, leased: 0, accepted: 0, dead: 0, ambiguous: 0 }, directions: [], delivery: "ordered_at_least_once" });
    if (path === "/admin/agent-messaging/addresses") return json({ addresses: peers });
    if (path === "/admin/agent-messaging/conversations") return json({ conversations: [] });
    if (path === "/admin/agent-messaging/messages") return json({ messages: new URL(request.url()).searchParams.get("needs") === "fresh_start" ? state.messages.filter((m: { needs_fresh_start?: boolean }) => m.needs_fresh_start) : state.messages });
    if (path.endsWith('/discard')) {
      const id=path.split('/').at(-2);state.bodies.push({path,body:request.postDataJSON()});
      state.messages=state.messages.map((m)=>m.id===id?{...m,status:'canceled',needs_fresh_start:false,redrivable:false}:m);
      return json({message_id:id,status:'canceled',discarded_at:now});
    }
    if (path.endsWith('/fresh-start')) {
      state.bodies.push({path,body:request.postDataJSON()});
      state.messages[0] = {...state.messages[0],status:'queued',execution_version:2,last_error_code:null,needs_fresh_start:false,redrivable:false};
      return json({grant:{message_id:CODEX}});
    }
    if (path === "/admin/agent-messaging/groups") {
      if (request.method() === "POST") {
        const body = request.postDataJSON(); state.bodies.push({ path, body });
        const group = { ...groups[0], ...body, id: body.slug, topic: `group:${body.slug}`, member_count: 0 };
        groups.push(group);
        return json({ created: true, group });
      }
      return state.failGroups ? json({ message: "Groups unavailable" }, 503) : json({ groups });
    }
    if (path.startsWith("/admin/agent-messaging/groups/")) {
      const slug = path.split("/").at(-1);
      const group = groups.find((item) => item.slug === slug);
      return json({ group, members: slug === "release" ? peers.slice(0, 2) : slug === "security" ? peers.slice(2) : [] });
    }
    if (path === "/admin/agent-messaging/subscriptions") return json({ subscriptions: [{ topic: "group:release", subscriber_address_id: CODEX, subscriber_address: `agent:${CODEX}`, subscriber_engine: "codex", created_at: now }, { topic: "group:release", subscriber_address_id: CLAUDE, subscriber_address: `agent:${CLAUDE}`, subscriber_engine: "claude", created_at: now }, { topic: `agent:${CODEX}`, subscriber_address_id: GROK, subscriber_address: `agent:${GROK}`, subscriber_engine: "grok", created_at: now }, { topic: SERVER, subscriber_address_id: GROK, subscriber_address: `agent:${GROK}`, subscriber_engine: "grok", created_at: now }] });
    if (path === "/admin/agent-messaging/publish") {
      const body = request.postDataJSON(); state.bodies.push({ path, body });
      if (state.dropPublish-- > 0) return route.abort("failed");
      return json({ publication_id: "44444444-4444-4444-8444-444444444444", topic: body.topic, delivery_timing: body.delivery_timing ?? "after_turn", created: state.bodies.filter((item) => item.body.client_message_id === body.client_message_id).length === 1, recipient_count: body.topic === SERVER ? 1 : 2, deliveries: body.topic === SERVER ? [{ address_id: GROK, message_id: "server-message" }] : [{ address_id: CODEX, message_id: "codex-message" }, { address_id: CLAUDE, message_id: "claude-message" }], skipped: [{ address_id: "55555555-5555-4555-8555-555555555555", reason: "engine_disabled" }] });
    }
    return json({});
  });
  return state;
}
/** A group's own sheet, opened by its address. */
async function open(page: Page) {
  await page.goto("/admin/agent-messaging?view=groups&group=release");
  const sheet = page.getByRole("dialog", { name: "Release review", exact: true });
  await expect(sheet).toBeVisible({ timeout: 15_000 });
  await expect(sheet.getByRole("region", { name: "Followers" })).toContainText("codex-review");
  return sheet;
}
const closeSheet = async (page: Page) => {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
};

test("groups expose opt-in audiences and individual follows on desktop and mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); const state = await fixtures(page); const release = await open(page);
  const serious = async () => (await new AxeBuilder({ page }).analyze()).violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""));
  const members = page.getByRole("dialog").getByRole("region", { name: "Followers" });
  await expect(members).toContainText("claude-review"); await expect(members).not.toContainText("grok-review");
  await expect(release.getByLabel("Message to the followers")).toBeVisible();
  expect(await serious()).toEqual([]);
  await closeSheet(page);
  await expect(page).not.toHaveURL(/group=/);

  // The list names everything that can be followed, and who follows it.
  const row = (name: string) => page.getByRole("row").filter({ has: page.getByRole("button", { name, exact: true }) });
  await expect(row("Release review")).toContainText("codex-review, claude-review");
  await expect(row("Updates from the server")).toContainText("grok-review");
  await expect(row("Security")).toContainText("1 agent");
  await expect(row("Updates from codex-review")).toContainText("grok-review");
  await page.getByRole("button", { name: "Updates from codex-review", exact: true }).click();
  await expect(members).toContainText("grok-review");
  await expect(page.getByRole("dialog").getByRole("link", { name: "open Agents" })).toHaveAttribute("href", "/admin/agents");
  await expect(page.getByLabel("Message to the followers")).toHaveCount(0);
  await closeSheet(page);
  await page.getByRole("textbox", { name: "Search groups, agents" }).fill("grok");
  await expect(row("Release review")).toHaveCount(0);
  await expect(row("Updates from the server")).toBeVisible();
  expect(await serious()).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("agent-messaging-groups-desktop.png"), fullPage: true });

  await page.getByRole("textbox", { name: "Search groups, agents" }).fill("");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Security", exact: true }).click();
  await expect(page).toHaveURL(/group=security/); await expect(members).toContainText("grok-review");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("agent-messaging-groups-mobile.png"), fullPage: true });
  expect(state.errors).toEqual([]);
});

test("publication retries reuse the receipt ID and expose each scoped recipient", async ({ page }) => {
  const state = await fixtures(page); state.dropPublish = 1; const sheet = await open(page);
  await sheet.getByLabel("Message to the followers").fill("Release ready for review");
  await sheet.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Retry publication" })).toBeVisible();
  await expect(sheet.getByLabel("Message to the followers")).toHaveValue("Release ready for review");
  await sheet.getByRole("button", { name: "Retry publication" }).click();
  const receipt = sheet.getByRole("status", { name: "Publication receipt" });
  await expect(receipt).toContainText("Queued for 2 agents, it was already published");
  expect(state.bodies[0].body.client_message_id).toBe(state.bodies[1].body.client_message_id);
  expect(state.bodies[0].body.topic).toBe("group:release");
  await receipt.getByRole("button", { name: /^Who gets it/ }).click();
  await expect(receipt.getByRole("listitem").filter({ hasText: "codex-review" })).toContainText(/queued\s+codex-message/);
  await expect(receipt.getByRole("listitem").filter({ hasText: "claude-review" })).toContainText(/queued\s+claude-message/);
  await expect(receipt).not.toContainText("grok-review");
  await expect(receipt.getByRole("listitem").filter({ hasText: "kimi-review" })).toContainText("left out: its engine is off");
  expect(state.calls.some((call) => call.includes("/reveal"))).toBe(false);
});

test("editing a failed publication creates a new ID and Server followers are explicit", async ({ page }) => {
  const state = await fixtures(page); state.dropPublish = 1; const release = await open(page);
  await release.getByLabel("Message to the followers").fill("First draft");
  await release.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(release.getByRole("button", { name: "Retry publication" })).toBeVisible();
  await closeSheet(page);

  // The server's own followers are an audience of their own, with their own message.
  await page.getByRole("button", { name: "Updates from the server", exact: true }).click();
  const server = page.getByRole("dialog", { name: "Updates from the server", exact: true });
  await expect(server.getByRole("region", { name: "Followers" })).toContainText("grok-review");
  await expect(server.getByLabel("Message to the followers")).toHaveValue("");
  await server.getByLabel("Message to the followers").fill("Server feed update");
  await server.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(server.getByRole("status", { name: "Publication receipt" })).toContainText("Queued for 1 agent");
  expect(state.bodies[1].body.client_message_id).not.toBe(state.bodies[0].body.client_message_id);
  expect(state.bodies[1].body.topic).toBe(SERVER);
  await closeSheet(page);

  // The unsent message of the group survived all that: unchanged it retries under its id, edited it is a new one.
  await page.getByRole("button", { name: "Release review", exact: true }).click();
  await expect(release.getByLabel("Message to the followers")).toHaveValue("First draft");
  await expect(release.getByRole("button", { name: "Retry publication" })).toBeVisible();
  await release.getByLabel("Message to the followers").fill("Second draft");
  await release.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(release.getByRole("status", { name: "Publication receipt" })).toContainText("Queued for 2 agents");
  expect(state.bodies[2].body).toMatchObject({ topic: "group:release", content: "Second draft" });
  expect(state.bodies[2].body.client_message_id).not.toBe(state.bodies[0].body.client_message_id);
});

test("delivery timing defaults to after-turn and an edited timing has a new retry identity", async ({ page }) => {
  const state = await fixtures(page); state.dropPublish = 1; const sheet = await open(page);
  const more = sheet.getByRole("button", { name: /^More options/ });
  await expect(more).toContainText("arrives after the current turn");
  await sheet.getByLabel("Message to the followers").fill("Important coordination update");
  await sheet.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Retry publication" })).toBeVisible();
  expect(state.bodies[0].body.delivery_timing).toBe("after_turn");
  await more.click();
  await chooseOption(sheet.getByLabel("Arrives", { exact: true }), "During the current turn");
  await expect(sheet.getByText("Shown while the agent works", { exact: false })).toBeVisible();
  await sheet.getByRole("button", { name: "Publish", exact: true }).click();
  const receipt = sheet.getByRole("status", { name: "Publication receipt" });
  // The click returns before the request is routed; the receipt shows it was answered.
  await expect(receipt).toContainText("Arrives during the current turn");
  expect(state.bodies[1].body.delivery_timing).toBe("immediate");
  expect(state.bodies[1].body.client_message_id).not.toBe(state.bodies[0].body.client_message_id);
  await expect(receipt).toContainText("Queued is not yet delivered");
});

test("creating a group never enrolls agents and preserves a shareable group link", async ({ page }) => {
  const state = await fixtures(page); await page.goto("/admin/agent-messaging?view=groups");
  await page.getByRole("button", { name: "New group", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "New group", exact: true });
  // The short name follows the name until somebody writes their own.
  await sheet.getByLabel("Name", { exact: true }).fill("Incident review");
  await expect(sheet.getByLabel("Short name", { exact: true })).toHaveValue("incident-review");
  await sheet.getByRole("button", { name: "Create group", exact: true }).click();
  await expect(page).toHaveURL(/group=incident-review/);
  await expect(page.getByRole("dialog", { name: "Incident review", exact: true }).getByRole("region", { name: "Followers" })).toContainText("Nobody follows it yet");
  expect(state.bodies).toEqual([{ path: "/admin/agent-messaging/groups", body: { slug: "incident-review", title: "Incident review" } }]);
});

test("a group without a name is not sent: the field says what is missing", async ({ page }) => {
  const state = await fixtures(page); await page.goto("/admin/agent-messaging?view=groups");
  await page.getByRole("button", { name: "New group", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "New group", exact: true });
  const name = sheet.getByLabel("Name", { exact: true });
  await sheet.getByRole("button", { name: "Create group", exact: true }).click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAccessibleDescription("Give the group a name.");
  await name.fill("Incident review");
  await expect(sheet.getByText("Give the group a name.")).toHaveCount(0);
  expect(state.bodies).toEqual([]);
});

test("read grants gate writes while subscriptions remain visible", async ({ page }) => {
  const readState = await fixtures(page, false); const sheet = await open(page);
  await expect(sheet.getByLabel("Message to the followers")).toHaveCount(0);
  await expect(sheet.getByText("agent_messaging.manage")).toBeVisible();
  await closeSheet(page);
  await expect(page.getByRole("button", { name: "New group", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Updates from codex-review", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("region", { name: "Followers" })).toContainText("grok-review");
  await expect(page.getByRole("link", { name: "open Agents" })).toHaveCount(0);
  expect(readState.bodies).toEqual([]);
});

test("disabled messaging retains group inspection and the unsent draft", async ({ page }) => {
  const state = await fixtures(page); state.enabled = false; const sheet = await open(page);
  await sheet.getByLabel("Message to the followers").fill("Keep this until messaging is enabled");
  await expect(sheet.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();
  await closeSheet(page);
  await expect(page.getByText("Messaging is off", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "New group", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Release review", exact: true }).click();
  await expect(sheet.getByLabel("Message to the followers")).toHaveValue("Keep this until messaging is enabled");
  expect(state.bodies).toEqual([]);
});

test("direction receipts include every engine and Server while groups keep focus", async ({ page }) => {
  await fixtures(page);
  await page.route("**/admin/agent-messaging/state", (route) => route.fulfill({ json: {
    enabled: true, addresses: 3, live_addresses: 3, relays: 1, open_conversations: 0,
    messages: { queued: 0, leased: 0, accepted: 0, dead: 0, ambiguous: 0 },
    directions: ["codex", "claude", "grok", "kimi"].flatMap(source_engine => ["codex", "claude", "grok", "kimi"].map(target_engine => ({ source_engine, target_engine, total: 2, completed: 1, pending: 1, dead: 0, ambiguous: 0 }))),
    server_directions: ["codex", "claude", "grok", "kimi"].flatMap(engine => [{ source_engine: "server", target_engine: engine, total: 2, completed: 2, pending: 0, dead: 0, ambiguous: 0 }, { source_engine: engine, target_engine: "server", total: 3, completed: 3, pending: 0, dead: 0, ambiguous: 0 }]),
  } }));
  await page.goto("/admin/agent-messaging?view=groups");
  await expect(page.getByRole("button", { name: "Release review", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Traffic by engine")).toHaveCount(0);
  await page.getByRole("button", { name: "Messaging options", exact: true }).click();
  const traffic = page.getByRole("region", { name: "Traffic by engine" });
  const cell = (from: string, to: string, total: number) => expect(traffic.getByRole("cell", { name: `${from} → ${to} ${total}`, exact: true })).toBeVisible();
  const names: Record<string, string> = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" };
  for (const engine of ["codex", "claude", "grok", "kimi"]) {
    await cell("Server", names[engine], 2);
    await cell(names[engine], "Server", 3);
    for (const target of ["codex", "claude", "grok", "kimi"]) await cell(names[engine], names[target], 2);
  }
});

test("a failed audience refresh blocks publication and keeps the draft until recovery", async ({ page }) => {
  const state = await fixtures(page); const emit = await installOwnerUpdates(page); const sheet = await open(page);
  await sheet.getByLabel("Message to the followers").fill("Retain this scoped draft");
  await expect(sheet.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();
  state.failGroups = true;
  await emit("agent_messaging.groups.changed");
  await expect(sheet.getByRole("button", { name: "Retry groups", exact: true })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();
  await expect(sheet.getByLabel("Message to the followers")).toHaveValue("Retain this scoped draft");
  state.failGroups = false;
  await sheet.getByRole("button", { name: "Retry groups", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();
  expect(state.bodies).toEqual([]);
});

test("publication limits count UTF-8 bytes and accept the documented boundary", async ({ page }) => {
  const state = await fixtures(page); const sheet = await open(page);
  await sheet.getByLabel("Message to the followers").fill("💬".repeat(7681));
  await expect(sheet.getByText("Too long: 30,724 of 30,720 bytes")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();
  expect(state.bodies).toEqual([]);
  await sheet.getByLabel("Message to the followers").fill("💬".repeat(7680));
  await expect(sheet.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();
  await sheet.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(sheet.getByRole("status", { name: "Publication receipt" })).toBeVisible();
  expect(Buffer.byteLength(String(state.bodies[0].body.content), "utf8")).toBe(30 * 1024);
});

test('ordinary missing transcripts require one explicit approval, while wakes and read-only users cannot approve',async({page})=>{
  const state=await fixtures(page),now=new Date().toISOString();
  const message={id:CODEX,conversation_id:CLAUDE,sequence:1,kind:'request',work_kind:'request',status:'dead',execution_version:1,task_result_status:null,last_error_code:'native_transcript_missing',content_bytes:5,attempts:1,created_at:now,sender:peer(CLAUDE,'claude'),target:peer(GROK,'grok')};
  state.messages=[{...message,needs_fresh_start:true,redrivable:true},{...message,id:GROK,kind:'schedule',work_kind:'schedule',needs_fresh_start:false,redrivable:false}];
  // The one state only an operator can release is the first thing on the page, and leads to exactly those messages.
  await page.goto('/admin/agent-messaging');
  await expect(page.getByTestId('verdict')).toContainText('1 task waits for a fresh-start approval');
  await expect(page.getByRole('navigation',{name:'Messaging sections'}).getByRole('link',{name:'Deliveries (1 task needs you)'})).toBeVisible();
  await page.getByRole('link',{name:'Review it'}).click();
  await expect(page).toHaveURL(/view=deliveries/);
  await expect(page).toHaveURL(/needs=fresh_start/);
  const approve=page.getByRole('button',{name:'Approve fresh start',exact:true});
  await expect(approve).toHaveCount(1);
  // The wake-up beside it has no approval, and its sheet offers none; the task can also be sent again.
  await page.goto('/admin/agent-messaging?view=deliveries');
  await expect(approve).toHaveCount(1);
  const rows=page.getByRole('button',{name:'claude-review → grok-review',exact:true});
  await expect(rows).toHaveCount(2);
  await rows.nth(1).click();
  const sheet=page.getByRole('dialog',{name:'claude-review → grok-review',exact:true});
  await expect(sheet).toContainText('Wake-up');
  await expect(sheet.getByRole('button',{name:/Approve|Send again|Discard/})).toHaveCount(0);
  await closeSheet(page);
  await rows.first().click();
  await expect(sheet.getByRole('button',{name:'Send again',exact:true})).toHaveCount(1);
  await closeSheet(page);
  await approve.click();
  await page.getByLabel('Why is a fresh start authorized?').fill('Operator requests replacement for this work');
  await page.getByRole('dialog').getByRole('button',{name:'Approve fresh start',exact:true}).click();
  await expect(approve).toHaveCount(0);
  expect(state.bodies.at(-1)?.body).toEqual({version:1,reason:'Operator requests replacement for this work'});
  await page.setViewportSize({width:390,height:844});
  const readOnly=await fixtures(page,false);readOnly.messages=[{...message,needs_fresh_start:true,redrivable:true}];
  await page.goto('/admin/agent-messaging?view=deliveries');
  await rows.click();
  await expect(sheet).toContainText('None reported');
  await expect(sheet.getByText('agent_messaging.manage')).toBeVisible();
  await expect(approve).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Send again'})).toHaveCount(0);
});


test('work waiting for a fresh start can be discarded one by one or all at once, with a reason',async({page})=>{
  const state=await fixtures(page),now=new Date().toISOString();
  const message={conversation_id:CLAUDE,sequence:1,kind:'request',work_kind:'request',status:'dead',execution_version:1,task_result_status:null,last_error_code:'native_transcript_missing',content_bytes:5,attempts:1,created_at:now,sender:peer(CLAUDE,'claude'),target:peer(GROK,'grok'),needs_fresh_start:true,redrivable:false};
  state.messages=[{...message,id:CODEX},{...message,id:CLAUDE,execution_version:3},{...message,id:GROK}];
  await page.goto('/admin/agent-messaging');
  await expect(page.getByTestId('verdict')).toContainText('3 tasks wait for a fresh-start approval');
  await page.getByRole('link',{name:'Review them'}).click();
  await expect(page.getByRole('button',{name:'Discard',exact:true})).toHaveCount(3);
  // One item: its own dialog, its own version.
  await page.getByRole('button',{name:'Discard',exact:true}).nth(1).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('button',{name:'Discard task',exact:true})).toBeDisabled();
  await dialog.getByLabel('Why is the work discarded?').fill('Stale task');
  await dialog.getByRole('button',{name:'Discard task',exact:true}).click();
  await expect(page.getByRole('button',{name:'Discard',exact:true})).toHaveCount(2);
  expect(state.bodies.at(-1)).toEqual({path:`/admin/agent-messaging/messages/${CLAUDE}/discard`,body:{version:3,reason:'Stale task'}});
  // The rest at once: one reason, one call each.
  await page.getByRole('button',{name:'Discard all 2'}).click();
  await dialog.getByLabel('Why is the work discarded?').fill('Cleanup');
  await dialog.getByRole('button',{name:'Discard 2',exact:true}).click();
  await expect(page.getByText('No task waits for a fresh start')).toBeVisible();
  expect(state.bodies.slice(-2).map(b=>b.path).sort()).toEqual([`/admin/agent-messaging/messages/${CODEX}/discard`,`/admin/agent-messaging/messages/${GROK}/discard`].sort());
  // Read-only operators see no discard.
  const readOnly=await fixtures(page,false);readOnly.messages=[{...message,id:CODEX}];
  await page.goto('/admin/agent-messaging?view=deliveries&needs=fresh_start');
  await page.getByRole('button',{name:'claude-review → grok-review',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('None reported');
  await expect(page.getByRole('button',{name:/^Discard/})).toHaveCount(0);
});

test('a task that changed meanwhile is decided again about what it is now',async({page})=>{
  const state=await fixtures(page),now=new Date().toISOString();
  state.messages=[{id:CODEX,conversation_id:CLAUDE,sequence:1,kind:'request',work_kind:'request',status:'dead',execution_version:1,task_result_status:null,last_error_code:'native_transcript_missing',content_bytes:5,attempts:1,created_at:now,sender:peer(CLAUDE,'claude'),target:peer(GROK,'grok'),needs_fresh_start:true,redrivable:false}];
  const sent:string[]=[];
  // The server refuses whatever names another version than the task has.
  await page.route(/\/messages\/[^/]+\/(fresh-start|discard)$/,async route=>{
    const {version}=route.request().postDataJSON();sent.push(`${new URL(route.request().url()).pathname.split('/').at(-1)} ${version}`);
    return version===state.messages[0].execution_version && state.messages[0].needs_fresh_start ? route.fallback() : route.fulfill({status:409,json:{message:'Message changed; retrieve it again',code:'agent_execution_version_conflict'}});
  });
  await page.goto('/admin/agent-messaging?view=deliveries');
  const dialog=page.getByRole('dialog'),alert=dialog.getByRole('alert');
  await page.getByRole('button',{name:'Approve fresh start',exact:true}).click();
  await dialog.getByLabel('Why is a fresh start authorized?').fill('Replacement approved');
  state.messages[0]={...state.messages[0],execution_version:3};
  const approve=dialog.getByRole('button',{name:'Approve fresh start',exact:true});
  await approve.click();
  await expect(alert).toHaveText('The task changed in the meantime. Confirm again to go on.');
  await expect(dialog.getByLabel('Why is a fresh start authorized?')).toHaveValue('Replacement approved');
  // Meanwhile somebody else decided: nothing is left to confirm.
  state.messages[0]={...state.messages[0],execution_version:4,needs_fresh_start:false};
  await approve.click();
  await expect(alert).toHaveText('The task no longer waits for a fresh start.');
  await expect(approve).toBeDisabled();
  expect(sent).toEqual(['fresh-start 1','fresh-start 3']);
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  // The same for a discard, up to the end.
  state.messages[0]={...state.messages[0],needs_fresh_start:true};
  await page.reload();
  await page.getByRole('button',{name:'Discard',exact:true}).click();
  await dialog.getByLabel('Why is the work discarded?').fill('Stale task');
  state.messages[0]={...state.messages[0],execution_version:5};
  const discard=dialog.getByRole('button',{name:'Discard task',exact:true});
  await discard.click();
  await expect(alert).toHaveText('The task changed in the meantime. Confirm again to go on.');
  await discard.click();
  await expect(dialog).toHaveCount(0);
  expect(sent.slice(2)).toEqual(['discard 4','discard 5']);
});

test('a link to a related message closes the sheet and shows that message',async({page})=>{
  const state=await fixtures(page),now=new Date().toISOString();
  const message={conversation_id:CLAUDE,sequence:1,kind:'message',status:'completed',execution_version:1,content_bytes:5,attempts:1,created_at:now,sender:peer(CLAUDE,'claude'),target:peer(GROK,'grok')};
  state.messages=[{...message,id:CODEX,superseded_by_id:GROK}];
  await page.goto('/admin/agent-messaging?view=deliveries');
  await page.getByRole('button',{name:'claude-review → grok-review',exact:true}).click();
  await page.getByRole('dialog').getByRole('link',{name:'Show the newer message'}).click();
  await expect(page).toHaveURL(new RegExp(`message_id=${GROK}`));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('One message and what belongs to it')).toBeVisible();
});

test("watchdog operator controls protect all four engines and show authoritative metadata", async ({page})=>{
  const state=await fixtures(page);await page.goto("/admin/agent-messaging?view=addresses");
  const panel=page.getByTestId("watchdog-panel");
  for(const [i,engine] of ["codex","claude","grok","kimi"].entries()){
    await page.getByRole("button",{name:`${engine}-review`,exact:true}).click();
    await expect(panel).toContainText("Off");await panel.getByRole("button",{name:/^Watchdog/}).click();
    await panel.getByLabel("Task name",{exact:true}).fill(`task-${i}`);
    await panel.getByLabel("What to continue with").fill("Finish the current task and verify it");
    await expect(panel.getByLabel("Watch for (hours)")).toHaveValue("2");
    await expect(panel.getByLabel("No progress for (minutes)")).toHaveValue("10");
    await panel.getByRole("button",{name:"Turn on watchdog"}).click();
    await expect(panel).toContainText("Watching");await expect(panel).toContainText(`task-${i}`);
    // The list behind the sheet says which agents are covered; one of them now.
    await expect(page.getByRole("row",{includeHidden:true}).filter({hasText:"Recovery on"})).toHaveCount(1);
    const body=state.bodies.at(-1)!.body;expect(body.duration_seconds).toBe(7200);expect(body.progress_timeout_seconds).toBe(600);expect(body.target).toBe(`agent:${state.peers[i].id}`);
    await panel.getByRole("button",{name:"About Watchdog"}).click();await expect(page.getByText("The agent reports every 15 seconds",{exact:false})).toBeVisible();await panel.getByRole("button",{name:"About Watchdog"}).click();
    await panel.getByRole("button",{name:"Turn off watchdog"}).click();await expect(panel).toContainText("Off");await expect(panel).not.toContainText("Watching");expect(state.bodies.at(-1)!.body).toEqual({version:1});
    if(engine==="kimi"){
      await page.setViewportSize({width:390,height:844});
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
      await page.screenshot({path:test.info().outputPath("watchdog-admin-mobile.png"),fullPage:true});
    }
    await closeSheet(page);
  }
  expect(state.errors).toEqual([]);
});

test("watchdog read capability exposes status without recovery controls",async({page})=>{
  const state=await fixtures(page,false);state.watchdogs.push({id:"read-only",target:`agent:${CODEX}`,task_key:"release",status:"capacity_wait",version:1,deadline_at:new Date(Date.now()+3600000).toISOString(),last_progress_at:new Date().toISOString(),last_wake_at:null,next_wake_at:new Date(Date.now()+300000).toISOString(),recovery_count:2,last_error:"schedule_capacity"});
  await page.goto("/admin/agent-messaging?view=addresses");
  await page.getByRole("button",{name:"codex-review",exact:true}).click();
  const panel=page.getByTestId("watchdog-panel");await expect(panel).toContainText("Waiting for capacity");
  await panel.getByRole("button",{name:/^Watchdog/}).click();
  await expect(panel).toContainText("schedule_capacity");await expect(panel).toContainText("2 times");
  await expect(panel.getByRole("button",{name:/Turn o/})).toHaveCount(0);await expect(panel.getByRole("textbox")).toHaveCount(0);
  expect(state.bodies).toEqual([]);expect(state.errors).toEqual([]);
});


test("managed workflow group explains run-owned membership and hides generic publication", async ({page}) => {
  const state=await fixtures(page);Object.assign(state.groups[0],{workflow_managed:true,workflow_run_id:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",status:"closed"});const sheet=await open(page);
  await expect(sheet.getByRole("link",{name:"Open the run"})).toHaveAttribute("href","/admin/workflows/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  await expect(sheet.getByText("A workflow run decides who is in it; the run is closed and its history is kept.",{exact:false})).toBeVisible();
  await expect(sheet.getByLabel("Message to the followers")).toHaveCount(0);await expect(sheet.getByRole("button",{name:"Publish"})).toHaveCount(0);
});

const CONVERSATION = "66666666-6666-4666-8666-666666666666";
function transcriptFixture(reveal: boolean) {
  const at = (minutes: number) => new Date(Date.now() - (60 - minutes) * 60_000).toISOString();
  const codex = { ...peer(CODEX, "codex"), name: "Ada" };
  const claude = { ...peer(CLAUDE, "claude"), name: "Therese" };
  const base = { conversation_id: CONVERSATION, reply_to_message_id: null, redrive_of_message_id: null, delivery_class: "coordination", delivery_timing: "after_turn", content_bytes: 64, attempts: 1, expires_at: at(600), last_error_code: null, accepted_at: null, completed_at: null, ambiguous_at: null, dead_at: null, expired_at: null, canceled_at: null };
  const messages = [
    { ...base, id: "70000000-0000-4000-8000-000000000003", sequence: 3, sender: codex, target: claude, kind: "message", status: "dead", redrivable: true, last_error_code: "receiver_gone", created_at: at(20), updated_at: at(20), content: "Thanks — **merged** into main." },
    { ...base, id: "70000000-0000-4000-8000-000000000002", sequence: 2, sender: claude, target: codex, kind: "reply", status: "completed", created_at: at(10), updated_at: at(10), content: "Tests are green, ready to merge." },
    { ...base, id: "70000000-0000-4000-8000-000000000001", sequence: 1, sender: codex, target: claude, kind: "request", work_kind: "task", status: "completed", created_at: at(0), updated_at: at(0), content: "Can you run the API suite on the transcript branch?", task_results: [{ claim_id: "c1", created_at: at(9), task_result: { status: "succeeded", summary: "suite passed" } }] },
  ];
  const conversation = { id: CONVERSATION, address_a: codex, address_b: claude, status: "open", next_sequence: 4, created_at: at(0), last_activity_at: at(20), canceled_at: null, canceled_by: null, cancel_reason: null };
  return { messages, conversation, reveal };
}
async function transcriptRoutes(page: Page, reveal: boolean) {
  const state = await fixtures(page);
  const data = transcriptFixture(reveal);
  await page.route("**/admin/auth/status", (route) => route.fulfill({ json: { authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["admin.read", "agent_messaging.read", "agent_messaging.manage", ...(reveal ? ["agent_messaging.reveal_content"] : [])] } }));
  await page.route("**/admin/agent-messaging/conversations*", (route) => route.fulfill({ json: { conversations: [data.conversation] } }));
  await page.route("**/admin/agent-messaging/messages?*", (route) => route.fulfill({ json: { messages: data.messages.map(({ content: _content, task_results: _tasks, ...rest }) => rest) } }));
  await page.route("**/admin/agent-messaging/messages/read", (route) => route.fulfill({ json: { messages: data.messages } }));
  return state;
}

test("conversations and the delivery log show decoded messages as a chat without a reveal click", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await transcriptRoutes(page, true);
  await page.goto("/admin/agent-messaging");
  // The list says at once which conversation has a message that did not arrive.
  await expect(page.getByRole("row").filter({ hasText: "Therese" })).toContainText("1 not delivered");
  await page.getByRole("button", { name: "Ada ↔ Therese" }).click();
  const thread = page.getByRole("region", { name: "Messages between Ada ↔ Therese" });
  await expect(thread).toContainText("Can you run the API suite on the transcript branch?");
  await expect(thread).toContainText("Tests are green, ready to merge.");
  await expect(thread.locator("strong", { hasText: "merged" })).toBeVisible();
  const items = thread.locator("li").filter({ hasText: /\S/ });
  await expect(items.filter({ hasText: "Can you run the API suite" })).toHaveClass(/items-start/);
  await expect(items.filter({ hasText: "Tests are green" })).toHaveClass(/items-end/);
  await expect(page.getByRole("button", { name: "Reveal content" })).toHaveCount(0);
  const axe = await new AxeBuilder({ page }).include("[role=dialog]").analyze();
  expect(axe.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("messaging-sidebar.png") });

  await page.getByRole("button", { name: "Open delivery log" }).click();
  const log = page.getByRole("table", { name: "Deliveries" });
  await expect(log).toContainText("Tests are green, ready to merge.");
  // What did not arrive stands above the rest, with its reason.
  await expect(log.getByRole("row").filter({ hasText: "Thanks — merged into main." })).toContainText("Not delivered · receiver_gone");
  expect(await log.getByRole("row").filter({ hasText: / → | ago|now/ }).first().textContent()).toContain("Thanks — merged into main.");
  await expect(page.getByRole("button", { name: "Reveal content" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("messaging-delivery-log.png"), fullPage: true });

  // One message, and what its agent reported about the task.
  const sheet = page.getByRole("dialog");
  await log.getByRole("row").filter({ hasText: "Can you run the API suite" }).getByRole("button", { name: "Ada → Therese" }).click();
  await expect(sheet).toContainText("Succeeded: suite passed");
  await expect(sheet.getByRole("button", { name: "Send again" })).toHaveCount(0);
  await closeSheet(page);
  await log.getByRole("row").filter({ hasText: "Thanks — merged into main." }).getByRole("button", { name: "Ada → Therese" }).click();
  await expect(sheet).toContainText("receiver_gone");
  await expect(sheet.getByRole("button", { name: "Send again" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await closeSheet(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(state.calls.some((call) => call.includes("/reveal"))).toBe(false);
  expect(state.errors).toEqual([]);
});

test("without the content grant no message text is requested", async ({ page }) => {
  const state = await transcriptRoutes(page, false);
  await page.goto(`/admin/agent-messaging?view=deliveries&conversation_id=${CONVERSATION}`);
  const log = page.getByRole("table", { name: "Deliveries" });
  await expect(log.getByRole("row").filter({ hasText: "Therese" })).toHaveCount(3);
  await expect(log).not.toContainText("Tests are green");
  await expect(page.getByText("Message text needs agent_messaging.reveal_content.")).toBeVisible();
  await page.goto("/admin/agent-messaging");
  await page.getByRole("button", { name: "Ada ↔ Therese" }).click();
  await expect(page.getByRole("dialog").getByText("Message text needs agent_messaging.reveal_content.")).toBeVisible();
  expect(state.calls.some((call) => call.includes("/messages/read"))).toBe(false);
});

test("service traffic is hidden by default and the agent search covers both sides", async ({ page }) => {
  await transcriptRoutes(page, true);
  const serverSide = { ...peer("00000000-0000-4000-8000-000000000001", "codex"), address: "agent:00000000-0000-4000-8000-000000000001", name: null, alias: null };
  const urls: string[] = [];
  await page.route("**/admin/agent-messaging/conversations*", (route) => {
    const url = new URL(route.request().url());
    urls.push(url.search);
    const conversations = [transcriptFixture(true).conversation];
    if (url.searchParams.get("include_service") === "1") conversations.push({ ...conversations[0], id: "88888888-8888-4888-8888-888888888888", address_a: serverSide });
    return route.fulfill({ json: { conversations } });
  });
  await page.goto("/admin/agent-messaging");
  await expect(page.getByRole("button", { name: "Ada ↔ Therese" })).toBeVisible();
  // Here agents write to each other; the operator's own way to one is the page of agents.
  await expect(page.getByRole("link", { name: "Write to an agent" })).toHaveCount(0);
  expect(urls.at(-1)).not.toContain("include_service");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("Messages of the server").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Server ↔ Therese" })).toBeVisible();
  await expect(page).toHaveURL(/service=1/);
  await page.getByRole("textbox", { name: "Search agents" }).fill("Alissa");
  await expect.poll(() => urls.at(-1)).toContain("participant=Alissa");
  await expect(page).toHaveURL(/participant=Alissa/);
});

test("messages of the server can be shown where nobody else has written yet", async ({ page }) => {
  await fixtures(page);
  const { conversation } = transcriptFixture(true);
  await page.route("**/admin/agent-messaging/conversations*", (route) => route.fulfill({ json: { conversations: new URL(route.request().url()).searchParams.get("include_service") === "1" ? [conversation] : [] } }));
  await page.goto("/admin/agent-messaging");
  await expect(page.getByText("No conversations", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Write to an agent" })).toHaveAttribute("href", "/admin/agents");
  await expect(page.getByRole("textbox", { name: "Search agents" })).toHaveCount(0);
  await page.getByRole("button", { name: "Show messages of the server" }).click();
  await expect(page.getByRole("button", { name: "Ada ↔ Therese" })).toBeVisible();
  // The way back is where the switch always is.
  await page.getByRole("button", { name: /^Filter/ }).click();
  await page.getByLabel("Messages of the server").click();
  await expect(page.getByText("No conversations", { exact: true })).toBeVisible();
});

test("a state that cannot be read is said once and never shown as switched off", async ({ page }) => {
  await fixtures(page);
  const down = new Set(["state", "conversations"]);
  await page.route(/\/admin\/agent-messaging\/(state|conversations)/, (route) => {
    const part = new URL(route.request().url()).pathname.split("/").at(-1)!;
    return down.has(part) ? route.fulfill({ status: 503, json: { message: "Database unavailable" } }) : route.fallback();
  });
  await page.goto("/admin/agent-messaging");
  await expect(page.getByRole("alert")).toHaveText(/^\s*Could not load conversations: Database unavailable\s*Retry\s*$/);
  await expect(page.getByText("Messaging is off")).toHaveCount(0);
  await expect(page.getByTestId("verdict")).toHaveCount(0);
  // The list is back, the state is not: only that is said.
  down.delete("conversations");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("No conversations", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Could not check messaging: Database unavailable");
  // Its options claim nothing either: neither a state nor "no messages".
  const options = page.getByRole("button", { name: "Messaging options", exact: true });
  await options.click();
  await expect(page.getByRole("switch", { name: "Enable messaging" })).toBeDisabled();
  await expect(page.getByText("No messages recorded yet.")).toHaveCount(0);
  await page.keyboard.press("Escape");
  down.clear();
  await page.getByRole("button", { name: "Retry messaging state" }).click();
  await expect(page.getByTestId("verdict")).toContainText("listening");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await options.click();
  await expect(page.getByText("No messages recorded yet.")).toBeVisible();
  await page.keyboard.press("Escape");
  // The Groups tab reads two lists: both gone is still one failure with one way back.
  let lists = false;
  await page.route(/\/admin\/agent-messaging\/(groups|subscriptions)$/, (route) => (lists ? route.fallback() : route.fulfill({ status: 503, json: { message: "Database unavailable" } })));
  await page.getByRole("navigation", { name: "Messaging sections" }).getByRole("link", { name: "Groups" }).click();
  await expect(page.getByRole("alert")).toContainText("Could not load the groups: Database unavailable");
  await expect(page.getByText("No groups yet")).toHaveCount(0);
  lists = true;
  await page.getByRole("button", { name: "Retry groups" }).click();
  await expect(page.getByRole("button", { name: "Release review", exact: true })).toBeVisible();
  await expect(page.getByText("codex-review, claude-review")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});
