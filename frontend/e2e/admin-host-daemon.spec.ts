import { ownerStream } from "./owner-stream";
import { fixture as adminFixture, SECTION_FIXTURES } from "./admin-fixtures";
import { test, expect } from "@playwright/test";
test("the Hosts list says where agents cannot be started, says nothing where they can, and follows live", async ({
  page,
}) => {
  let emit: (s: string) => void = () => {};
  await page.routeWebSocket("**/daemon-test-ws", (ws) => { ownerStream(ws);
    emit = (s) => ws.send(s);
  });
  const stamp = () => new Date().toISOString();
  const hosts = [1, 2, 3, 4].map((id) => ({
    id,
    fqdn: `daemon-${id}.test`,
    status: "active",
    engines: "codex",
    secure: true,
    updated_at: stamp(),
    last_refresh: stamp(),
    users: [],
  }));
  const daemons = [1, 2, 3].map((id, i) => ({
    host_id: id,
    enabled: true,
    username: "root",
    health: {
      state: ["green", "yellow", "red"][i],
      reasons: i === 1 ? ["busy"] : i === 2 ? ["heartbeat_expired"] : [],
      heartbeat_at: stamp(),
      evaluated_at: stamp(),
      used_slots: i === 1 ? 8 : 0,
      max_slots: 8,
    },
    sessions: [],
  }));
  await page.route("**/admin/**", (route) => {
    const req = route.request();
    if (!req.headers().accept?.includes("application/json"))
      return route.continue();
    const path = new URL(req.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const json = (data: unknown) =>
      route.fulfill({ json: { status: "ok", data } });
    if (path === "/admin/auth/status")
      return json({
        authenticated: true,
        enforced: true,
        user: { id: 1, username: "owner", roles: ["owner"] },
        capabilities: ["admin.read", "hosts.read", "settings.read"],
      });
    if (path === "/admin/setup/status")
      return json({
        setup_complete: true,
        critical_complete: true,
        checks: [],
        next_actions: [],
        wizard: { completed_at: stamp(), dismissed_at: null },
      });
    if (path === "/admin/ws/info")
      return json({ enabled: true, url: "ws://127.0.0.1:4173/daemon-test-ws" });
    if (path === "/admin/hosts") return json({ hosts });
    if (path === "/admin/host-daemons") return json({ hosts: daemons });
    if (path === "/admin/engines/state")
      return json({
        engines: ["codex", "claude", "grok", "kimi"].map((engine) => ({
          engine,
          enabled: true,
        })),
      });
    if (path === "/admin/insecure-approvals/pending")
      return json({ requests: [] });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  await page.goto("/admin/hosts");
  await expect(page.getByText("daemon-1.test", {exact:true}).first()).toBeVisible({timeout:20_000});
  const row = (id: number) => page.getByRole("row").filter({ has: page.getByText(`daemon-${id}.test`, { exact: true }) });
  const starts = (id: number) => row(id).locator("[data-daemon-state]");
  // Ready is the normal case and takes no room; neither does a host without remote starts.
  await expect(starts(2)).toBeVisible();
  await expect(starts(1)).toHaveCount(0);
  await expect(starts(4)).toHaveCount(0);
  // Every place taken settles by itself: muted words. Only the fault keeps a tone and its glyph (C1, engine_dot).
  await expect(starts(2)).toHaveText("Remote starts busy");
  await expect(starts(2)).toHaveAttribute("data-tone", "muted");
  await expect(starts(2)).toHaveClass(/text-muted-foreground/);
  await expect(starts(2).locator("svg")).toHaveCount(0);
  await expect(starts(3)).toHaveText("Remote starts unavailable");
  await expect(starts(3)).toHaveAttribute("data-tone", "danger");
  await expect(starts(3)).toHaveClass(/text-destructive/);
  await expect(starts(3).locator('svg[data-glyph="cross"]')).toHaveCount(1);
  await expect(starts(3)).toHaveAttribute("title", "the service on the host does not answer");
  // The host's report reaches the list without a reload.
  daemons[0]!.health.state = "red";
  daemons[0]!.health.reasons = ["heartbeat_expired"];
  emit(
    JSON.stringify({
      type: "host.daemon.changed",
      payload: { host_id: 1 },
      ts: stamp(),
    }),
  );
  await expect(starts(1)).toHaveText("Remote starts unavailable");
});

test('a host with closed access says what remote starts need; opening it makes them ready and Start agent works', async ({ page }) => {
  const stamp = () => new Date().toISOString();
  const daemon = {
    host_id: 1, enabled: true, username: 'root', default_cwd: '',
    max_parallel: 8, idle_minutes: 60, question_minutes: 1440, engines: ['codex'],
    access: {allowed: false, reason: 'insecure_window_closed' as string | null, secure: false, enabled_until: null as string | null},
    health: {state: 'yellow', reasons: ['insecure_window_closed'], heartbeat_at: stamp(), evaluated_at: stamp(), used_slots: 0, max_slots: 8},
    sessions: [],
  };
  let grants = 0;
  let cwdSeen: string | null = null;
  await page.routeWebSocket('**/insecure-daemon-ws', ws => { ownerStream(ws); });
  await page.route('**/admin/**', route => {
    if (!route.request().headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(route.request().url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const json = (data: unknown) => route.fulfill({json:{status:'ok',data}});
    if(path==='/admin/auth/status') return json({authenticated:true,enforced:true,user:{id:1,username:'owner',roles:['owner']},capabilities:['admin.read','hosts.read','hosts.activate_insecure','agent_messaging.manage','agent_portal.read','settings.read']});
    if(path==='/admin/setup/status') return json({setup_complete:true,critical_complete:true,checks:[],next_actions:[],wizard:{completed_at:stamp(),dismissed_at:null}});
    if(path==='/admin/ws/info') return json({enabled:true,url:'ws://127.0.0.1:4173/insecure-daemon-ws'});
    if(path==='/admin/hosts/1/detail') return json({host:{id:1,fqdn:'insecure-daemon.test',secure:false,status:'active',engines:'codex',engines_list:['codex'],updated_at:stamp(),users:[],insecure_window_minutes:10}});
    if(path==='/admin/hosts/1/daemon') return json(daemon);
    if(path==='/admin/host-daemons') return json({hosts:[daemon]});
    if(path==='/admin/daemon-sessions') {cwdSeen=route.request().postDataJSON().cwd;return json({session_id:'temporary-home-session'});}
    if(path==='/admin/hosts/1/insecure/enable') {
      grants++; daemon.access={allowed:true,reason:null,secure:false,enabled_until:new Date(Date.now()+600_000).toISOString()};
      daemon.health={...daemon.health,state:'green',reasons:[]};return json({host:{id:1}});
    }
    if(path==='/admin/engines/state') return json({engines:['codex','claude','grok','kimi'].map(engine=>({engine,enabled:true}))});
    if(path==='/admin/insecure-approvals/pending') return json({requests:[]});
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  await page.goto('/admin/hosts/1');
  const remote = page.getByTestId('host-remote');
  const starts = remote.locator('[data-daemon-state]');
  // C-5: the host page spells the state and the places out as text, not only in a title or label.
  await expect(starts).toContainText('Remote starts need open access');
  await expect(page.getByTestId('daemon-detail')).toHaveText(', 0 of 8 running');
  await expect(starts).toHaveAttribute('data-tone', 'muted');
  const start = page.getByRole('link', {name:'Start agent',exact:true});
  await expect(start).toHaveAttribute('href', '/admin/agents?host=1');
  // The row points at Access instead of carrying a second open button.
  await expect(remote.getByRole('button',{name:/open access/i})).toHaveCount(0);
  await expect(remote.getByRole('link',{name:'Access',exact:true})).toHaveAttribute('href','#host-access');
  await page.getByRole('button',{name:'Open access',exact:true}).click();
  await page.getByRole('button',{name:'Open',exact:true}).click();
  expect(grants).toBe(1);
  // Ready is plain words without a tone.
  await expect(starts).toContainText('Remote starts ready');
  await expect(starts).toHaveAttribute('data-tone', 'plain');
  // The button opens the Start agent sheet for this host on the Agents page.
  await start.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).not.toHaveURL(/host=/);
  // The fixture daemon has no FQDN, so the preselected host shows the fallback name.
  await expect(page.getByLabel('Host',{exact:true})).toHaveText('Unknown host');
  await page.getByRole('dialog').getByRole('button',{name:/^More options/}).click();
  await expect(page.getByLabel('Working directory',{exact:true})).toHaveAttribute('placeholder','Service account home directory');
  await page.getByLabel('Title',{exact:true}).fill('Home default');
  await page.getByLabel('Instruction',{exact:true}).fill('Use the service home');
  await page.getByRole('dialog').getByRole('button',{name:'Start agent',exact:true}).click();
  await expect.poll(()=>cwdSeen).toBe('');
});
