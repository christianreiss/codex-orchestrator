import { expect, test } from '@playwright/test';
import { ownerStream } from './owner-stream';
import { installFixtures, fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';

// The fleet pushes `settings.changed` often. A refresh of data that is already shown must not lock
// switches or flash status text, or the page flickers with every event.
test('background refreshes never lock controls or flash status text', async ({ page }) => {
  let emit: ((d: string) => void) | undefined;
  await page.routeWebSocket('**/blink-ws', ws => { ownerStream(ws); emit = d => ws.send(d); });
  await page.route('**/admin/**', async route => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname, json = (b: unknown, s = 200) => route.fulfill({ status: s, json: b });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'o', roles: ['owner'] }, capabilities: ['admin.read','settings.read','settings.manage','security.manage_authorization','agent_messaging.read','agent_messaging.manage','agent_portal.manage','hosts.read','hosts.manage','chatty.manage'] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: 'x', dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: true, url: new URL('/blink-ws', req.url()).href.replace(/^http/, 'ws') });
    await new Promise(r => setTimeout(r, 150)); // realistic latency
    if (SECTION_FIXTURES.has(path)) return json(adminFixture(path));
    if (path === '/admin/agent-supervisor') return json({ enabled: true, effective: true, dependencies: [], states: [] });
    if (path === '/admin/agent-messaging/scopes/state') return json({ enabled: true });
    if (path === '/admin/calls') return json({ enabled: true, voice: 'ready', phones: 1 });
    if (/auto-update|reverse-dns|host-spawn|api-keys-in-chat|model-tier|subagent/.test(path)) return json({ status: 'ok', data: { enabled: true } });
    return json({});
  });
  for (const group of ['hosts', 'agents']) {
    await page.goto(`/admin/settings?group=${group}`);
    await expect(page.getByRole('switch').first()).toBeEnabled();
    // The first reading is over when the page says so, however many requests it takes.
    await expect.poll(() => page.evaluate(() => /Loading|Refreshing|Saving/.test(document.body.innerText))).toBe(false);
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const w = window as any; w.__log = []; let prev = '';
      setInterval(() => {
        const sw = [...document.querySelectorAll('[role=switch]')].filter(e => (e as HTMLButtonElement).disabled).length;
        const refreshing = /Loading|Refreshing|Saving/.test(document.body.innerText);
        const sig = `${sw}|${refreshing}`; if (sig !== prev) { w.__log.push([Math.round(performance.now()), sig]); prev = sig; }
      }, 16);
    });
    for (let i = 0; i < 3; i++) {
      emit!(JSON.stringify({ type: 'settings.changed', payload: {} }));
      await page.waitForTimeout(600);
    }
    const log = await page.evaluate(() => (window as any).__log) as Array<[number, string]>;
    // Only the initial reading may appear: no switch ever disabled, no refresh text.
    expect(log.map(([, sig]) => sig), `${group}: ${JSON.stringify(log)}`).toEqual(['0|false']);
  }
});

// One look at the index tells how the fleet is set up; a read that fails or is not for this role leaves the name alone.
test('the settings index says how each page stands and asks for nothing the role may not read', async ({ page }) => {
  let asked: string[] = [];
  let viewer = false;
  await installFixtures(page, path => {
    asked.push(path);
    const data = adminFixture(path) as Record<string, unknown>;
    if (path === '/admin/auth/status' && viewer) return { ...data, capabilities: ['admin.read'] };
    if (path === '/admin/engines/state') return { engines: (data.engines as Array<Record<string, unknown>>).map(row => ({ ...row, enabled: row.engine !== 'kimi' })) };
    if (path === '/admin/auto-update') return { enabled: true };
    if (path === '/admin/users') return { users: [1, 2, 3].map(id => ({ id, name: `Person ${id}`, username: `person${id}`, email: `person${id}@example.test`, access_level: 'viewer', active: true })) };
  });
  let failures = 0;
  await page.route('**/admin/external-clients', route => { failures += 1; return route.fulfill({ status: 503, json: { status: 'error', message: 'Read unavailable' } }); });
  await page.goto('/admin/settings');
  const row = (name: string) => page.getByRole('main').locator('[data-row]').filter({ has: page.getByRole('link', { name, exact: true }) });
  for (const [name, value] of [['Engines', '3 of 4 on'], ['Usage limits', 'Stops Codex at 95%'], ['Updates', 'Automatic'], ['People', '3 people'], ['API keys', 'None in use'], ['Connectors', 'Off'], ['Agents', 'Permissions, recovery, Chatty']]) {
    await expect(row(name)).toHaveText(new RegExp(`^\\s*${name}\\s*${value}\\s*$`));
  }
  // Asked once and once more: then the row stays as it is, without an error.
  await expect.poll(() => failures).toBe(2);
  await expect(row('External clients')).toHaveText(/^\s*External clients\s*$/);
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);

  viewer = true;
  asked = [];
  await page.reload();
  await expect(row('Engines')).toHaveText(/3 of 4 on\s*$/);
  for (const name of ['Usage limits', 'Updates', 'People', 'API keys', 'Connectors']) await expect(row(name)).toHaveText(name);
  expect(asked.filter(path => ['/admin/quota-mode', '/admin/auto-update', '/admin/users', '/admin/api/surfaces', '/admin/connectors/config'].includes(path))).toEqual([]);
});

// A linked section is scrolled to again while the page settles. A reader who already moves on wins.
for (const reads of [false, true]) test(`a linked section is ${reads ? 'left alone once the reader scrolls' : 'kept in view while the page settles'}`, async ({ page }) => {
  await installFixtures(page);
  await page.addInitScript(reads => {
    const w = window as any, original = Element.prototype.scrollIntoView;
    w.__anchored = 0;
    Element.prototype.scrollIntoView = function (options) {
      original.call(this, options);
      if (this.id !== 'codex-native-settings' || w.__anchored++ || !reads) return;
      const main = document.getElementById('main-content')!;
      main.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20_000 }));
      main.scrollTop = 0;
    };
  }, reads);
  await page.goto('/admin/engines?engine=codex');
  await expect(page.locator('#codex-native-settings')).toBeAttached();
  await page.evaluate(() => { location.hash = 'codex-native-settings'; });
  const anchored = () => page.evaluate(() => (window as any).__anchored);
  await expect.poll(anchored).toBeGreaterThanOrEqual(reads ? 1 : 3);
  if (reads) {
    await page.waitForTimeout(1000);
    expect(await anchored()).toBe(1);
  }
  const top = await page.locator('#main-content').evaluate(el => el.scrollTop);
  if (reads) expect(top).toBe(0); else expect(top).toBeGreaterThan(0);
});
