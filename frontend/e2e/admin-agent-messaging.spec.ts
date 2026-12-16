import { chooseOption } from "./select-option";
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
  page.on("pageerror", (error) => state.errors.push(error.message));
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
async function open(page: Page) {
  await page.goto("/admin/agent-messaging?view=groups&group=release");
  await expect(page.getByRole("heading", { name: "Groups & subscriptions", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("region", { name: "Group subscribers" })).toContainText("codex-review");
}

test("groups expose opt-in audiences and individual follows on desktop and mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); const state = await fixtures(page); await open(page);
  const members = page.getByRole("region", { name: "Group subscribers" });
  await expect(members).toContainText("claude-review"); await expect(members).not.toContainText("grok-review");
  const directory = page.getByRole("region", { name: "Subscription directory", exact: true });
  await expect(directory).toContainText("grok-review follows codex-review");
  await expect(directory).toContainText("Server updates");
  await expect(page.getByRole("link", { name: "Message one agent in Agents" })).toHaveAttribute("href", "/admin/agents");
  await page.getByLabel("Find subscriptions").fill("grok"); await expect(directory).not.toContainText("claude-review");
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("agent-messaging-groups-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Security 1 subscriber", exact: false }).click();
  await expect(page).toHaveURL(/group=security/); await expect(members).toContainText("grok-review");
  await page.screenshot({ path: test.info().outputPath("agent-messaging-groups-mobile.png"), fullPage: true });
  expect(state.errors).toEqual([]);
});

test("publication retries reuse the receipt ID and expose each scoped recipient", async ({ page }) => {
  const state = await fixtures(page); state.dropPublish = 1; await open(page);
  await page.getByLabel("Message to subscribers").fill("Release ready for review");
  await page.getByRole("button", { name: "Publish to subscribers", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry publication" })).toBeVisible();
  await expect(page.getByLabel("Message to subscribers")).toHaveValue("Release ready for review");
  await page.getByRole("button", { name: "Retry publication" }).click();
  await expect(page.getByRole("status", { name: "Publication receipt" })).toContainText("2 recipients queued · Existing publication");
  expect(state.bodies[0].body.client_message_id).toBe(state.bodies[1].body.client_message_id);
  expect(state.bodies[0].body.topic).toBe("group:release");
  await page.getByText("Recipient receipts", { exact: true }).click();
  const receipt = page.getByRole("status", { name: "Publication receipt" });
  await expect(receipt).toContainText("codex-review · queued · codex-message");
  await expect(receipt).toContainText("claude-review · queued · claude-message");
  await expect(receipt).not.toContainText("grok-review");
  await expect(receipt).toContainText("skipped: engine_disabled");
  expect(state.calls.some((call) => call.includes("/reveal"))).toBe(false);
});

test("editing a failed publication creates a new ID and Server followers are explicit", async ({ page }) => {
  const state = await fixtures(page); state.dropPublish = 1; await open(page);
  await page.getByLabel("Message to subscribers").fill("First draft");
  await page.getByRole("button", { name: "Publish to subscribers", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry publication" })).toBeVisible();
  await chooseOption(page.getByLabel("Publication audience"), "Agents following Server");
  await page.getByLabel("Message to subscribers").fill("Server feed update");
  await page.getByRole("button", { name: "Publish to subscribers", exact: true }).click();
  await expect(page.getByRole("status", { name: "Publication receipt" })).toContainText("1 recipient queued");
  expect(state.bodies[1].body.client_message_id).not.toBe(state.bodies[0].body.client_message_id);
  expect(state.bodies[1].body.topic).toBe(SERVER);
});

test("delivery timing defaults to after-turn and an edited timing has a new retry identity", async ({ page }) => {
  const state = await fixtures(page); state.dropPublish = 1; await open(page);
  const timing = page.getByLabel("Delivery timing", { exact: true });
  await expect(timing).toHaveText("After the current turn");
  await page.getByLabel("Message to subscribers").fill("Important coordination update");
  await page.getByRole("button", { name: "Publish to subscribers", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry publication" })).toBeVisible();
  expect(state.bodies[0].body.delivery_timing).toBe("after_turn");
  await chooseOption(timing, "During the current turn");
  await expect(page.getByText("Surface this update at the next supported boundary", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Publish to subscribers", exact: true }).click();
  const receipt = page.getByRole("status", { name: "Publication receipt" });
  // The click returns before the request is routed; the receipt shows it was answered.
  await expect(receipt).toContainText("Requested timing: During the current turn");
  expect(state.bodies[1].body.delivery_timing).toBe("immediate");
  expect(state.bodies[1].body.client_message_id).not.toBe(state.bodies[0].body.client_message_id);
  await expect(receipt).toContainText("Queued is not yet delivered");
});

test("creating a group never enrolls agents and preserves a shareable group link", async ({ page }) => {
  const state = await fixtures(page); await open(page);
  await page.getByRole("button", { name: "New group", exact: true }).click();
  await page.getByLabel("Group slug", { exact: true }).fill("incident-review");
  await page.getByLabel("Group title", { exact: true }).fill("Incident review");
  await page.getByRole("button", { name: "Create group", exact: true }).click();
  await expect(page).toHaveURL(/group=incident-review/);
  await expect(page.getByRole("region", { name: "Group subscribers" })).toContainText("No subscribers yet");
  expect(state.bodies).toEqual([{ path: "/admin/agent-messaging/groups", body: { slug: "incident-review", title: "Incident review" } }]);
});

test("read grants gate writes while subscriptions remain visible", async ({ page }) => {
  const readState = await fixtures(page, false); await open(page);
  await expect(page.getByRole("button", { name: "New group", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Message to subscribers")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Message one agent in Agents" })).toHaveCount(0);
  expect(readState.bodies).toEqual([]);
});

test("disabled messaging retains group inspection and the unsent draft", async ({ page }) => {
  const state = await fixtures(page); state.enabled = false; await open(page);
  await page.getByLabel("Message to subscribers").fill("Keep this until messaging is enabled");
  await expect(page.getByRole("button", { name: "Publish to subscribers", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "New group", exact: true })).toBeDisabled();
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
  await open(page);
  await expect(page.getByText("Server → Codex", { exact: true })).not.toBeVisible();
  await page.locator("summary").filter({ hasText: "Traffic by engine" }).click();
  const names: Record<string, string> = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" };
  for (const engine of ["codex", "claude", "grok", "kimi"]) {
    await expect(page.getByText(`Server → ${names[engine]}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`${names[engine]} → Server`, { exact: true })).toBeVisible();
    for (const target of ["codex", "claude", "grok", "kimi"]) await expect(page.getByText(`${names[engine]} → ${names[target]}`, { exact: true })).toBeVisible();
  }
});

test("a failed audience refresh blocks publication and keeps the draft until recovery", async ({ page }) => {
  const state = await fixtures(page); await open(page);
  await page.getByLabel("Message to subscribers").fill("Retain this scoped draft");
  state.failGroups = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry groups", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish to subscribers", exact: true })).toBeDisabled();
  await expect(page.getByLabel("Message to subscribers")).toHaveValue("Retain this scoped draft");
  state.failGroups = false;
  await page.getByRole("button", { name: "Retry groups", exact: true }).click();
  await expect(page.getByRole("button", { name: "Publish to subscribers", exact: true })).toBeEnabled();
  expect(state.bodies).toEqual([]);
});

test("publication limits count UTF-8 bytes and accept the documented boundary", async ({ page }) => {
  const state = await fixtures(page); await open(page);
  await page.getByLabel("Message to subscribers").fill("💬".repeat(7681));
  await expect(page.getByText("Message exceeds the publication limit.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish to subscribers", exact: true })).toBeDisabled();
  expect(state.bodies).toEqual([]);
  await page.getByLabel("Message to subscribers").fill("💬".repeat(7680));
  await expect(page.getByRole("button", { name: "Publish to subscribers", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Publish to subscribers", exact: true }).click();
  await expect(page.getByRole("status", { name: "Publication receipt" })).toBeVisible();
  expect(Buffer.byteLength(String(state.bodies[0].body.content), "utf8")).toBe(30 * 1024);
});

test('ordinary missing transcripts require one explicit approval, while wakes and read-only users cannot approve',async({page})=>{
  const state=await fixtures(page),now=new Date().toISOString();
  const message={id:CODEX,conversation_id:CLAUDE,sequence:1,kind:'request',work_kind:'request',status:'dead',execution_version:1,task_result_status:null,last_error_code:'native_transcript_missing',content_bytes:5,attempts:1,created_at:now,sender:peer(CLAUDE,'claude'),target:peer(GROK,'grok')};
  state.messages=[{...message,needs_fresh_start:true,redrivable:true},{...message,id:GROK,kind:'schedule',work_kind:'schedule',needs_fresh_start:false,redrivable:false}];
  // The one state only an operator can release is the first thing on the page, and leads to exactly those messages.
  await page.goto('/admin/agent-messaging');
  await expect(page.getByText('1 work item waits for a fresh-start approval')).toBeVisible();
  await page.getByRole('button',{name:'Review it'}).click();
  await expect(page).toHaveURL(/view=deliveries/);
  await expect(page).toHaveURL(/needs=fresh_start/);
  await expect(page.getByRole('button',{name:'Redrive'})).toHaveCount(1);
  await expect(page.getByRole('button',{name:'Approve one fresh start'})).toHaveCount(1);
  await page.getByRole('button',{name:'Approve one fresh start'}).click();
  await page.getByLabel('Why is a fresh start authorized?').fill('Operator requests replacement for this work');
  await page.getByRole('dialog').getByRole('button',{name:'Approve fresh start',exact:true}).click();
  await expect(page.getByRole('button',{name:'Approve one fresh start'})).toHaveCount(0);
  expect(state.bodies.at(-1)?.body).toEqual({version:1,reason:'Operator requests replacement for this work'});
  await page.setViewportSize({width:390,height:844});
  const readOnly=await fixtures(page,false);readOnly.messages=[message];
  await page.goto('/admin/agent-messaging?view=deliveries');
  await expect(page.getByRole('button',{name:'Approve one fresh start'})).toHaveCount(0);
  await expect(page.getByText('Task: unknown · agent report')).toBeVisible();
});


test('work waiting for a fresh start can be discarded one by one or all at once, with a reason',async({page})=>{
  const state=await fixtures(page),now=new Date().toISOString();
  const message={conversation_id:CLAUDE,sequence:1,kind:'request',work_kind:'request',status:'dead',execution_version:1,task_result_status:null,last_error_code:'native_transcript_missing',content_bytes:5,attempts:1,created_at:now,sender:peer(CLAUDE,'claude'),target:peer(GROK,'grok'),needs_fresh_start:true,redrivable:false};
  state.messages=[{...message,id:CODEX},{...message,id:CLAUDE,execution_version:3},{...message,id:GROK}];
  await page.goto('/admin/agent-messaging');
  await expect(page.getByText('3 work items wait for a fresh-start approval. Approve a fresh start or discard them.')).toBeVisible();
  await page.getByRole('button',{name:'Review them'}).click();
  await expect(page.getByRole('button',{name:'Discard',exact:true})).toHaveCount(3);
  // One item: its own dialog, its own version.
  await page.getByRole('button',{name:'Discard',exact:true}).nth(1).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('button',{name:'Discard work',exact:true})).toBeDisabled();
  await dialog.getByLabel('Why is the work discarded?').fill('Stale task');
  await dialog.getByRole('button',{name:'Discard work',exact:true}).click();
  await expect(page.getByRole('button',{name:'Discard',exact:true})).toHaveCount(2);
  expect(state.bodies.at(-1)).toEqual({path:`/admin/agent-messaging/messages/${CLAUDE}/discard`,body:{version:3,reason:'Stale task'}});
  // The rest at once: one reason, one call each.
  await page.getByRole('button',{name:'Discard all 2'}).click();
  await dialog.getByLabel('Why is the work discarded?').fill('Cleanup');
  await dialog.getByRole('button',{name:'Discard 2',exact:true}).click();
  await expect(page.getByText('No work is waiting for a fresh-start approval')).toBeVisible();
  expect(state.bodies.slice(-2).map(b=>b.path).sort()).toEqual([`/admin/agent-messaging/messages/${CODEX}/discard`,`/admin/agent-messaging/messages/${GROK}/discard`].sort());
  // Read-only operators see no discard.
  const readOnly=await fixtures(page,false);readOnly.messages=[{...message,id:CODEX}];
  await page.goto('/admin/agent-messaging?view=deliveries&needs=fresh_start');
  await expect(page.getByText('Task: unknown · agent report')).toBeVisible();
  await expect(page.getByRole('button',{name:/^Discard/})).toHaveCount(0);
});

test("watchdog operator controls protect all four engines and show authoritative metadata", async ({page})=>{
  const state=await fixtures(page);await page.goto("/admin/agent-messaging?view=addresses");
  const panels=page.getByTestId("watchdog-panel");await expect(panels).toHaveCount(state.peers.length);
  for(let i=0;i<state.peers.length;i++){
    const panel=panels.nth(i);await panel.getByRole("button",{name:"Enable watchdog"}).click();
    await panel.getByLabel("Task key",{exact:true}).fill(`task-${i}`);
    await panel.getByLabel("Continue this authorized task").fill("Finish the current task and verify it");
    await expect(panel.getByLabel("Protection (hours)")).toHaveValue("2");
    await expect(panel.getByLabel("No progress (minutes)")).toHaveValue("10");
    await panel.getByRole("button",{name:"Enable protection"}).click();
    await expect(panel).toContainText("watching");await expect(panel).toContainText("Keep-alive: 15 seconds");
    const body=state.bodies.at(-1)!.body;expect(body.duration_seconds).toBe(7200);expect(body.progress_timeout_seconds).toBe(600);expect(body.target).toMatch(/^agent:/);
    await panel.getByRole("button",{name:"Disable watchdog"}).click();await expect(panel).toContainText("disabled");expect(state.bodies.at(-1)!.body).toEqual({version:1});
  }
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath("watchdog-admin-mobile.png"),fullPage:true});expect(state.errors).toEqual([]);
});

test("watchdog read capability exposes status without recovery controls",async({page})=>{
  const state=await fixtures(page,false);state.watchdogs.push({id:"read-only",target:`agent:${CODEX}`,status:"capacity_wait",version:1,deadline_at:new Date(Date.now()+3600000).toISOString(),last_progress_at:new Date().toISOString(),last_wake_at:null,next_wake_at:new Date(Date.now()+300000).toISOString(),recovery_count:2,last_error:"schedule_capacity"});
  await page.goto("/admin/agent-messaging?view=addresses");const panels=page.getByTestId("watchdog-panel");await expect(panels.first()).toContainText("capacity_wait");
  await expect(panels.getByRole("button",{name:/watchdog/})).toHaveCount(0);expect(state.bodies).toEqual([]);expect(state.errors).toEqual([]);
});


test("managed workflow group explains run-owned membership and hides generic publication", async ({page}) => {
  const state=await fixtures(page);Object.assign(state.groups[0],{workflow_managed:true,workflow_run_id:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",status:"closed"});await open(page);
  await expect(page.getByRole("link",{name:"Run report and membership"})).toHaveAttribute("href","/admin/workflows/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  await expect(page.getByText("Closed run group; history is retained.")).toBeVisible();await expect(page.getByRole("heading",{name:"Publish from Server",exact:true})).toHaveCount(0);await expect(page.getByText("Generic subscription changes cannot change run participation.",{exact:false})).toBeVisible();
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
  const log = page.getByRole("list", { name: "Delivery log messages" });
  await expect(log).toContainText("Tests are green, ready to merge.");
  await expect(log).toContainText("Task: succeeded · suite passed");
  await expect(log).toContainText("receiver_gone");
  await expect(log.getByRole("button", { name: "Redrive" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reveal content" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("messaging-delivery-log.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(state.calls.some((call) => call.includes("/reveal"))).toBe(false);
  expect(state.errors).toEqual([]);
});

test("without the content grant no message text is requested", async ({ page }) => {
  const state = await transcriptRoutes(page, false);
  await page.goto(`/admin/agent-messaging?view=deliveries&conversation_id=${CONVERSATION}`);
  const log = page.getByRole("list", { name: "Delivery log messages" });
  await expect(log).toContainText("Content hidden");
  await expect(log).not.toContainText("Tests are green");
  await page.goto("/admin/agent-messaging");
  await page.getByRole("button", { name: "Ada ↔ Therese" }).click();
  await expect(page.getByText("Message text is hidden")).toBeVisible();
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
  expect(urls.at(-1)).not.toContain("include_service");
  await page.getByLabel("Show service messages").click();
  await expect(page.getByRole("button", { name: "Server ↔ Therese" })).toBeVisible();
  await expect(page).toHaveURL(/service=1/);
  await page.getByLabel("Find an agent (from or to)").fill("Alissa");
  await expect.poll(() => urls.at(-1)).toContain("participant=Alissa");
  await expect(page).toHaveURL(/participant=Alissa/);
});
