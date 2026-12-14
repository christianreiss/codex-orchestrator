import { ownerStream } from "./owner-stream";
import { fixture as adminFixture, SECTION_FIXTURES } from "./admin-fixtures";
import { test, expect } from "@playwright/test";
test("daemon indicators are separate, enabled-only, and update live", async ({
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
  await expect(
    page.locator('[data-daemon-state="green"]:visible').first(),
  ).toBeVisible();
  await expect(
    page.locator('[data-daemon-state="yellow"]').first(),
  ).toHaveAttribute("aria-label", /8\/8 slots/);
  await expect(
    page.locator('[data-daemon-state="red"]').first(),
  ).toHaveAttribute("aria-label", /unreachable/);
  // C1 and engine_dot: Ready is plain words, all slots in use is muted, only the fault keeps a tone and its glyph.
  await expect(page.locator('[data-daemon-state="green"]:visible').first()).toHaveAttribute("data-tone", "plain");
  await expect(page.locator('[data-daemon-state="green"]:visible').first().locator(".rounded-full, svg")).toHaveCount(0);
  await expect(page.locator('[data-daemon-state="yellow"]:visible').first()).toHaveAttribute("data-tone", "muted");
  await expect(page.locator('[data-daemon-state="yellow"]:visible').first()).toContainText("Daemon · Busy");
  await expect(page.locator('[data-daemon-state="red"]:visible').first()).toHaveAttribute("data-tone", "danger");
  await expect(page.locator('[data-daemon-state="red"]:visible').first().locator('svg[data-glyph="cross"]')).toHaveCount(1);
  // C-5: in the Engines cell the daemon is not a third engine: a line of its own (a direct child of
  // the cell, below the engine names) in the muted ink; only the fault keeps its danger tone.
  const ready = page.locator('[data-daemon-state="green"]:visible').first();
  await expect(ready).toHaveClass(/text-muted-foreground/);
  expect(await ready.evaluate((element) => element.parentElement?.tagName)).toBe("TD");
  await expect(page.locator('[data-daemon-state="red"]:visible').first()).toHaveClass(/text-destructive/);
  const row = page
    .getByRole("row")
    .filter({ has: page.getByText("daemon-4.test", { exact: true }) });
  await expect(row.locator("[data-daemon-state]")).toHaveCount(0);
  daemons[0]!.health.state = "red";
  daemons[0]!.health.reasons = ["heartbeat_expired"];
  emit(
    JSON.stringify({
      type: "host.daemon.changed",
      payload: { host_id: 1 },
      ts: stamp(),
    }),
  );
  await expect(page.locator('[data-daemon-state="green"]')).toHaveCount(0);
});

test('closed-window daemon remains online and can be opened from host details', async ({ page }) => {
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
  await page.goto('/admin/hosts/1#settings');
  await page.getByTestId('host-advanced').locator(':scope > summary').click();
  await expect(page.getByText('Daemon · Online · access blocked')).toBeVisible();
  // C-5: the host page spells the detail out as text, not only in a title or label.
  await expect(page.getByTestId('daemon-detail')).toBeVisible();
  await expect(page.getByTestId('daemon-detail')).toContainText('0 of 8 slots in use · Access closed · last contact');
  await expect(page.getByRole('link', {name:'Start agent on this host'})).toHaveAttribute('href', '/admin/agents?host=1');
  // The remote-sessions panel points at Access instead of carrying a second open button.
  await expect(page.getByRole('button',{name:'Open access for remote starts'})).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Access',exact:true})).toHaveAttribute('href','#host-access');
  await page.getByRole('button',{name:'Open access',exact:true}).click();
  await page.getByRole('button',{name:'Open',exact:true}).click();
  expect(grants).toBe(1);
  await expect(page.getByText('Daemon · Ready')).toBeVisible();
  // D-R1: Ready on the host page is plain text in the text ink.
  await expect(page.locator('[data-variant="detail"] p').first()).toHaveClass(/text-foreground/);
  // The link opens the Start agent sheet for this host on the Agents page.
  await page.getByRole('link', {name:'Start agent on this host'}).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).not.toHaveURL(/host=/);
  // The fixture daemon has no FQDN, so the preselected host shows the fallback name.
  await expect(page.getByLabel('Host',{exact:true})).toHaveText('Unknown host');
  await page.locator('summary').filter({hasText: /^Working directory$/}).click();
  await expect(page.getByLabel('Working directory',{exact:true})).toHaveAttribute('placeholder','Service account home directory');
  await page.getByLabel('Title',{exact:true}).fill('Home default');
  await page.getByLabel('Instruction',{exact:true}).fill('Use the service home');
  await page.getByRole('dialog').getByRole('button',{name:'Start agent',exact:true}).click();
  await expect.poll(()=>cwdSeen).toBe('');
});
