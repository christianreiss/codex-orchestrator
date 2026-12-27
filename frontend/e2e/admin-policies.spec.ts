import { answerDraft, LEAVE, pick, fixture as adminFixture, SECTION_FIXTURES } from "./admin-fixtures";
import { ownerStream } from "./owner-stream";
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { SETTINGS_ANCHOR_IDS } from '../src/lib/components/settings/settings-anchors';
const rule = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
function state() {
  return { values: {
    rtk: adminFixture('/admin/rtk') as Record<string, unknown>,
    'session-housekeeping': Object.fromEntries(['codex', 'claude', 'grok', 'kimi'].map((engine) => [engine, { ...rule, source: 'fleet', override: null, fleet: rule }])),
    'auto-update': { enabled: false }, 'launch-picker': { enabled: false }, 'reverse-dns': { enabled: true },
    'api-keys-in-chat': { enabled: true },
    authorization: { mode: 'compatible', updated_at: null, would_deny: [{ role: 'operator', capability: 'security.manage_authorization', route: 'POST /admin/authorization', first_seen: '2026-10-09T08:00:00Z', last_seen: '2026-10-09T08:00:00Z' }] },
    'prune-policy': { inactivity_window_days: 30 },
    'host-overrides': { auto_update: 2, launch_picker: 0, reverse_dns: 0, rtk: { codex: 1, claude: 0, grok: 0, kimi: 0 }, session_housekeeping: { codex: 0, claude: 3, grok: 0, kimi: 0 } },
  } as Record<string, Record<string, unknown>>, writes: [] as { key: string; body: Record<string, unknown> }[], refused: [] as string[], fail: '', readFail: '' };
}
async function fixture(page: Page, shared: ReturnType<typeof state>, manage = true) {
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket('**/policies-ws', ws => { ownerStream(ws); emit = data => ws.send(data); });
  await page.route('**/admin/**', route => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname, key = path.split('/').pop()!;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: [manage ? 'owner' : 'viewer'] }, capabilities: ['admin.read', 'settings.read', ...(manage ? ['settings.manage', 'security.manage_authorization', 'agent_messaging.read', 'agent_messaging.manage', 'agent_portal.manage', 'hosts.read', 'hosts.manage', 'chatty.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-10-09T08:00:00Z', dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: true, url: new URL('/policies-ws', req.url()).href.replace(/^http/, 'ws') });
    if (path === '/admin/overview') return shared.readFail === 'prune-policy' ? json({ status: 'error', message: 'Read unavailable' }, 503) : json(shared.values['prune-policy']);
    // The server refuses this read, too, to every role without the capability.
    if (path === '/admin/authorization' && !manage) { shared.refused.push(path); return json({ status: 'error', message: 'Missing capability: security.manage_authorization', code: 'forbidden' }, 403); }
    if (shared.values[key]) {
      if (req.method() === 'POST') {
        const body = req.postDataJSON(); shared.writes.push({ key, body });
        if (shared.fail === key) return json({ status: 'error', message: 'Save unavailable' }, 503);
        shared.values[key] = key === 'prune-policy' ? { inactivity_window_days: body.inactivity_days } : { ...shared.values[key], ...body };
      } else if (shared.readFail === key) return json({ status: 'error', message: 'Read unavailable' }, 503);
      return json({ status: 'ok', data: shared.values[key] });
    }
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return async () => { await expect.poll(() => Boolean(emit)).toBe(true); emit!(JSON.stringify({ type: 'settings.changed', payload: {}, ts: new Date().toISOString() })); };
}
// Every id the page maps to a group, so a map entry without a matching element fails here.
const ANCHORS = SETTINGS_ANCHOR_IDS;
const GROUPS = [['hosts', 'Hosts'], ['agents', 'Agents'], ['terminal', 'Terminal'], ['rollout', 'Updates'], ['retention', 'Retention']] as const;
/** A page of settings that shares its word with a page of the navigation says which of the two it is. */
const titleOf = (label: string) => ({ Hosts: 'Host settings', Agents: 'Agent settings' })[label] ?? label;
const title = (page: Page, name: string) => page.getByRole('heading', { name, exact: true, level: 1 });
/** The inactive-host rule; its name opens the editor below it. */
function pruneRule(page: Page) {
  const row = page.locator('#prune-policy');
  return { row, name: row.getByRole('button', { name: 'Removal of inactive hosts', exact: true }), days: row.getByLabel('Days without contact'), save: row.getByRole('button', { name: 'Save', exact: true }), undo: row.getByRole('button', { name: 'Undo changes', exact: true }) };
}
test('every group mounts on its first visit, keeps drafts, resolves every anchor and has no duplicate IDs', async ({ page }) => {
  // One full page load per settings anchor: about 9 s alone, past 30 s beside a full parallel suite.
  test.setTimeout(90_000);
  const shared = state(); await fixture(page, shared); await page.goto('/admin/settings');
  const menu = page.getByRole('navigation', { name: 'Settings', exact: true }), prune = pruneRule(page);
  await expect(title(page, 'Settings')).toBeVisible();
  // The index lists the groups itself, so no menu stands beside it, and it mounts none of them.
  for (const [group, label] of GROUPS) await expect(page.locator('main').getByRole('link', { name: label, exact: true })).toHaveAttribute('href', `/admin/settings?group=${group}`);
  await expect(menu).toHaveCount(0);
  await expect(page.locator('#hosts')).toHaveCount(0);
  await page.locator('main').getByRole('link', { name: 'Hosts', exact: true }).click();
  await expect(title(page, 'Host settings')).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Hosts', exact: true })).toHaveAttribute('aria-current', 'page');
  // A group that was never opened is not mounted.
  await expect(page.locator('#agents')).toHaveCount(0);
  await expect(page.locator('#retention')).toHaveCount(0);
  await prune.name.click(); await expect(prune.days).toHaveValue('30'); await prune.days.fill('12');
  await page.getByRole('switch', { name: 'DNS name check', exact: true }).focus();
  await expect(prune.days).toHaveValue('12');
  // A draft survives a visit to another group, and the closed row says that it is there.
  await menu.getByRole('link', { name: 'Agents', exact: true }).click();
  await expect(title(page, 'Agent settings')).toBeVisible();
  await expect(page.locator('main').getByRole('link', { name: 'Agent rules', exact: true })).toHaveAttribute('href', '/admin/library/agent-rules');
  await menu.getByRole('link', { name: 'Hosts', exact: true }).click();
  await expect(prune.days).toHaveValue('12');
  await prune.name.click(); await expect(prune.row.getByText('Unsaved changes')).toBeVisible();
  // So it does behind the index; leaving Settings asks.
  await menu.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(title(page, 'Settings')).toBeVisible();
  await page.locator('main').getByRole('link', { name: 'Hosts', exact: true }).click();
  await expect(prune.row.getByText('Unsaved changes')).toBeVisible();
  await menu.getByRole('link', { name: 'Engines', exact: true }).click();
  await answerDraft(page, LEAVE, 'Keep editing');
  await expect(page).toHaveURL(/\/admin\/settings\?group=hosts$/);
  await prune.name.click(); await expect(prune.days).toHaveValue('12');
  await prune.undo.click(); await expect(prune.days).toHaveValue('30');
  // A choice in the menu is reflected in the URL and survives a reload.
  await menu.getByRole('link', { name: 'Retention', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/settings\?group=retention$/);
  await page.reload(); await expect(title(page, 'Retention')).toBeVisible();
  await expect(menu.getByRole('link', { name: 'Retention', exact: true })).toHaveAttribute('aria-current', 'page');
  // Every row id opens its own group (old flat-page bookmarks keep working).
  for (const anchor of ANCHORS) { await page.goto(`/admin/settings#${anchor}`); await expect(page.locator(`#${anchor}`)).toBeVisible(); }
  expect(shared.writes).toEqual([]);
  for (const [group, label] of GROUPS) {
    await page.goto(`/admin/settings?group=${group}`);
    await expect(title(page, titleOf(label))).toBeVisible();
    await expect(page.locator('main [data-row]').first()).toBeVisible();
    expect(await page.locator('[id]').evaluateAll(nodes => { const ids = nodes.map(n => n.id); return ids.filter((id, i) => ids.indexOf(id) !== i); })).toEqual([]);
  }
});
test('the index finds a setting by its old technical name and leads to its row', async ({ page }) => {
  await fixture(page, state()); await page.goto('/admin/settings');
  const search = page.getByRole('searchbox', { name: 'Find a setting' });
  const results = page.getByRole('region', { name: 'Results' });
  // Its technical names and the name it had before all lead to the one row.
  for (const word of ['ptr', 'look up host names', 'reverse dns']) { await search.fill(word); await expect(results.getByRole('link')).toHaveText(['DNS name check']); }
  // The palette's link into a page of the same name is no second result.
  await search.fill('canary'); await expect(results.getByRole('link')).toHaveText(['Updates']);
  await search.fill('no such setting'); await expect(page.getByText('Nothing matches “no such setting”')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click(); await expect(search).toHaveValue('');
  await search.fill('reverse dns'); await results.getByRole('link', { name: 'DNS name check' }).click();
  await expect(page).toHaveURL(/\/admin\/settings\?group=hosts#reverse-dns$/);
  const names = page.getByRole('switch', { name: 'DNS name check', exact: true });
  await expect(names).toBeInViewport();
  // The switch refuses hosts, so the row says that and does not sound like a display option.
  await expect(names).toHaveAccessibleDescription(/^Refuses a host/);
});
test('a row says how many hosts keep their own value, and nothing when every host follows', async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto('/admin/settings?group=rollout');
  const auto = page.locator('#auto-update').getByTestId('host-override-badge');
  await expect(auto).toHaveText('2 hosts keep their own value'); await expect(auto).not.toHaveAttribute('href', /./);
  await page.goto('/admin/settings?group=hosts');
  await expect(page.locator('#reverse-dns').getByRole('switch')).toBeEnabled();
  await expect(page.locator('#reverse-dns').getByTestId('host-override-badge')).toHaveCount(0);
  await expect(page.locator('#host-spawn').getByTestId('host-override-badge')).toHaveCount(0);
  await page.goto('/admin/settings?group=retention#session-housekeeping');
  await expect(page.locator('#session-housekeeping-claude').getByTestId('host-override-badge')).toHaveText('3 hosts keep their own value');
  await expect(page.locator('#session-housekeeping-codex').getByTestId('host-override-badge')).toHaveCount(0);
  await page.goto('/admin/settings?group=terminal#rtk');
  await expect(page.getByTestId('rtk-codex').getByTestId('host-override-badge')).toHaveText('1 host keeps its own value');
  await expect(page.getByTestId('rtk-claude').getByTestId('host-override-badge')).toHaveCount(0);
});
test('legacy settings bookmarks redirect to their new section', async ({ page }) => {
  const shared = state(); await fixture(page, shared);
  await page.goto('/admin/settings?tab=fleet-policy'); await expect(page).toHaveURL(/\/admin\/settings$/);
  await page.goto('/admin/settings?tab=general'); await expect(page).toHaveURL(/\/admin\/api-keys\?tab=routing#service-availability$/);
  await page.goto('/admin/settings#log-retention'); await expect(page).toHaveURL(/\/admin\/settings(\?group=retention)?#retention$/);
  // The switch for access requests is gone; an old link to it still opens the group that held it.
  const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message));
  for (const link of ['/admin/settings#insecure-approval', '/admin/settings?group=hosts#insecure-approval']) {
    await page.goto(link); await expect(title(page, 'Host settings')).toBeVisible();
    await expect(page.locator('#reverse-dns').getByRole('switch')).toBeEnabled(); await expect(page.locator('#insecure-approval')).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});
test('immediate controls save, reload and recover after failure', async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto('/admin/settings?group=rollout');
  const toggle = page.getByRole('switch', { name: 'Automatic updates', exact: true });
  await expect(toggle).toBeEnabled(); shared.fail = 'auto-update'; await toggle.click();
  await expect(page.locator('#auto-update').getByRole('alert')).toContainText('Not saved: '); await expect(toggle).not.toBeChecked(); await expect(toggle).toBeEnabled();
  shared.fail = ''; await toggle.click(); await expect(toggle).toBeChecked(); await expect(toggle).toBeEnabled();
  // Whoever switches with the keyboard stays on the switch once the save has settled.
  for (const on of [false, true]) { await toggle.press('Space'); await expect(toggle).toBeChecked({ checked: on }); await expect(toggle).toBeFocused(); }
  await page.goto('/admin/settings?group=terminal');
  const picker = page.getByRole('switch', { name: 'Model picker at the start', exact: true });
  await picker.click(); await expect(picker).toBeChecked();
  await page.goto('/admin/settings?group=agents');
  const chat = page.getByRole('switch', { name: 'Guidance on keys pasted in chat', exact: true });
  await chat.click(); await expect(chat).not.toBeChecked();
  const mode = page.getByRole('combobox', { name: 'Role checks mode' });
  // Strict refuses requests that work today, so it asks once, with the recorded count (D-2).
  const strict = page.getByRole('dialog', { name: 'Switch role checks to strict?' });
  shared.fail = 'authorization'; await pick(page, mode, /^Strict/);
  await expect(strict).toContainText('Strict mode would refuse 1 recorded request pattern at once');
  await strict.getByRole('button', { name: 'Switch to strict' }).click();
  await expect(strict).toContainText('Could not switch to strict'); await expect(page.locator('#authorization').getByRole('alert')).toHaveCount(0);
  await strict.getByRole('button', { name: 'Cancel' }).click(); await expect(mode).toHaveText(/^Compatible/); await expect(mode).toBeEnabled();
  shared.fail = ''; await pick(page, mode, /^Strict/); await strict.getByRole('button', { name: 'Switch to strict' }).click();
  await expect(strict).toHaveCount(0); await expect(mode).toHaveText(/^Strict/); await expect(mode).toBeEnabled();
  await page.reload(); await expect(mode).toHaveText(/^Strict/);
});
test('numeric validation preserves inactive-host policy and retired retention is absent', async ({ page }) => {
  const shared = state(); await fixture(page, shared); await page.goto('/admin/settings?group=hosts');
  const { row, name, days, save } = pruneRule(page);
  await expect(row).toContainText('After 30 days'); await name.click();
  await expect(days).toHaveValue('30'); await expect(save).toBeDisabled();
  for (const value of ['1.5', '-1', '61', '']) { await days.fill(value); await expect(save).toBeDisabled(); await expect(days).toHaveAttribute('aria-invalid', 'true'); }
  await days.fill('0'); await save.click(); await expect(row).toContainText('Never'); await expect(save).toBeDisabled();
  await page.goto('/admin/settings?group=retention'); await expect(page.locator('#retention-periods')).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Remove old logs automatically' })).toHaveCount(0);
  await expect(page.getByLabel('MCP logs (days)')).toHaveCount(0);
});
test('external updates refresh pristine values and protect dirty drafts', async ({ page }) => {
  const shared = state(); shared.readFail = 'reverse-dns'; const refresh = await fixture(page, shared); await page.goto('/admin/settings?group=hosts');
  const { row, name, days, save, undo } = pruneRule(page); await name.click();
  await expect(days).toHaveValue('30'); shared.values['prune-policy'].inactivity_window_days = 20; await refresh(); await expect(days).toHaveValue('20');
  await days.fill('12'); shared.values['prune-policy'].inactivity_window_days = 40; await refresh();
  await expect(row).toContainText('Saved values changed elsewhere'); await expect(days).toHaveValue('12'); await expect(save).toBeDisabled();
  await undo.click(); await expect(days).toHaveValue('40');
  const names = page.locator('#reverse-dns');
  // Never read, so there is no switch that would claim "off".
  await expect(names.getByRole('button', { name: 'Retry loading' })).toBeVisible(); await expect(names).toContainText('Not available'); await expect(names.getByRole('switch')).toHaveCount(0);
  shared.readFail = ''; await refresh();
  await expect(names.getByRole('switch')).toBeEnabled(); await expect(names.getByRole('button', { name: 'Retry loading' })).toHaveCount(0);
  expect(shared.writes).toEqual([]);
});
test('failed reads offer no control and a retry', async ({ page }) => {
  const shared = state(); shared.readFail = 'auto-update'; await fixture(page, shared);
  // Control recovery through the explicit retry; owner-stream recovery is covered
  // by the external-updates test, including its initial resnapshot.
  await page.route('**/admin/ws/info', route => route.fulfill({ json: { enabled: false } }));
  await page.goto('/admin/settings?group=rollout'); const card = page.locator('#auto-update');
  await expect(card.getByRole('button', { name: 'Retry loading' })).toBeVisible({ timeout: 15000 }); await expect(card.getByRole('alert')).toContainText('Read unavailable'); await expect(card.getByRole('switch')).toHaveCount(0);
  shared.readFail = '';
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/admin/auto-update' && response.request().method() === 'GET' && response.ok()),
    card.getByRole('button', { name: 'Retry loading' }).click(),
  ]);
  await expect(card.getByRole('switch')).toBeEnabled(); expect(shared.writes).toEqual([]);
});
test('Agent sessions offers no switch until the server has said how it stands', async ({ page }) => {
  await fixture(page, state());
  // The live connection would read the setting again by itself before the retry is pressed.
  await page.route('**/admin/ws/info', route => route.fulfill({ json: { enabled: false } }));
  let fail = true, release!: () => void; const held = new Promise<void>(resolve => (release = resolve));
  await page.route('**/admin/agent-portal/state', async route => {
    if (!fail) return route.fallback();
    await held; return route.fulfill({ status: 503, json: { status: 'error', message: 'Read unavailable' } });
  });
  await page.goto('/admin/settings#agent-sessions'); const row = page.locator('#agent-sessions');
  await expect(row).toContainText('Loading…'); await expect(row.getByRole('switch')).toHaveCount(0);
  release(); const retry = row.getByRole('button', { name: 'Retry loading' });
  await expect(retry).toBeVisible({ timeout: 15000 });
  await expect(row).toContainText('Not available'); await expect(row.getByRole('switch')).toHaveCount(0);
  fail = false; await retry.click();
  await expect(row.getByRole('switch', { name: 'Agent sessions', exact: true })).toBeEnabled();
});
for (const width of [390, 1440]) for (const theme of ['light', 'dark']) test(`read-only and accessibility on the index and every group (${width}, ${theme})`, async ({ page }) => {
  const shared = state(); await page.setViewportSize({ width, height: 900 }); await page.addInitScript(theme => localStorage.setItem('codex.theme', theme), theme);
  await fixture(page, shared, false); await page.goto('/admin/settings');
  await expect(title(page, 'Settings')).toBeVisible();
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark).*$/);
  for (const [group, label] of [['', 'Settings'], ...GROUPS]) {
    await page.goto(`/admin/settings${group && `?group=${group}`}`);
    await expect(title(page, titleOf(label))).toBeVisible();
    if (group) await expect(page.getByText('Read only. Changes need settings.manage.')).toBeVisible();
    // Beside the menu there is no way back to the index but the menu; without it there is.
    if (group) await expect(page.getByRole('link', { name: 'Back to Settings' })).toBeVisible({ visible: width < 1024 });
    // Every section loaded: the checks below read the switches and the width once.
    await expect(page.locator('main .animate-pulse')).toHaveCount(0);
    for (const control of await page.getByRole('switch').all()) await expect(control).toBeDisabled();
    if (group === 'hosts') { const prune = pruneRule(page); await prune.name.click(); await expect(prune.days).toBeDisabled(); await expect(prune.save).toBeDisabled(); }
    if (group === 'agents') {
      const roles = page.locator('#authorization');
      await expect(roles).toContainText('No access'); await expect(roles).toContainText('Seeing this needs security.manage_authorization.');
      await expect(roles.getByRole('combobox')).toHaveCount(0); await expect(roles.getByRole('button')).toHaveCount(0);
      await expect(page.locator('#agent-sessions')).toContainText('Seeing this needs agent_portal.manage.');
      await expect(page.locator('#agent-coordination')).toContainText('Seeing this needs agent_messaging.read.');
      await expect(page.locator('#chatty')).toContainText('No access'); await expect(page.locator('#chatty')).toContainText('Seeing this needs chatty.manage.');
    }
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
    await page.screenshot({ path: `test-results/settings-${group || 'index'}-${width}-${theme}.png`, fullPage: true });
  }
  expect(shared.writes).toEqual([]);
  // What this role may not read is not asked for.
  expect(shared.refused).toEqual([]);
});

test('Activity retires tool-call URLs and never requests generic MCP history', async ({ page }, testInfo) => {
  const shared = state(); await fixture(page, shared);
  const calls: string[] = [];
  page.on('request', req => calls.push(new URL(req.url()).pathname));
  await page.goto('/admin/activity?type=tools');
  await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/activity$/);
  await expect(page.getByRole('button', { name: 'Tool calls', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No changes yet', exact: true })).toBeVisible();
  expect(calls).not.toContain('/admin/mcp/logs');
  for (const width of [320, 1440]) for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(theme => localStorage.setItem('codex.theme', theme), theme);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'No changes yet', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`activity-${width}-${theme}.png`), fullPage: true });
  }
});
