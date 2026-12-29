import { installOwnerUpdates, ownerStream } from "./owner-stream";
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';
import { withServerFields } from './agent-server-fields';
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

/** The fold with the rarely used groups. */
const rare = (page: Page) => page.getByRole('button', { name: /^Network, updates and limits/ });
/** A settings row by its test id, and the button (its name) that opens its editor. */
const row = (page: Page, id: string) => page.getByTestId(id);
const openRow = (page: Page, id: string) => row(page, id).getByRole('button', { expanded: false }).first().click();
/** Rare actions live in the header's menu. */
async function menu(page: Page, item: string | RegExp) {
  await page.getByRole('button', { name: 'More host actions' }).click();
  return page.getByRole('menuitem', { name: item });
}
const choose = async (page: Page, select: string, option: string) => {
  await page.getByRole('combobox', { name: select, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
};
const detail = (page: Page, data: unknown) => page.route('**/admin/hosts/1/detail', route => route.fulfill({ json: { status: 'ok', data } }));

for (const width of [320, 1440]) for (const managedSessions of [2, null]) {
  test(`the connection distinguishes transport leases from native sessions (${managedSessions}, ${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.route('**/admin/communicators', route => route.fulfill({ json: { status: 'ok', data: {
      enabled: true, connections: [{ host_id: 1, username: 'ada', version: '0.9.149', sessions: 9,
        ...(managedSessions === null ? {} : { transport_leases: 9, managed_sessions: managedSessions }),
        requests: 42, connected_at: new Date().toISOString(), synced_at: null }],
    } } }));
    await page.goto('/admin/hosts/1#host-connection');
    const connection = row(page, 'host-connection');
    await expect(connection).toContainText('9 transport leases');
    await expect(connection).toContainText(managedSessions === null ? 'Native sessions unavailable' : '2 native sessions');
    await expect(connection).not.toContainText('9 clients');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('the page reads: how the host is, its engines, access, how agents work, and the rare rest folded', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await expect(page.getByRole('heading', { name: 'workstation.example.test', level: 1 })).toBeVisible();
  await expect(page.getByTestId('host-state')).toHaveText('Online');
  await expect(page.getByTestId('host-access-state')).toHaveText('Trusted');
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(row(page, 'host-engine-codex')).toBeVisible();
  await expect.poll(async () => page.locator('main').getByRole('heading', { level: 2 }).allTextContents()).toEqual(['Engines', 'Access', 'How agents work here']);
  // The rest is one line until somebody wants it, and no editor is open on arrival.
  await expect(rare(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('main form')).toHaveCount(0);
  // Grok is switched off fleet-wide in the fixture: plain information below the engines, not a call to action.
  await expect(page.getByRole('list', { name: 'Engine and version details' }).getByRole('listitem').filter({ hasText: 'Grok is off, so this host' })).toBeVisible();
  await expect(page.getByTestId('host-needs-you')).toHaveCount(0);
  // No removal rule applies to this host, so no removal line.
  await expect(page.getByTestId('host-removal')).toHaveCount(0);
  // A calm page is not red: deleting is the last item of the menu, behind a question.
  await expect(page.getByRole('button', { name: 'Delete host', exact: true })).toHaveCount(0);
  await menu(page, 'Copy name');
  await expect(page.getByRole('menuitem')).toHaveText([/Copy name/, /Reinstall…/, /Renew key…/, /Delete host…/]);
});

test('an engine row reads readiness from the detail answer, not a compare with the fleet latest, and never as a warning', async ({ page }) => {
  const { host } = await fixture(page);
  const ready = (cli: string) => ({ state: 'ready', reasons: [], cli_version: cli, cli_target: cli, wrapper_version: '0.9.40', wrapper_target: '0.9.40' });
  // The detail answer carries readiness like the list (N-70). Claude is pinned to 2.3.4 while the
  // fleet's latest is 2.9.9: readiness says ready, so no version line may appear for it.
  await detail(page, {
    host: { ...host, claude_client_version_override: '2.3.4', claude_reasoning_effort_override: null, engine_readiness: {
      codex: { ...ready('1.2.3'), state: 'attention', reasons: ['cli_outdated'], cli_target: '1.3.0' },
      claude: ready('2.3.4'),
      grok: { ...ready('1.0.50'), state: 'attention', reasons: ['wrapper_outdated'], wrapper_target: '0.9.50' },
      kimi: { ...ready(''), state: 'inactive', reasons: ['not_assigned'] },
    } },
    overview: { versions: { client_version: '1.3.0', claude_version: '2.9.9', grok_version: '1.0.50', kimi_version: null } },
  });
  await page.goto('/admin/hosts/1');
  // Versions have one home, the engine's row: the installed version beside its target, or its pin.
  await expect(row(page, 'host-engine-codex')).toContainText('Version 1.2.3 · target 1.3.0');
  await expect(row(page, 'host-engine-claude')).toContainText('Version 2.3.4 · pinned');
  const details = page.getByRole('list', { name: 'Engine and version details' });
  await expect(details).not.toContainText('Codex CLI is not at the target version');
  await expect(details).not.toContainText('Claude is on');
  await expect(details).not.toContainText('the fleet is on');
  // Version drift repairs itself: it is information, so nothing asks for the operator.
  await expect(page.getByTestId('host-needs-you')).toHaveCount(0);
});

test('a host without credentials shows plain information, and Reinstall produces the install command', async ({ page }) => {
  const { writes } = await fixture(page, false, true, false, false);
  await page.goto('/admin/hosts/1');
  // cxx seeds credentials itself on its next run: information on each engine's own row, never a call to action.
  await expect(row(page, 'host-engine-codex')).toContainText('No credentials yet');
  await expect(row(page, 'host-engine-claude')).toContainText('No credentials yet');
  await expect(page.getByTestId('host-needs-you')).toHaveCount(0);
  await (await menu(page, 'Reinstall…')).click();
  await expect(page.getByRole('dialog')).toContainText('Install command');
  await expect(page.getByRole('dialog')).toContainText(/install\/t/);
  expect(writes.some(w => w.path === '/admin/hosts/1/installer')).toBe(true);
});

test('a host that was never installed reads "Not installed yet", not Offline, and its next step is the install command', async ({ page }) => {
  const { host, writes } = await fixture(page, false, true, false, false);
  await detail(page, { host: { ...host, presence: 'offline', presence_heartbeat_at: null, presence_observed_at: null, last_contact_at: null, last_refresh: null } });
  await page.goto('/admin/hosts/1');
  await expect(page.getByTestId('host-state')).toHaveText('Not installed yet');
  await expect(page.locator('main').getByText('Offline', { exact: true })).toHaveCount(0);
  const next = page.getByTestId('host-needs-you');
  await expect(next).toContainText('Run the install command on the machine');
  // One sentence and one button: no line restating what the button does.
  await expect(next).not.toContainText('Gets a fresh install command');
  // One next step, not a second line about credentials the install will deliver.
  await expect(row(page, 'host-engine-codex')).not.toContainText('No credentials yet');
  // The notice holds the one install action; the menu does not repeat it (HOSTS-21, NAV-3).
  await expect(page.getByRole('button', { name: /install command/i })).toHaveCount(1);
  await expect(await menu(page, 'Reinstall…')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await next.getByRole('button', { name: 'Show install command' }).click();
  await expect(page.getByRole('dialog')).toContainText('Install command');
  expect(writes.some(w => w.path === '/admin/hosts/1/installer')).toBe(true);
});

test('a rescue host shows the identity for its media, never a host key, and leads to Renew key', async ({ page }) => {
  const { host } = await fixture(page);
  await detail(page, { host: { ...host, fqdn: 'rescue-owl', secure: false, rescue_media: true } });
  const posts: string[] = [];
  await page.route('**/admin/hosts/1/rescue-identity', route => {
    posts.push(route.request().method());
    if (posts.length === 1) return route.fulfill({ status: 409, json: { status: 'error', code: 'host_api_key_unavailable', message: 'Host API key is not recoverable' } });
    return route.fulfill({ json: { status: 'ok', data: { host: 'rescue-owl', base_url: 'https://fleet.example.test', token: 'rescue1.1.fixture' } } });
  });
  await page.goto('/admin/hosts/1');
  await (await menu(page, 'Media identity…')).click();
  const dialog = page.getByRole('dialog', { name: 'Media identity' });
  await expect(dialog).toContainText('Could not get the media identity: Host API key is not recoverable');
  await dialog.getByRole('button', { name: 'Retry the media identity' }).click();
  expect(JSON.parse(await dialog.locator('pre').innerText())).toEqual({ host: 'rescue-owl', base_url: 'https://fleet.example.test', token: 'rescue1.1.fixture' });
  expect(posts).toEqual(['POST', 'POST']);
  expect((await new AxeBuilder({ page }).include('[role=dialog]').analyze()).violations).toEqual([]);
  await dialog.getByRole('button', { name: 'Renew key…' }).click();
  await expect(page.getByRole('dialog', { name: 'Renew the key of this host?' })).toBeVisible();
  await expect(page.getByText('rescue1.1.fixture')).toHaveCount(0);
});

test('only a rescue host offers a media identity, and only to somebody who may renew keys', async ({ page }) => {
  const { host } = await fixture(page, false, false);
  await page.goto('/admin/hosts/1');
  await expect(await menu(page, 'Media identity…')).toHaveCount(0);
  await detail(page, { host: { ...host, fqdn: 'rescue-owl', secure: false, rescue_media: true } });
  await page.reload();
  await expect(await menu(page, 'Media identity…')).toBeDisabled();
});

test('a host that was seen and is gone is Offline in its status, and needs no attention', async ({ page }) => {
  const { host } = await fixture(page);
  await detail(page, { host: { ...host, presence: 'offline', presence_heartbeat_at: null, presence_observed_at: null, last_contact_at: new Date(Date.now() - 3 * 3_600_000).toISOString() } });
  await page.goto('/admin/hosts/1');
  await expect(page.getByTestId('host-state')).toHaveText('Offline');
  await expect(page.locator('main')).toContainText('last contact 3 hours ago');
  // The host repairs itself when it returns.
  await expect(page.getByTestId('host-needs-you')).toHaveCount(0);
});

test('a failed refresh keeps the loaded host and what is being typed on its page', async ({ page }) => {
  await fixture(page);
  const emit = await installOwnerUpdates(page);
  let failing = false;
  await page.route('**/admin/hosts/1/detail', route => failing ? route.fulfill({ status: 503, json: { status: 'error', message: 'The server is restarting' } }) : route.fallback());
  await page.goto('/admin/hosts/1#host-remote');
  const directory = page.getByLabel('Working directory', { exact: true });
  await directory.fill('/tmp/my-draft');
  failing = true;
  await emit('host.updated', { id: 1 });
  const note = page.getByRole('status').filter({ hasText: 'Could not refresh this host: The server is restarting. Showing the last successful load.' });
  await expect(note).toBeVisible({ timeout: 10_000 });
  await expect(directory).toHaveValue('/tmp/my-draft');
  failing = false;
  await note.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(note).toHaveCount(0);
  await expect(directory).toHaveValue('/tmp/my-draft');
});

test('an open temporary-access window is not a warning; it is closed from its row in Access', async ({ page }) => {
  const { host } = await fixture(page);
  await detail(page, { host: { ...host, secure: false, insecure_enabled_until: new Date(Date.now() + 20 * 60_000).toISOString() } });
  await page.goto('/admin/hosts/1');
  await expect(page.getByTestId('host-access-state')).toContainText('Open access until');
  await expect(page.getByTestId('host-needs-you')).toHaveCount(0);
  await expect(row(page, 'host-access-window').getByRole('button', { name: 'Close now' })).toBeVisible();
});

test('the remote-start draft survives closing its row and is saved', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  const remote = row(page, 'host-remote');
  await expect(remote).toContainText('On, as ada');
  await openRow(page, 'host-remote');
  await page.getByLabel('Working directory', { exact: true }).fill('/tmp/my-draft');
  await remote.getByRole('button', { name: 'Remote starts', exact: true }).click();
  await expect(remote).toContainText('Unsaved changes');
  await remote.getByRole('button', { name: 'Remote starts', exact: true }).click();
  await expect(page.getByLabel('Working directory', { exact: true })).toHaveValue('/tmp/my-draft');
  await remote.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0].value.default_cwd).toBe('/tmp/my-draft');
});

test('changing an engine keeps the switched-off assignment the host carries', async ({ page }) => {
  // Grok is switched off fleet-wide: no row, but removing Claude must not drop it.
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await page.getByRole('switch', { name: 'Claude engine', exact: true }).click();
  await expect(page.getByRole('switch', { name: 'Grok engine', exact: true })).toHaveCount(0);
  await page.getByRole('dialog', { name: 'Turn off Claude on workstation.example.test?' }).getByRole('button', { name: 'Turn off Claude', exact: true }).click();
  await expect.poll(() => writes.find(w => w.path === '/admin/hosts/1/engines')?.value).toEqual({ engines: ['codex', 'grok', 'kimi'] });
});

test('turning an engine off asks first and a cancel leaves it on', async ({ page }) => {
  // Turning an engine off ends its agent work on the host at once, not on the next run.
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1');
  const claude = page.getByRole('switch', { name: 'Claude engine', exact: true });
  await claude.click();
  const dialog = page.getByRole('dialog', { name: 'Turn off Claude on workstation.example.test?' });
  await expect(dialog).toContainText('Queued messages, open conversations and conferences of Claude agents on this host end now');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(claude).toHaveAttribute('aria-checked', 'true');
  expect(writes.filter(w => w.path === '/admin/hosts/1/engines')).toEqual([]);
});

test('the last engine of a host cannot be turned off, and an engine the host lacks is one click away', async ({ page }) => {
  const { writes } = await fixture(page, false, true, true);
  await page.goto('/admin/hosts/1');
  await expect(page.getByRole('switch', { name: 'Codex engine', exact: true })).toBeDisabled();
  await page.getByRole('switch', { name: 'Claude engine', exact: true }).click();
  await expect.poll(() => writes.find(w => w.path === '/admin/hosts/1/engines')?.value).toEqual({ engines: ['codex', 'claude'] });
});

test('turning VIP on names both effects and asks first; a cancel leaves it off', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1#host-upkeep');
  const vip = page.getByRole('switch', { name: 'VIP host', exact: true });
  await expect(page.getByText('Its agents may also set up new hosts.', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Fleet setting', exact: true })).toHaveAttribute('href', '/admin/settings?group=hosts#host-spawn');
  await vip.click();
  const dialog = page.getByRole('dialog', { name: 'Make workstation.example.test a VIP host?' });
  await expect(dialog).toContainText('Its agents may also set up new hosts');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(vip).toHaveAttribute('aria-checked', 'false');
  expect(writes.filter(w => w.path === '/admin/hosts/1/vip')).toEqual([]);
  await vip.click();
  await dialog.getByRole('button', { name: 'Make VIP host', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => writes.filter(w => w.path === '/admin/hosts/1/vip').map(w => w.value)).toEqual([{ vip: true }]);
});

test('without the security-transition capability VIP cannot be turned on', async ({ page }) => {
  await fixture(page);
  await asRole(page, ['hosts.manage']);
  await page.goto('/admin/hosts/1#host-upkeep');
  await expect(page.getByRole('switch', { name: 'VIP host', exact: true })).toBeDisabled();
});

test('what a host does differently is said on its engine row, and a link into a row opens it', async ({ page }) => {
  await fixture(page, true);
  await page.goto('/admin/hosts/1#engine-codex');
  const codex = row(page, 'host-engine-codex');
  await expect(codex).toContainText('Only here: GPT-6.1 Sol');
  await expect(row(page, 'host-engine-claude')).not.toContainText('Only here');
  // The link opened this row and nothing else.
  await expect(codex.getByRole('combobox', { name: 'Model', exact: true })).toContainText('GPT-6.1 Sol');
  await expect(page.locator('main form')).toHaveCount(1);
  await page.goto('/admin/hosts/1#host-housekeeping');
  // This one lies in the fold, so the fold opens too.
  await expect(rare(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, 'housekeeping-codex')).toBeInViewport();
});

test('read-only operators see the values and disabled forms', async ({ page }) => {
  await fixture(page, false, false);
  await page.goto('/admin/hosts/1#host-remote');
  await expect(page.getByLabel('Service account', { exact: true })).toBeDisabled();
});

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) {
  test(`host detail ${width}px ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(theme => localStorage.setItem('codex.theme', theme), theme);
    await fixture(page, true, true, width === 1024);
    await page.goto('/admin/hosts/1');
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark).*$/);
    for (const state of ['closed', 'open']) {
      if (state === 'open') {
        await rare(page).click();
        for (const id of ['host-engine-codex', 'host-remote', 'host-connection', 'host-housekeeping']) await openRow(page, id);
      } else await expect(row(page, 'host-remote')).toContainText('On, as ada');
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
  await expect(page.getByTestId('host-state')).toHaveText('Online');
  await expect(page.locator('main').getByText(/last contact/)).toBeVisible();
  await page.clock.fastForward(46_000);
  await expect(page.getByTestId('host-state')).toHaveText('Offline');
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

test('the model list names the version a model needs that this host cannot run yet', async ({ page }) => {
  const { host } = await fixture(page);
  host.client_version = '0.158.9';
  await page.goto('/admin/hosts/1#engine-codex');
  const model = row(page, 'host-engine-codex').getByRole('combobox', { name: 'Model', exact: true });
  const option = (name: string | RegExp) => page.getByRole('option', { name });
  // As long as one is out of reach, the field says how the host gets there.
  await expect(model).toHaveAccessibleDescription('For more models run cdx update on the host.');
  await model.click();
  for (const [name, needs] of [['GPT-6.2 Sol', '0.166.0'], ['GPT-6.1 Terra', '0.159.0'], ['GPT-6.3 Astra', '0.177.1'], ['GPT-6.2 Astra', '0.166.0']]) {
    await expect(option(`${name}, needs ${needs}`)).toHaveAttribute('aria-disabled', 'true');
  }
  // Between two floors: Terra runs, the models with a higher minimum stay named and disabled.
  host.client_version = '0.159.0';
  await page.reload();
  await model.click();
  await expect(option(/^GPT-6\.1 Terra$/)).not.toHaveAttribute('aria-disabled', 'true');
  await expect(option('GPT-6.3 Astra, needs 0.177.1')).toHaveAttribute('aria-disabled', 'true');
  host.client_version = '0.177.1';
  await page.reload();
  await model.click();
  await expect(option(/^GPT-6\.3 Astra$/)).toBeVisible();
  await expect(option(/, needs /)).toHaveCount(0);
  await expect(row(page, 'host-engine-codex')).not.toContainText('For more models');
});

test('a model list longer than a short window scrolls inside it', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1280, height: 320 });
  await page.goto('/admin/hosts/1#engine-claude');
  const model = row(page, 'host-engine-claude').getByRole('combobox', { name: 'Model', exact: true });
  await model.click();
  const list = page.getByRole('listbox');
  await expect.poll(() => list.evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; })).toBe(true);
  await page.getByRole('option', { name: 'Haiku 4.5', exact: true }).click();
  await expect(model).toContainText('Haiku 4.5');
});

test('Claude names the blocked models too, and a latest-only policy drops the replaced ones', async ({ page }) => {
  const { host } = await fixture(page);
  host.claude_client_version = '2.1.290';
  await page.route('**/admin/model-defaults/claude', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { status: 'ok', data: { model: 'claude-opus-5-5', catalog: [
      { model: 'claude-fable-5-2', min_cli_version: '2.1.321' }, { model: 'claude-opus-5-5', min_cli_version: '2.1.280' }, { model: 'claude-haiku-5-5', min_cli_version: '2.1.293' },
    ] } } }) : route.fallback());
  let replacements: Record<string, string> = {};
  await page.route('**/admin/model-policy/claude', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { status: 'ok', data: { engine: 'claude', latest_only: true, latest_models: ['claude-opus-5-5', 'claude-haiku-5-5'], replacements } } }) : route.fallback());
  await page.goto('/admin/hosts/1#engine-claude');
  const model = row(page, 'host-engine-claude').getByRole('combobox', { name: 'Model', exact: true });
  await model.click();
  await expect(page.getByRole('option', { name: 'Haiku 5.5, needs 2.1.293' })).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('option', { name: 'Fable 5.2, needs 2.1.321' })).toHaveAttribute('aria-disabled', 'true');
  replacements = { 'claude-fable-5-2': 'claude-opus-5-5' };
  await page.reload();
  await model.click();
  await expect(page.getByRole('option', { name: 'Haiku 5.5, needs 2.1.293' })).toBeVisible();
  await expect(page.getByRole('option', { name: /^Fable 5\.2/ })).toHaveCount(0);
});

test('a refused model after a stored version leaves the row usable: Save sends the model alone', async ({ page }) => {
  const { host } = await fixture(page);
  const sent: string[] = [];
  let refuse = true;
  const ok = { json: { status: 'ok', data: {} } };
  await page.route('**/admin/hosts/1/claude-version', route => {
    sent.push('version');
    Object.assign(host, { claude_client_version_override: route.request().postDataJSON().selection });
    return route.fulfill(ok);
  });
  await page.route('**/admin/hosts/1/model', route => {
    sent.push('model');
    if (refuse) return route.fulfill({ status: 422, json: { status: 'error', message: 'Haiku 4.5 needs a newer Claude Code' } });
    Object.assign(host, route.request().postDataJSON());
    return route.fulfill(ok);
  });
  await page.goto('/admin/hosts/1#engine-claude');
  const claude = row(page, 'host-engine-claude');
  await claude.getByLabel('Version', { exact: true }).fill('2.1.300');
  await claude.getByRole('combobox', { name: 'Model', exact: true }).click();
  await page.getByRole('option', { name: 'Haiku 4.5', exact: true }).click();
  const save = claude.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(claude.getByRole('alert')).toContainText('Haiku 4.5 needs a newer Claude Code');
  // The stored version has come back with the host, and the row does not take it for somebody else's change.
  await expect(claude).toContainText('pinned');
  await expect(claude).not.toContainText('Saved values changed elsewhere');
  refuse = false;
  await save.click();
  await expect(claude).toContainText('Only here: Haiku 4.5');
  expect(sent).toEqual(['version', 'model', 'model']);
});

const asRole = (page: Page, capabilities: string[]) => page.route('**/admin/auth/status', route => route.fulfill({ json: { status: 'ok', data: { authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['fleet_operator'] }, capabilities: ['admin.read', 'hosts.read', 'settings.read', ...capabilities] } } }));

test('a role without the capability sees every group read only, with the capability named', async ({ page }) => {
  await fixture(page);
  await asRole(page, []);
  await page.goto('/admin/hosts/1#host-network');
  await expect(page.getByRole('switch', { name: 'Codex engine', exact: true })).toBeDisabled();
  await expect(page.getByRole('switch', { name: 'Claude engine', exact: true })).toBeDisabled();
  await expect(page.locator('#host-access')).toContainText('Read only. Changes need hosts.security_transition.');
  await expect(page.getByRole('switch', { name: 'Trusted host', exact: true })).toBeDisabled();
  await expect(page.locator('#host-network')).toContainText('Read only. Changes need hosts.manage.');
  await expect(page.getByRole('switch', { name: 'Allow IP changes', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Release IP binding' })).toBeDisabled();
  await expect(page.locator('#host-agents')).toContainText('Read only. Changes need hosts.manage.');
  await expect(page.getByRole('switch', { name: 'Browser', exact: true })).toBeDisabled();
  await openRow(page, 'host-engine-codex');
  await expect(row(page, 'host-engine-codex').getByRole('combobox', { name: 'Model', exact: true })).toBeDisabled();
  for (const [name, needs] of [['Reinstall…', 'hosts.manage'], ['Renew key…', 'hosts.security_transition'], ['Delete host…', 'hosts.security_transition']]) {
    const item = await menu(page, name);
    await expect(item).toHaveAttribute('aria-disabled', 'true');
    await expect(item).toHaveAttribute('title', `Read only. Changing this needs ${needs}.`);
    await page.keyboard.press('Escape');
  }
});

test('a fleet operator can change models and network but not engines, trust or deletion', async ({ page }) => {
  await fixture(page);
  await asRole(page, ['hosts.manage']);
  await page.goto('/admin/hosts/1#host-network');
  await expect(page.getByRole('switch', { name: 'Claude engine', exact: true })).toBeDisabled();
  await expect(page.getByRole('switch', { name: 'Allow IP changes', exact: true })).toBeEnabled();
  await expect(await menu(page, 'Delete host…')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('menuitem', { name: 'Reinstall…' })).not.toHaveAttribute('aria-disabled', 'true');
});

test('auto-update can be handed back to the fleet default, and the choice names what the fleet does', async ({ page }) => {
  const { host } = await fixture(page);
  const posts: unknown[] = [];
  const answer: Record<string, unknown> = { ...host, auto_update_override: false, effective_auto_update_enabled: false };
  await detail(page, { host: answer, overview: { versions: {}, auto_update_enabled: true, reverse_dns_enabled: false } });
  await page.route('**/admin/hosts/1/auto-update', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1');
  // The fold says what is not as usual, so nobody has to open it to find out.
  await expect(rare(page)).toContainText('never updates');
  await rare(page).click();
  const update = page.getByRole('combobox', { name: 'Automatic updates', exact: true });
  await expect(update).toHaveText('Off');
  await choose(page, 'Automatic updates', 'Fleet default (on)');
  await expect.poll(() => posts).toEqual([{ override: null }]);
  await choose(page, 'Automatic updates', 'On');
  await expect.poll(() => posts).toEqual([{ override: null }, { override: true }]);
  await expect(page.getByRole('combobox', { name: 'DNS name check', exact: true })).toContainText('Fleet default (off)');
});

test('the launch picker can be forced, refused or handed back to the fleet default', async ({ page }) => {
  const { host } = await fixture(page);
  const posts: unknown[] = [];
  await detail(page, { host: { ...host, launch_picker_override: true, effective_launch_picker_enabled: true }, overview: { versions: {}, launch_picker_enabled: false } });
  await page.route('**/admin/hosts/1/launch-picker', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1');
  const name = 'Model picker at the start';
  await expect(page.getByRole('combobox', { name, exact: true })).toHaveText('On');
  await choose(page, name, 'Fleet default (off)');
  await expect.poll(() => posts).toEqual([{ override: null }]);
  await choose(page, name, 'Off');
  await expect.poll(() => posts).toEqual([{ override: null }, { override: false }]);
});

test('a kept value of an engine that is off is listed, Claude\'s old effort pin can be handed back, and no credential digest shows', async ({ page }) => {
  const { host } = await fixture(page);
  // Grok is switched off fleet-wide, so it has no row; its value is kept and listed.
  await detail(page, { host: { ...host, grok_model_override: 'grok-4.7', claude_reasoning_effort_override: 'high', canonical_digest: 'sha256:abcdef0123456789abcdef' }, overview: { versions: { client_version: '1.3.0', claude_version: '2.9.9' } } });
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/model', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1#engine-claude');
  await expect(page.getByText('sha256:abcdef01')).toHaveCount(0);
  const kept = page.getByTestId('kept-override');
  await expect(kept).toHaveCount(1);
  await expect(kept).toContainText('grok-4.7, kept for when Grok runs here again');
  await kept.getByRole('button', { name: 'Clear Grok model' }).click();
  await expect.poll(() => posts).toEqual([{ grok_model_override: null }]);
  // The version field shows the fleet's target as its empty state, never the installed version.
  await openRow(page, 'host-engine-codex');
  await expect(row(page, 'host-engine-codex').getByLabel('Version', { exact: true })).toHaveAttribute('placeholder', 'Fleet default (1.3.0)');
  const claude = row(page, 'host-engine-claude');
  await expect(claude).toContainText('Only here: effort high');
  await claude.getByRole('combobox', { name: 'Effort', exact: true }).click();
  await page.getByRole('option', { name: 'Fleet default', exact: true }).click();
  await claude.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posts.at(-1)).toEqual({ claude_reasoning_effort_override: null });
});

test('the agent rules pin has no editor; a pin set earlier is listed with Clear (D-6)', async ({ page }) => {
  const { host } = await fixture(page);
  await page.goto('/admin/hosts/1');
  await expect(page.locator('#host-agents')).toBeVisible();
  await expect(page.getByTestId('kept-agents-pin')).toHaveCount(0);

  await detail(page, { host: { ...host, agents_document_id_override: 42 } });
  const posts: unknown[] = [];
  await page.route('**/admin/hosts/1/agents-version', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.reload();
  const pin = page.getByTestId('kept-agents-pin');
  await expect(pin).toContainText('Document 42 pinned for this host');
  await expect(pin.getByRole('button')).toHaveCount(1);
  await pin.getByRole('button', { name: 'Clear the agent rules pin' }).click();
  await expect.poll(() => posts).toEqual([{ selection: null }]);
});

test('a deliberate TLS skip stays folded and is named in the fold', async ({ page }) => {
  const { host } = await fixture(page);
  await detail(page, { host: { ...host, curl_insecure: true } });
  await page.goto('/admin/hosts/1');
  await expect(rare(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(rare(page)).toContainText('skips the TLS check');
  await expect(rare(page)).not.toContainText('IP changes');
});

test('the install dialog says it replaces earlier commands, offers one Copy and shows the install landing live (D-22)', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await (await menu(page, 'Reinstall…')).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Creating it replaces any earlier install command for this host.');
  await expect(dialog.getByLabel('Installer URL')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy URL' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
  await expect(dialog.getByText('workstation.example.test')).toHaveText(['Run this on workstation.example.test']);
  const steps = dialog.getByRole('list', { name: 'Install progress' });
  for (const step of ['Installer download', 'Host agent install', 'First sync']) await expect(steps).toContainText(step);
  // The host's key works only from its known addresses: the remedies for a moved host stand below the steps.
  await expect(dialog.getByRole('heading', { name: 'Has the host moved?' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(dialog).toBeHidden();
});

test('the install dialog fits a phone: a long command wraps instead of pushing Copy and Done off the edge', async ({ page }) => {
  await fixture(page);
  const url = `https://orchestrator.example.test/install/${'0123456789abcdef'.repeat(4)}`;
  await page.route('**/admin/hosts/1/installer', route => route.fulfill({ json: { status: 'ok', data: { installer: {
    token: 't', mode: 'both', label: 'Codex + Claude installer', url, command: `curl -fsSL ${url} | sh`, expires_at: new Date(Date.now() + 3_600_000).toISOString() } } } }));
  await page.goto('/admin/hosts/1');
  await (await menu(page, 'Reinstall…')).click();
  const dialog = page.getByRole('dialog', { name: 'Install command' });
  await expect(dialog).toContainText(url);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => dialog.evaluate(box => box.scrollWidth - box.clientWidth)).toBe(0);
  const box = (await dialog.boundingBox())!;
  for (const name of ['Copy', 'Done']) {
    const button = (await dialog.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(button.x + button.width, name).toBeLessThan(box.x + box.width);
  }
});

test('session cleanup shows the rule per engine, sets an own one and hands it back (D-23)', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1#host-housekeeping');
  const block = row(page, 'host-housekeeping');
  const claude = row(page, 'housekeeping-claude');
  await expect(claude).toContainText('30 days');
  await expect(claude).not.toContainText('only here');
  await openRow(page, 'housekeeping-claude');
  await claude.getByLabel('Keep for (days)').fill('14');
  await claude.getByRole('button', { name: 'Save for this host' }).click();
  await expect.poll(() => writes.filter(w => w.path === '/admin/hosts/1/session-housekeeping/claude').length).toBe(1);
  expect(writes.find(w => w.path === '/admin/hosts/1/session-housekeeping/claude')!.value).toEqual({ enabled: true, retention_days: 14, max_bytes: 5 * 1024 ** 3, min_age_days: 7 });
  await claude.getByRole('button', { name: 'Claude: follow the fleet again' }).click();
  await expect.poll(() => writes.filter(w => w.path === '/admin/hosts/1/session-housekeeping/claude').length).toBe(2);
  expect(writes.filter(w => w.path === '/admin/hosts/1/session-housekeeping/claude')[1]!.value).toEqual({ inherit: true });
  await expect(claude).toContainText('30 days');
  await expect(claude).not.toContainText('only here');
  await block.getByRole('button', { name: 'Session cleanup', exact: true }).click();
  await expect(block).toContainText('Fleet default');
});

test('a cleanup rule nobody saved survives closing its block, which says so, and leaving the page asks', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/hosts/1#host-housekeeping');
  const block = row(page, 'host-housekeeping'), claude = row(page, 'housekeeping-claude');
  const toggle = block.getByRole('button', { name: 'Session cleanup', exact: true });
  await openRow(page, 'housekeeping-claude');
  await claude.getByLabel('Keep for (days)').fill('14');
  await toggle.click();
  await expect(claude).toHaveCount(0);
  await expect(block).toContainText('Unsaved changes');
  await page.getByRole('navigation', { name: 'Primary navigation', exact: true }).getByRole('link', { name: 'Hosts', exact: true }).click();
  await page.getByRole('dialog', { name: 'Leave without saving your changes?' }).getByRole('button', { name: 'Keep editing' }).click();
  await toggle.click();
  await expect(claude).toContainText('Unsaved changes');
  await openRow(page, 'housekeeping-claude');
  await expect(claude.getByLabel('Keep for (days)')).toHaveValue('14');
  await claude.getByRole('button', { name: 'Undo changes' }).click();
  await expect(claude.getByLabel('Keep for (days)')).toHaveValue('30');
  await toggle.click();
  await expect(block).toContainText('Fleet default');
  expect(writes).toEqual([]);
});

test('the delete dialog names what is lost and the way back, and asks for the name', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/hosts/1');
  await (await menu(page, 'Delete host…')).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('its queued agent work ends and its settings here are deleted');
  await expect(dialog).toContainText('add it again and run the new install command');
  await expect(dialog.getByRole('button', { name: 'Delete host', exact: true })).toBeDisabled();
  await dialog.getByRole('textbox').fill('workstation.example.test');
  await expect(dialog.getByRole('button', { name: 'Delete host', exact: true })).toBeEnabled();
});

test('an idle connection reads as normal, and names the version only for an old host', async ({ page }) => {
  const { host } = await fixture(page);
  await page.route('**/admin/communicators', route => route.fulfill({ json: { status: 'ok', data: { enabled: true, connections: [] } } }));
  await page.goto('/admin/hosts/1#host-connection');
  const connection = row(page, 'host-connection');
  await expect(connection).toContainText('It connects while an agent runs');
  await expect(connection).not.toContainText('0.9.71');
  await detail(page, { host: { ...host, wrapper_version: '0.9.50' } });
  await page.reload();
  await expect(connection).toContainText('needs 0.9.71 or newer');
});

test('an agent on this host shows what it said last, not only its task, and follows', async ({ page }) => {
  await fixture(page);
  const emit = await installOwnerUpdates(page);
  let summary = 'Checked 31 of 46 packages';
  await page.route('**/admin/agent-sessions', route => route.fulfill({ json: { status: 'ok', data: { sessions: withServerFields([{
    id: '10000000-0000-4000-8000-000000000001', engine: 'codex', launch_name: 'Wanda', host_id: 1, host: 'build.example.test', username: 'ada', cwd: '/srv', invocation_kind: 'interactive', upstream_session_id: null,
    status: 'active', presence: 'working', relay_ready: true, relay_enabled: true, relay_heartbeat_at: null, active_turn_id: 'turn', active_turn_started_at: new Date(Date.now() - 130_000).toISOString(), started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
    last_event_at: null, attention: null, ended_at: null, expires_at: null, close_requested_at: null, close: null, read_only: false, pending_prompt: null, task_title: 'Update the packages', preview: { summary, cursor: 1, created_at: new Date().toISOString() },
    work: { task: null, branch: null, target_branch: null, declared_paths: [], worktree_path: null, address: null, address_alias: null },
  }]) } } }));
  await page.goto('/admin/hosts/1');
  const agents = page.getByRole('list', { name: 'Agents on this host' });
  await expect(agents).toContainText('Wanda');
  await expect(agents).toContainText('Checked 31 of 46 packages');
  summary = 'All 46 packages are fine';
  await emit('agent_portal.sessions.changed');
  await expect(agents).toContainText('All 46 packages are fine');
  await expect(agents).not.toContainText('Checked 31');
});

test('remote starts that lost their service say when it was last there', async ({ page }) => {
  await fixture(page);
  const daemon = (reasons: string[]) => ({ host_id: 1, enabled: true, username: 'ada', default_cwd: '', max_parallel: 8, idle_minutes: 60, question_minutes: 1440, access: { secure: true, allowed: true, reason: null, enabled_until: null }, health: { state: reasons.length ? 'yellow' : 'green', reasons, heartbeat_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), evaluated_at: new Date().toISOString(), used_slots: 0, max_slots: 8 }, sessions: [] });
  let answer = daemon(['reconnecting']);
  await page.route('**/admin/hosts/1/daemon', route => route.fulfill({ json: { status: 'ok', data: answer } }));
  await page.goto('/admin/hosts/1#host-remote');
  const state = row(page, 'host-remote').locator('[data-daemon-state]');
  await expect(state).toContainText('last connected 3 days ago');
  // A connected service was there just now, whenever it first connected.
  answer = daemon([]);
  await page.reload();
  await expect(state).toBeVisible();
  await expect(state).not.toContainText('last connected');
});

test('remote starts point to Access instead of repeating its window and button', async ({ page }) => {
  await fixture(page);
  await page.route('**/admin/hosts/1/daemon', route => route.fulfill({ json: { status: 'ok', data: { host_id: 1, enabled: true, username: 'ada', default_cwd: '', max_parallel: 8, idle_minutes: 60, question_minutes: 1440, access: { secure: false, allowed: false }, health: { state: 'green', reasons: [], heartbeat_at: new Date().toISOString(), used_slots: 0, max_slots: 8 }, sessions: [] } } }));
  await page.goto('/admin/hosts/1');
  const remote = row(page, 'host-remote');
  await expect(remote).toContainText('Remote starts on an untrusted host need open access');
  await expect(remote.getByRole('link', { name: 'Access', exact: true })).toHaveAttribute('href', '#host-access');
  await expect(page.getByRole('button', { name: 'Open access for remote starts' })).toHaveCount(0);
});

test('the access duration starts from the host\'s stored length, refuses 0 and shows the resulting end', async ({ page }) => {
  const { host } = await fixture(page);
  const posts: unknown[] = [];
  await detail(page, { host: { ...host, secure: false, insecure_enabled_until: null, insecure_window_minutes: 45 } });
  await page.route('**/admin/hosts/1/insecure/enable', route => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'ok', data: { host } } }); });
  await page.goto('/admin/hosts/1');
  await page.getByRole('button', { name: 'Open access', exact: true }).click();
  const number = page.getByRole('spinbutton', { name: 'Duration in minutes' });
  await expect(number).toHaveValue('45');
  await expect(page.getByTestId('window-end')).toContainText('Open until');
  await number.fill('0');
  await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeDisabled();
  // The usual lengths are one click.
  await page.getByRole('button', { name: '1 hour', exact: true }).click();
  await expect(number).toHaveValue('60');
  await number.fill('30');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => posts).toEqual([{ duration_minutes: 30 }]);
});

test('access that could not be opened says why in its popover and keeps the chosen length', async ({ page }) => {
  const { host } = await fixture(page);
  await detail(page, { host: { ...host, secure: false, insecure_enabled_until: null, insecure_window_minutes: 45 } });
  await page.route('**/admin/hosts/1/insecure/enable', route => route.fulfill({ status: 409, json: { status: 'error', message: 'Host is trusted now' } }));
  await page.goto('/admin/hosts/1');
  await page.getByRole('button', { name: 'Open access', exact: true }).click();
  const number = page.getByRole('spinbutton', { name: 'Duration in minutes' });
  await number.fill('30');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Host is trusted now' })).toBeVisible();
  await expect(number).toHaveValue('30');
});

test('while the fleet window is open the host page says so instead of offering a Close that must fail', async ({ page }) => {
  const { host } = await fixture(page);
  const until = new Date(Date.now() + 40 * 60_000).toISOString();
  await detail(page, { host: { ...host, secure: false, insecure_enabled_until: until, insecure_window_minutes: 20 } });
  await page.route('**/admin/hosts/insecure', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { status: 'ok', data: { count: 1, active: 1, hosts: [], domains: [], domains_active: 0, fleet_window: { open: true, until, opened_at: new Date().toISOString() } } } }) : route.fallback());
  await page.goto('/admin/hosts/1');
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
  // The removal is the consequence, not a call to action.
  await expect(page.getByTestId('host-needs-you')).toHaveCount(0);
  await line.getByRole('button', { name: 'Keep host' }).click();
  await expect.poll(() => posts).toEqual([{ temporary: false }]);
  await expect(line).toHaveCount(0);
});

test('an offline host names its removal only in its last week; a role without hosts.manage cannot keep a host', async ({ page }) => {
  const { host } = await fixture(page, false, false);
  Object.assign(host, { presence: 'offline', removal_reason: 'inactive', removal_at: new Date(Date.now() + 10 * 86_400_000).toISOString() });
  await page.goto('/admin/hosts/1');
  await expect(page.getByTestId('host-state')).toBeVisible();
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
