import { ownerStream } from "./owner-stream";
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

async function fixture(page: Page, overrides = false, manage = true, singleEngine = false, authed = true) {
  const stamp = new Date().toISOString();
  const host = {
    presence: 'online', presence_heartbeat_at: stamp, presence_observed_at: stamp, presence_fresh_seconds: 45, last_contact_at: stamp,
    id: 1, fqdn: 'workstation.example.test', secure: true, status: 'active', authed,
    engines: singleEngine ? 'codex' : 'codex,claude,grok', engines_list: singleEngine ? ['codex'] : ['codex', 'claude', 'grok', 'kimi'],
    ip4: '192.0.2.10', ip6: '2001:db8::10', last_refresh: stamp, last_cron_check: stamp,
    updated_at: stamp, users: [], api_calls: 42, client_version: '1.2.3', claude_client_version: '2.3.4',
    grok_client_version: '1.0.50', model_override: overrides ? 'gpt-6.1-sol' : null,
    effective_auto_update_enabled: true, reverse_dns_mode: 'global',
  };
  let daemon = { host_id: 1, enabled: true, username: 'ada', default_cwd: '', max_parallel: 8, idle_minutes: 60, question_minutes: 1440,
    access: { secure: true, allowed: true }, health: { state: 'green', reasons: [], heartbeat_at: stamp, used_slots: 0, max_slots: 8 }, sessions: [] };
  const writes: { path: string; value: any }[] = [];
  const fleetRule = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
  const housekeeping: Record<string, any> = Object.fromEntries(['codex', 'claude', 'grok', 'kimi'].map(engine => [engine, { ...fleetRule, source: 'fleet', override: null, fleet: fleetRule }]));
  await page.routeWebSocket('**/host-detail-ws', ws => { ownerStream(ws); });
  await page.route('**/admin/**', route => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const json = (data: unknown) => route.fulfill({ json: { status: 'ok', data } });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: [manage ? 'owner' : 'viewer'] }, capabilities: ['admin.read', 'hosts.read', 'settings.read', ...(manage ? ['hosts.manage', 'hosts.security_transition', 'hosts.activate_insecure', 'agent_messaging.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: stamp } });
    if (path === '/admin/ws/info') return json({ enabled: true, url: 'ws://127.0.0.1:4173/host-detail-ws' });
    if (path === '/admin/hosts/1/rtk') return json({ engines: Object.fromEntries(['codex','claude','grok','kimi'].map(engine => [engine, { enabled:false, fleet:false, override:null, source:'fleet', policy_revision:null, assigned:!singleEngine || engine === 'codex', adapter_mode:'instructions', observation:null }])) });
    if (path === '/admin/hosts/1/detail') return json({ host });
    if (path === '/admin/hosts/1/session-housekeeping') return json({ policies: housekeeping, last_runs: {} });
    if (path.startsWith('/admin/hosts/1/session-housekeeping/') && req.method() === 'POST') {
      const value = req.postDataJSON(); writes.push({ path, value });
      const engine = path.split('/').pop()!;
      housekeeping[engine] = value.inherit ? { ...fleetRule, source: 'fleet', override: null, fleet: fleetRule } : { ...value, source: 'host', override: value, fleet: fleetRule };
      return json(housekeeping[engine]);
    }
    if (path === '/admin/engines/state') return json({ engines: ['codex', 'claude', 'grok', 'kimi'].map(engine => ({ engine, enabled: engine !== 'grok' })) });
    if (path === '/admin/model-defaults/grok') return json({ model: 'grok-4.7', catalog: [] });
    if (path === '/admin/hosts/1/installer') {
      writes.push({ path, value: req.postDataJSON() });
      return json({ installer: { token: 't', mode: 'both', label: 'Codex + Claude installer', url: 'https://orchestrator.example.test/install/t', command: 'curl -fsSL https://orchestrator.example.test/install/t | sh', expires_at: new Date(Date.now() + 3_600_000).toISOString() } });
    }
    if (path === '/admin/hosts/1/daemon') {
      if (req.method() !== 'GET') { const value = req.postDataJSON(); writes.push({ path, value }); daemon = { ...daemon, ...value }; }
      return json(daemon);
    }
    if (path === '/admin/hosts/1/engines' && req.method() === 'POST') { writes.push({ path, value: req.postDataJSON() }); return json({ host }); }
    if (path === '/admin/hosts/1/vip' && req.method() === 'POST') { const value = req.postDataJSON(); writes.push({ path, value }); Object.assign(host, { vip: value.vip }); return json({ host }); }
    if (path === '/admin/host-spawn/state') return json({ enabled: true, vip_required: true });
    if (path === '/admin/host-daemons') return json({ hosts: [daemon] });
    if (path === '/admin/insecure-approvals/pending') return json({ requests: [] });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return { writes, host };
}

const advanced = (page: Page) => page.getByTestId('host-advanced');
// Every setting, Advanced included, is folded under Settings; open it first when it is closed.
async function openSettings(page: Page) {
  const settings = page.getByTestId('host-settings');
  if ((await settings.getAttribute('open')) === null) await settings.locator(':scope > summary').click();
}
async function openAdvanced(page: Page) {
  await openSettings(page);
  await advanced(page).locator(':scope > summary').click();
}

for (const width of [320, 1440]) for (const managedSessions of [2, null]) {
  test(`communicator distinguishes transport leases from native sessions (${managedSessions}, ${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.route('**/admin/communicators', route => route.fulfill({ json: { status: 'ok', data: {
      enabled: true, connections: [{ host_id: 1, username: 'ada', version: '0.9.149', sessions: 9,
        ...(managedSessions === null ? {} : { transport_leases: 9, managed_sessions: managedSessions }),
        requests: 42, connected_at: new Date().toISOString(), synced_at: null }],
    } } }));
    await page.goto('/admin/hosts/1');
    await openAdvanced(page);
    const connection = page.locator('section[aria-labelledby="communicator-heading"]');
    await expect(connection).toContainText('9 transport leases');
    await expect(connection).toContainText(managedSessions === null ? 'Native sessions unavailable' : '2 observed native sessions');
    await expect(connection).not.toContainText('9 clients');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('page order: status, then what to do, settings and Advanced collapsed, Renew key and Delete last, no tabs', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await expect(page.getByRole('heading', { name: 'workstation.example.test', level: 1 })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveCount(0);
  // Command output filtering is a collapsed one-line block, not a heading, until opened.
  expect((await page.locator('main').getByRole('heading', { level: 2 }).allTextContents()).slice(0, 3)).toEqual(['Needs attention', 'Renew key', 'Delete host']);
  // A calm page is not red (C-6): the danger headings are in the text ink and Delete is an outline;
  // the solid red stays in the confirm dialog.
  for (const name of ['Renew key', 'Delete host']) await expect(page.getByRole('heading', { name, level: 2 })).not.toHaveClass(/text-destructive/);
  await expect(page.getByRole('button', { name: 'Delete host', exact: true })).not.toHaveClass(/bg-destructive/);
  await expect(page.getByRole('button', { name: 'Delete host', exact: true })).toHaveClass(/border/);
  await expect(page.getByTestId('host-settings')).not.toHaveAttribute('open', '');
  // The folded summary names the values, not the section names.
  await expect(page.getByTestId('host-settings').locator(':scope > summary')).toContainText('Codex, Claude, Grok, Kimi Code · Trusted · 192.0.2.10');
  await page.getByTestId('host-settings').locator(':scope > summary').click();
  expect((await page.locator('main').getByRole('heading', { level: 2 }).allTextContents()).slice(0, 7)).toEqual(['Needs attention', 'Engines', 'Access', 'Agent instructions', 'Secret scope', 'Renew key', 'Delete host']);
  await expect(advanced(page)).not.toHaveAttribute('open', '');
  await expect(page.getByRole('heading', { name: 'Remote sessions', exact: true })).toBeHidden();
  // Grok is switched off fleet-wide in the fixture: plain information in the Engines section, not a call to action.
  await expect(page.getByRole('list', { name: 'Engine and version details' }).getByRole('listitem').filter({ hasText: 'Grok is switched off fleet-wide' })).toBeVisible();
  await expect(page.getByText('Nothing needs attention.')).toBeVisible();
  // An empty list is plain muted text, without a success glyph (C1).
  await expect(page.getByTestId('host-attention-empty').locator('svg')).toHaveCount(0);
  // No removal rule applies to this host, so no removal line.
  await expect(page.getByTestId('host-removal')).toHaveCount(0);
});

test('Engines reads readiness from the detail answer, not a compare with the fleet latest, and never as a warning', async ({ page }) => {
  const { host } = await fixture(page);
  const ready = (cli: string) => ({ state: 'ready', reasons: [], cli_version: cli, cli_target: cli, wrapper_version: '0.9.40', wrapper_target: '0.9.40' });
  // The detail answer carries readiness like the list (N-70). Claude is pinned to 2.3.4 while the
  // fleet's latest is 2.9.9: readiness says ready, so no version line may appear for it.
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: {
    host: { ...host, claude_client_version_override: '2.3.4', claude_reasoning_effort_override: null, engine_readiness: {
      codex: { ...ready('1.2.3'), state: 'attention', reasons: ['cli_outdated'], cli_target: '1.3.0' },
      claude: ready('2.3.4'),
      grok: { ...ready('1.0.50'), state: 'attention', reasons: ['wrapper_outdated'], wrapper_target: '0.9.50' },
      kimi: { ...ready(''), state: 'inactive', reasons: ['not_assigned'] },
    } },
    overview: { versions: { client_version: '1.3.0', claude_version: '2.9.9', grok_version: '1.0.50', kimi_version: null } },
  } } }));
  await page.goto('/admin/hosts/1#settings');
  // Versions have one home, the engine's row: the installed version beside its target, or beside its pin.
  await expect(page.getByRole('switch', { name: 'Codex engine', exact: true }).locator('xpath=ancestor::div[contains(@class,"border-b")][1]')).toContainText('Version 1.2.3 · target 1.3.0');
  await expect(page.getByRole('switch', { name: 'Claude engine', exact: true }).locator('xpath=ancestor::div[contains(@class,"border-b")][1]')).toContainText('Version 2.3.4 · pinned to 2.3.4');
  const details = page.getByRole('list', { name: 'Engine and version details' });
  await expect(details).not.toContainText('Codex CLI is not at the target version');
  await expect(details).not.toContainText('Claude is on');
  await expect(details).not.toContainText('the fleet is on');
  // Version drift repairs itself: it is information, so Needs attention stays empty.
  await expect(page.getByText('Nothing needs attention.')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Needs attention on this host' })).toHaveCount(0);
});

test('a host without credentials shows plain information, and the header button produces the install command', async ({ page }) => {
  const { writes } = await fixture(page, false, true, false, false);
  await page.goto('/admin/hosts/1#settings');
  // cxx seeds credentials itself on its next run: information on each engine's own row, never a call to action.
  const row = (engine: string) => page.getByRole('switch', { name: `${engine} engine`, exact: true }).locator('xpath=ancestor::div[contains(@class,"border-b")][1]');
  await expect(row('Codex')).toContainText('No credentials yet');
  await expect(row('Claude')).toContainText('No credentials yet');
  await expect(page.getByText('No credentials received yet')).toHaveCount(0);
  await expect(page.getByText('Nothing needs attention.')).toBeVisible();
  // An installed host needs no install: the header offers a plain outline reinstall (HOSTS-21).
  await expect(page.getByRole('button', { name: 'Get install command' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reinstall…' })).not.toHaveClass(/bg-primary/);
  await page.getByRole('button', { name: 'Reinstall…' }).click();
  await expect(page.getByRole('dialog')).toContainText('Install command');
  await expect(page.getByRole('dialog')).toContainText(/install\/t/);
  expect(writes.some(w => w.path === '/admin/hosts/1/installer')).toBe(true);
});

test('a host that was never installed reads "Not installed yet", not Offline, and its next step is the install command', async ({ page }) => {
  const { host, writes } = await fixture(page, false, true, false, false);
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: {
    host: { ...host, presence: 'offline', presence_heartbeat_at: null, presence_observed_at: null, last_contact_at: null, last_refresh: null },
  } } }));
  await page.goto('/admin/hosts/1#settings');
  const pill = page.locator('main').getByText('Not installed yet', { exact: true });
  await expect(pill).toBeVisible();
  await expect(page.locator('main').getByText('Offline', { exact: true })).toHaveCount(0);
  const item = page.getByRole('list', { name: 'Needs attention on this host' }).getByRole('listitem').filter({ hasText: 'Run the install command on the machine' });
  await expect(item).toBeVisible();
  // One sentence and one button: no line restating what the button does.
  await expect(item).not.toContainText('Gets a fresh install command');
  // The pill takes the warning tone of its Needs attention verdict (contract host_state.not_installed).
  await expect(pill).toHaveAttribute('data-tone', 'warning');
  // One next step, not a second line about credentials the install will deliver.
  await expect(page.getByRole('switch', { name: 'Codex engine', exact: true }).locator('xpath=ancestor::div[contains(@class,"border-b")][1]')).not.toContainText('No credentials yet');
  // Not installed yet: Needs attention holds the one install action ("Show install command"); the
  // header does not repeat it (HOSTS-21, NAV-3, review 2 P2-2).
  await expect(page.getByRole('button', { name: 'Get install command' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reinstall…' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /install command/i })).toHaveCount(1);
  await item.getByRole('button', { name: /^Show install command/ }).click();
  await expect(page.getByRole('dialog')).toContainText('Install command');
  expect(writes.some(w => w.path === '/admin/hosts/1/installer')).toBe(true);
});

test('a host that was seen and is gone is Offline in its status, and needs no attention', async ({ page }) => {
  const { host } = await fixture(page);
  const seen = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: {
    host: { ...host, presence: 'offline', presence_heartbeat_at: null, presence_observed_at: null, last_contact_at: seen },
  } } }));
  await page.goto('/admin/hosts/1');
  await expect(page.locator('main').getByText('Offline', { exact: true })).toBeVisible();
  await expect(page.locator('main').getByText('Not installed yet')).toHaveCount(0);
  // The status pill and last contact say it; the host repairs itself when it returns.
  await expect(page.getByText('Nothing needs attention.')).toBeVisible();
  await expect(page.getByText('Offline, last contact')).toHaveCount(0);
});

test('an open temporary-access window is not a warning; it is closed from the Access section', async ({ page }) => {
  const { host } = await fixture(page);
  const until = new Date(Date.now() + 20 * 60_000).toISOString();
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, secure: false, insecure_enabled_until: until } } } }));
  await page.goto('/admin/hosts/1#settings');
  await expect(page.getByText('Nothing needs attention.')).toBeVisible();
  await expect(page.getByText('Temporary access is open until')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Close now' })).toBeVisible();
});

test('the header action and the Fix share one install-command dialog', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByRole('button', { name: 'Reinstall…' }).click();
  await expect(page.getByRole('dialog')).toContainText('Install command');
  await page.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('remote sessions draft is kept and saved from Advanced', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  await page.getByLabel('Working directory', { exact: true }).fill('/tmp/my-draft');
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0].value.default_cwd).toBe('/tmp/my-draft');
});

test('changing an engine keeps the switched-off assignment the host carries', async ({ page }) => {
  // Grok is switched off fleet-wide: no toggle, but removing Claude must not drop it.
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByTestId('host-settings').locator(':scope > summary').click();
  await expect(page.getByRole('switch', { name: 'Grok engine', exact: true })).toHaveCount(0);
  await page.getByRole('switch', { name: 'Claude engine', exact: true }).click();
  await page.getByRole('dialog', { name: 'Turn off Claude on workstation.example.test?' }).getByRole('button', { name: 'Turn off Claude', exact: true }).click();
  await expect.poll(() => writes.find(w => w.path === '/admin/hosts/1/engines')?.value).toEqual({ engines: ['codex', 'grok', 'kimi'] });
});

test('turning an engine off asks first and a cancel leaves it on; turning one on is one click', async ({ page }) => {
  // Turning an engine off ends its agent work on the host at once, not on the next run.
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1#settings');
  const claude = page.getByRole('switch', { name: 'Claude engine', exact: true });
  await claude.click();
  const dialog = page.getByRole('dialog', { name: 'Turn off Claude on workstation.example.test?' });
  await expect(dialog).toContainText('Queued messages, open conversations and conferences of Claude agents on this host end now.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(claude).toHaveAttribute('aria-checked', 'true');
  expect(writes.filter(w => w.path === '/admin/hosts/1/engines')).toEqual([]);
  await expect(page.getByText("Turning an engine on applies on the host's next run.", { exact: false })).toBeVisible();
});

test('turning VIP on names both effects and asks first; a cancel leaves it off', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const vip = page.getByRole('switch', { name: 'Priority host (VIP)', exact: true });
  await expect(page.getByText('While System Spawn is on, agents on this host may also register new hosts.', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: 'System Spawn setting', exact: true })).toHaveAttribute('href', '/admin/settings?group=hosts#host-spawn');
  await vip.click();
  const dialog = page.getByRole('dialog', { name: 'Make workstation.example.test a priority host?' });
  await expect(dialog).toContainText('agents on this host may also register new hosts');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(vip).toHaveAttribute('aria-checked', 'false');
  expect(writes.filter(w => w.path === '/admin/hosts/1/vip')).toEqual([]);
  await vip.click();
  await dialog.getByRole('button', { name: 'Make priority host', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => writes.filter(w => w.path === '/admin/hosts/1/vip').map(w => w.value)).toEqual([{ vip: true }]);
});

test('without the security-transition capability VIP cannot be turned on', async ({ page }) => {
  await fixture(page);
  await page.route('**/admin/auth/status', route => route.fulfill({ json: { status: 'ok', data: { authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['fleet_operator'] }, capabilities: ['admin.read', 'hosts.read', 'settings.read', 'hosts.manage'] } } }));
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  await expect(page.getByRole('switch', { name: 'Priority host (VIP)', exact: true })).toBeDisabled();
});

test('existing exceptions open Advanced by themselves and a manual collapse sticks', async ({ page }) => {
  await fixture(page, true, true, true);
  await page.goto('/admin/hosts/1');
  await expect(advanced(page)).toHaveAttribute('open', '');
  await openSettings(page);
  await expect(page.getByRole('region', { name: 'Codex engine overrides' })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Codex engine', exact: true })).toBeDisabled();
  // Grok is switched off fleet-wide: it is not part of the fleet, so it gets no toggle.
  await expect(page.getByRole('switch', { name: 'Grok engine', exact: true })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Claude engine', exact: true })).toBeVisible();
  await advanced(page).locator(':scope > summary').click();
  await expect(advanced(page)).not.toHaveAttribute('open', '');
  await page.reload();
  await expect(advanced(page)).toHaveAttribute('open', '');
});

test('the verdict counts the Needs attention list, and a deep link opens the collapsed settings', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1#host-agents-extra');
  const items = await page.getByRole('list', { name: 'Needs attention on this host' }).getByRole('listitem').count();
  // A calm lead is not drawn (2026-12-16).
  if (items) await expect(page.getByTestId('verdict-lead')).toHaveText(`${items} ${items === 1 ? 'thing needs' : 'things need'} attention`);
  else await expect(page.getByTestId('verdict-lead')).toHaveCount(0);
  // The link points inside Settings, so Settings opens by itself and the field is in view.
  await expect(page.getByTestId('host-settings')).toHaveAttribute('open', '');
  await expect(page.locator('#host-agents-extra')).toBeInViewport();
  // Strip: the state word, last contact, the engines' readiness glyphs and access, in one block.
  const strip = page.getByRole('definition');
  await expect(page.getByTestId('host-status').getByRole('img', { name: /^Codex:/ })).toBeVisible();
  await expect(strip.filter({ hasText: /^(Trusted|Closed until opened|Open )/ })).toHaveCount(1);
});

test('read-only operators see disabled forms', async ({ page }) => {
  await fixture(page, false, false);
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  await expect(page.getByLabel('Service account', { exact: true })).toBeDisabled();
});

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) {
  test(`host detail ${width}px ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(theme => localStorage.setItem('codex.theme', theme), theme);
    await fixture(page, true, true, width === 1024);
    await page.goto('/admin/hosts/1');
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark).*$/);
    for (const state of ['open', 'closed']) {
      const isOpen = (await advanced(page).getAttribute('open')) !== null;
      if (isOpen !== (state === 'open')) await openAdvanced(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
      await page.screenshot({ path: `test-results/host-detail-${width}-${theme}-${state}.png`, fullPage: true });
    }
  });
}

test('online evidence ages out even when cached replies repeat and admin timestamps are fresh', async ({ page }) => {
  await page.clock.install();
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await expect(page.locator('main').getByText('Online', { exact: true })).toBeVisible();
  await expect(page.locator('main').getByText(/Last contact/)).toBeVisible();
  await page.clock.fastForward(46_000);
  await expect(page.locator('main').getByText('Offline', { exact: true })).toBeVisible();
  await expect(page.locator('main').getByText('Online', { exact: true })).toHaveCount(0);
});

test('an idle connected host view makes no periodic HTTP reads for ten minutes', async ({ page }) => {
  await page.clock.install();
  const state = await fixture(page);
  Object.assign(state.host, { presence_source: 'connection' });
  const reads: string[] = [];
  page.on('request', request => {
    if (request.method() === 'GET' && request.headers().accept?.includes('application/json')) reads.push(new URL(request.url()).pathname);
  });
  await page.goto('/admin/hosts/1');
  await expect(page.getByRole('heading', { name: 'workstation.example.test', level: 1 })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Live updates connected' })).toHaveCount(1);
  // Drain the initial hello's snapshot reconciliation before measuring idle.
  for (let settle = 0; settle < 3; settle++) {
    await page.waitForLoadState("networkidle");
    await page.clock.runFor(1000);
  }
  await page.waitForLoadState("networkidle");
  const before = reads.length;
  // Advance in steps shorter than the 30 s heartbeat so each ping's pong can arrive before the next
  // check, as it would against a live server; one 600 s jump fires every heartbeat without yielding.
  for (let elapsed = 0; elapsed < 600_000; elapsed += 10_000) await page.clock.runFor(10_000);
  expect(reads.slice(before)).toEqual([]);
  await expect(page.getByRole('status').filter({ hasText: 'Live updates connected' })).toHaveCount(1);
});


test('Codex host override names the models its installed version cannot run, with their minimum', async ({ page }) => {
  const { host } = await fixture(page);
  host.client_version = '0.158.9';
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const codex = page.getByRole('region', { name: 'Codex engine overrides' });
  await expect(codex.getByText('Needs a newer Codex CLI than this host reports: GPT-6.2 Sol (0.166.0), GPT-6.1 Terra (0.159.0), GPT-6.3 Astra (0.177.1), GPT-6.2 Astra (0.166.0).')).toBeVisible();
  await codex.getByRole('button', { name: 'Edit', exact: true }).nth(1).click();
  await page.getByRole('combobox', { name: 'Model', exact: true }).click();
  await expect(page.getByRole('option', { name: 'GPT-6.1 Terra', exact: true })).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  host.client_version = '0.159.0';
  await page.reload();
  await openAdvanced(page);
  // Between two floors: Terra runs, the models with a higher minimum stay named and disabled.
  const note = codex.getByText(/^Needs a newer Codex CLI/);
  await expect(note).toContainText('GPT-6.2 Sol (0.166.0), GPT-6.3 Astra (0.177.1), GPT-6.2 Astra (0.166.0).');
  await expect(note).not.toContainText('Terra');
  await codex.getByRole('button', { name: 'Edit', exact: true }).nth(1).click();
  await page.getByRole('combobox', { name: 'Model', exact: true }).click();
  await expect(page.getByRole('option', { name: 'GPT-6.1 Terra', exact: true })).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('option', { name: 'GPT-6.3 Astra', exact: true })).toHaveAttribute('aria-disabled', 'true');
  host.client_version = '0.177.1';
  await page.reload();
  await openAdvanced(page);
  await expect(codex.getByRole('button', { name: 'Edit', exact: true }).first()).toBeVisible();
  await expect(note).toHaveCount(0);
});

test('a model list longer than a short window scrolls inside it', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1280, height: 320 });
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const claude = page.getByRole('region', { name: 'Claude engine overrides' });
  await claude.getByRole('button', { name: 'Edit', exact: true }).nth(1).click();
  await page.getByRole('combobox', { name: 'Model', exact: true }).click();
  const list = page.getByRole('listbox');
  await expect.poll(() => list.evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; })).toBe(true);
  await page.getByRole('option', { name: 'Haiku 4.5', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Model', exact: true })).toContainText('Haiku 4.5');
});

test('Claude host override names the blocked models too, and a latest-only policy drops the replaced ones', async ({ page }) => {
  const { host } = await fixture(page);
  host.claude_client_version = '2.1.290';
  await page.route('**/admin/model-defaults/claude', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { status: 'ok', data: { model: 'claude-opus-5-5', catalog: [
      { model: 'claude-fable-5-2', min_cli_version: '2.1.321' }, { model: 'claude-opus-5-5', min_cli_version: '2.1.280' }, { model: 'claude-haiku-5-5', min_cli_version: '2.1.293' },
    ] } } }) : route.fallback());
  let replacements: Record<string, string> = {};
  await page.route('**/admin/model-policy/claude', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { status: 'ok', data: { engine: 'claude', latest_only: true, latest_models: ['claude-opus-5-5', 'claude-haiku-5-5'], replacements } } }) : route.fallback());
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const claude = page.getByRole('region', { name: 'Claude engine overrides' });
  await expect(claude.getByText('Needs a newer Claude Code than this host reports: Fable 5.2 (2.1.321), Haiku 5.5 (2.1.293).')).toBeVisible();
  replacements = { 'claude-fable-5-2': 'claude-opus-5-5' };
  await page.reload();
  await openAdvanced(page);
  await expect(claude.getByText('Needs a newer Claude Code than this host reports: Haiku 5.5 (2.1.293).')).toBeVisible();
});

const asRole = (page: Page, capabilities: string[]) => page.route('**/admin/auth/status', route => route.fulfill({ json: { status: 'ok', data: { authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['fleet_operator'] }, capabilities: ['admin.read', 'hosts.read', 'settings.read', ...capabilities] } } }));

test('a role without the capability sees every host section read only, with the capability named', async ({ page }) => {
  await fixture(page);
  await asRole(page, []);
  await page.goto('/admin/hosts/1#settings');
  await expect(page.getByRole('switch', { name: 'Codex engine', exact: true })).toBeDisabled();
  await expect(page.getByRole('switch', { name: 'Claude engine', exact: true })).toBeDisabled();
  await expect(page.getByText('Read only. Changing this needs hosts.security_transition.').first()).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Trusted host', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Delete host', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: /^(Get install command|Reinstall…)$/ })).toBeDisabled();
  await page.getByTestId('host-network').locator(':scope > summary').click();
  await expect(page.getByRole('switch', { name: 'Allow IP changes', exact: true }).first()).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Release IP binding' })).toBeDisabled();
  await expect(page.getByText('Read only. Changing this needs hosts.manage.').first()).toBeVisible();
  await openAdvanced(page);
  await expect(page.getByRole('switch', { name: 'BrowserOS MCP', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Edit', exact: true }).first()).toBeDisabled();
});

test('a fleet operator can change overrides and network but not engines, trust or deletion', async ({ page }) => {
  await fixture(page);
  await asRole(page, ['hosts.manage']);
  await page.goto('/admin/hosts/1#settings');
  await expect(page.getByRole('switch', { name: 'Claude engine', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Delete host', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: /^(Get install command|Reinstall…)$/ })).toBeEnabled();
  await page.getByTestId('host-network').locator(':scope > summary').click();
  await expect(page.getByRole('switch', { name: 'Allow IP changes', exact: true })).toBeEnabled();
});

test('auto-update can be handed back to the fleet default, and the choice names what the fleet does', async ({ page }) => {
  const { host } = await fixture(page);
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, auto_update_override: false, effective_auto_update_enabled: false }, overview: { versions: {}, auto_update_enabled: true, reverse_dns_enabled: false } } } }));
  await page.route('**/admin/hosts/1/auto-update', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const group = page.getByRole('group', { name: 'Update automatically' });
  await expect(group.getByRole('button', { name: 'Never' })).toHaveAttribute('aria-pressed', 'true');
  await expect(group.getByRole('button', { name: 'Fleet default (on)' })).toHaveAttribute('aria-pressed', 'false');
  await group.getByRole('button', { name: 'Fleet default (on)' }).click();
  await expect.poll(() => posts).toEqual([{ override: null }]);
  await group.getByRole('button', { name: 'Always' }).click();
  await expect.poll(() => posts).toEqual([{ override: null }, { override: true }]);
  await page.getByTestId('host-network').locator(':scope > summary').click();
  await expect(page.getByRole('group', { name: 'Reverse DNS lookup' }).getByRole('button', { name: 'Fleet default (off)' })).toBeVisible();
});

test('the launch picker can be forced, refused or handed back to the fleet default', async ({ page }) => {
  const { host } = await fixture(page);
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, launch_picker_override: true, effective_launch_picker_enabled: true }, overview: { versions: {}, launch_picker_enabled: false } } } }));
  await page.route('**/admin/hosts/1/launch-picker', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const group = page.getByRole('group', { name: 'Choose the model before a session starts' });
  await expect(group.getByRole('button', { name: 'Always' })).toHaveAttribute('aria-pressed', 'true');
  await group.getByRole('button', { name: 'Fleet default (off)' }).click();
  await expect.poll(() => posts).toEqual([{ override: null }]);
  await group.getByRole('button', { name: 'Never' }).click();
  await expect.poll(() => posts).toEqual([{ override: null }, { override: false }]);
});

test('the exceptions count matches what is shown, a kept override of an absent engine is listed, and the credential digest is gone', async ({ page }) => {
  const { host } = await fixture(page);
  // Grok is switched off fleet-wide, so it has no panel; its override is kept and listed. The Claude effort pin has no editor.
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, grok_model_override: 'grok-4.7', claude_reasoning_effort_override: 'high', canonical_digest: 'sha256:abcdef0123456789abcdef' }, overview: { versions: { client_version: '1.3.0', claude_version: '2.9.9' } } } } }));
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/model', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1');
  await openSettings(page);
  await expect(advanced(page).locator(':scope > summary')).toContainText('Per-host exceptions (2 set)');
  await expect(advanced(page)).toHaveAttribute('open', '');
  await expect(page.getByText('sha256:abcdef01')).toHaveCount(0);
  await expect(page.getByTitle('Binary digest')).toHaveCount(0);
  // The version row shows the fleet target, never the installed version.
  const codex = page.getByRole('region', { name: 'Codex engine overrides' });
  await expect(codex).toContainText('1.3.0 · fleet target');
  await expect(codex).not.toContainText('detected');
  const kept = page.getByTestId('kept-override');
  await expect(kept).toContainText('Grok: model override kept');
  await kept.getByRole('button', { name: 'Clear' }).click();
  await expect.poll(() => posts).toEqual([{ grok_model_override: null }]);
  await page.getByRole('region', { name: 'Claude engine overrides' }).getByRole('button', { name: 'Clear override' }).click();
  await expect.poll(() => posts.at(-1)).toEqual({ claude_reasoning_effort_override: null });
});

test('the agent rules pin has no editor; a pin set earlier is listed with Clear (D-6)', async ({ page }) => {
  const { host } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  await expect(advanced(page)).toHaveAttribute('open', '');
  await expect(page.getByText('Agent rules document')).toHaveCount(0);
  await expect(page.getByTestId('kept-agents-pin')).toHaveCount(0);

  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, agents_document_id_override: 42 } } } }));
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/agents-version', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.reload();
  await openSettings(page);
  await expect(advanced(page).locator(':scope > summary')).toContainText('Per-host exceptions (1 set)');
  const pin = page.getByTestId('kept-agents-pin');
  await expect(pin).toContainText('document 42 pinned for this host');
  await expect(pin.getByRole('button')).toHaveCount(1);
  await pin.getByRole('button', { name: 'Clear' }).click();
  await expect.poll(() => posts).toEqual([{ selection: null }]);
});

test('the network section stays shut for a deliberate TLS skip, says so in its summary, and opens for an offline host', async ({ page }) => {
  const { host } = await fixture(page);
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, curl_insecure: true } } } }));
  await page.goto('/admin/hosts/1#settings');
  const network = page.getByTestId('host-network');
  await expect(network).not.toHaveAttribute('open', '');
  await expect(network.locator(':scope > summary')).toContainText('Network');
  await expect(network.locator(':scope > summary')).toContainText('TLS check skipped');
  await expect(network.locator(':scope > summary')).not.toContainText('access overrides');
  const seen = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, presence: 'offline', presence_heartbeat_at: null, presence_observed_at: null, last_contact_at: seen } } } }));
  await page.reload();
  await expect(page.getByTestId('host-network')).toHaveAttribute('open', '');
});

test('the install dialog says it replaces earlier commands and has no installer URL field', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByRole('button', { name: /^(Get install command|Reinstall…)$/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Creating it replaces any earlier install command for this host.');
  await expect(dialog.getByLabel('Installer URL')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy URL' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
});

test('the install dialog on the host page shows the same live progress as Add host (D-22)', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByRole('button', { name: 'Reinstall…' }).click();
  const dialog = page.getByRole('dialog');
  const steps = dialog.getByRole('list', { name: 'Install progress' });
  await expect(steps).toContainText('Installer fetched');
  await expect(steps).toContainText('Wrapper installed');
  await expect(steps).toContainText('First sync');
  await expect(dialog).toContainText('Run this on workstation.example.test');
  // The IP-binding block stays below the progress.
  await expect(dialog.getByRole('heading', { name: 'IP binding' })).toBeVisible();
});

test('session cleanup: a collapsed block shows the rule per engine, overrides one and resets it (D-23)', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByTestId('host-settings').locator(':scope > summary').click();
  const block = page.getByTestId('host-housekeeping');
  await expect(block).toContainText('All engines inherit the fleet default');
  await expect(block).not.toHaveAttribute('open', '');
  await block.locator(':scope > summary').click();
  const claude = block.getByTestId('housekeeping-claude');
  await expect(claude).toContainText('Fleet default');
  await expect(claude).toContainText('Keeps 30 days');
  await claude.getByRole('button', { name: 'Override Claude cleanup rule' }).click();
  await claude.getByLabel('Retention (days)').fill('14');
  await claude.getByRole('button', { name: 'Save rule' }).click();
  await expect.poll(() => writes.filter(w => w.path === '/admin/hosts/1/session-housekeeping/claude').length).toBe(1);
  expect(writes.find(w => w.path === '/admin/hosts/1/session-housekeeping/claude')!.value).toEqual({ enabled: true, retention_days: 14, max_bytes: 5 * 1024 ** 3, min_age_days: 7 });
  await expect(claude).toContainText('Host override');
  await expect(block).toContainText('Claude overrides the fleet default');
  await claude.getByRole('button', { name: 'Claude inherit fleet cleanup rule' }).click();
  await expect.poll(() => writes.filter(w => w.path === '/admin/hosts/1/session-housekeeping/claude').length).toBe(2);
  expect(writes.filter(w => w.path === '/admin/hosts/1/session-housekeeping/claude')[1]!.value).toEqual({ inherit: true });
  await expect(claude).toContainText('Fleet default');
});

test('the delete dialog names what is lost and the way back', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByRole('button', { name: 'Delete host', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('agent instructions, secret scope, overrides and remote-session settings');
  await expect(dialog).toContainText('add the host again and run the new install command');
});

test('an idle communicator reads as normal, and names the version only for an old host', async ({ page }) => {
  const { host } = await fixture(page);
  await page.route('**/admin/communicators', route => route.fulfill({ json: { status: 'ok', data: { enabled: true, connections: [] } } }));
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  const connection = page.locator('section[aria-labelledby="communicator-heading"]');
  await expect(connection).toContainText('Not connected right now. It connects while an agent session runs');
  await expect(connection).not.toContainText('Requires cxx');
  await expect(connection).not.toContainText('0.9.71');
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, wrapper_version: '0.9.50' } } } }));
  await page.reload();
  await openAdvanced(page);
  await expect(connection).toContainText('needs 0.9.71 or newer');
});

test('remote sessions point to Access instead of repeating its window and button', async ({ page }) => {
  await fixture(page);
  await page.route('**/admin/hosts/1/daemon', route => route.fulfill({ json: { status: 'ok', data: { host_id: 1, enabled: true, username: 'ada', default_cwd: '', max_parallel: 8, idle_minutes: 60, question_minutes: 1440, access: { secure: false, allowed: false }, health: { state: 'green', reasons: [], heartbeat_at: new Date().toISOString(), used_slots: 0, max_slots: 8 }, sessions: [] } } }));
  await page.goto('/admin/hosts/1');
  await openAdvanced(page);
  await expect(page.getByRole('button', { name: 'Open access for remote starts' })).toHaveCount(0);
  await expect(page.getByText('Access window closed')).toHaveCount(0);
  await expect(page.getByText('Remote starts on an untrusted host need open access')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Access', exact: true })).toHaveAttribute('href', '#host-access');
});

test('the access duration starts from the host\'s stored length, refuses 0 and shows the resulting end', async ({ page }) => {
  const { host } = await fixture(page);
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, secure: false, insecure_enabled_until: null, insecure_window_minutes: 45 } } } }));
  await page.route('**/admin/hosts/1/insecure/enable', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1#settings');
  await page.getByRole('button', { name: 'Open access', exact: true }).click();
  const number = page.getByRole('spinbutton', { name: 'Duration in minutes' });
  await expect(number).toHaveValue('45');
  await expect(page.getByTestId('window-end')).toContainText('Open until');
  await number.fill('0');
  await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeDisabled();
  await number.fill('30');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => posts).toEqual([{ duration_minutes: 30 }]);
});

test('while the fleet window is open the host page says so instead of offering a Close that must fail', async ({ page }) => {
  const { host } = await fixture(page);
  const until = new Date(Date.now() + 40 * 60_000).toISOString();
  await page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data: { host: { ...host, secure: false, insecure_enabled_until: until, insecure_window_minutes: 20 } } } }));
  await page.route('**/admin/hosts/insecure', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { status: 'ok', data: { count: 1, active: 1, hosts: [], fleet_window: { open: true, until, opened_at: new Date().toISOString() } } } }) : route.fallback());
  await page.goto('/admin/hosts/1#settings');
  await expect(page.getByTestId('fleet-window-note')).toContainText('Open for all hosts until');
  await expect(page.getByRole('button', { name: 'Close now' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Extend', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Duration in minutes' })).toHaveValue('20');
  await expect(page.getByTestId('window-end')).toContainText('Extend to');
});

test('a temporary host says when it is removed, as plain information, and Keep host keeps it (D-7)', async ({ page }) => {
  const { host } = await fixture(page);
  const at = new Date(Date.now() + 90 * 60_000).toISOString();
  Object.assign(host, { temporary: true, removal_reason: 'temporary', removal_at: at });
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/temporary', route => {
    posts.push(route.request().postDataJSON());
    Object.assign(host, { temporary: false, removal_reason: null, removal_at: null });
    return route.fulfill({ json: { status: 'ok', data: { host } } });
  });
  await page.goto('/admin/hosts/1');
  const line = page.getByTestId('host-removal');
  await expect(line).toContainText('Temporary · removed 2 hours after its last contact (on ');
  await expect(line.locator('time')).toHaveAttribute('datetime', at);
  await expect(line.locator('svg')).toHaveCount(0);
  // The removal is the consequence, not a call to action: Needs attention and the verdict stay empty.
  await expect(page.getByTestId('host-attention-empty')).toBeVisible();
  await expect(page.getByTestId('verdict-lead')).toHaveCount(0);
  await line.getByRole('button', { name: 'Keep host' }).click();
  await expect.poll(() => posts).toEqual([{ temporary: false }]);
  await expect(line).toHaveCount(0);
});

test('an offline host names its removal only in its last week; a role without hosts.manage cannot keep a host', async ({ page }) => {
  const { host } = await fixture(page, false, false);
  Object.assign(host, { presence: 'offline', removal_reason: 'inactive', removal_at: new Date(Date.now() + 10 * 86_400_000).toISOString() });
  await page.goto('/admin/hosts/1');
  await expect(page.getByTestId('host-status')).toBeVisible();
  await expect(page.getByTestId('host-removal')).toHaveCount(0);
  Object.assign(host, { removal_at: new Date(Date.now() + 3 * 86_400_000).toISOString() });
  await page.reload();
  await expect(page.getByTestId('host-removal').locator('p')).toHaveText(/^Removed automatically on .+ if it stays offline$/);
  Object.assign(host, { temporary: true, removal_reason: 'temporary', removal_at: new Date(Date.now() + 60 * 60_000).toISOString() });
  await page.reload();
  const keep = page.getByTestId('host-removal').getByRole('button', { name: 'Keep host' });
  await expect(keep).toBeDisabled();
  await expect(keep).toHaveAttribute('title', 'Read only. Changing this needs hosts.manage.');
});
