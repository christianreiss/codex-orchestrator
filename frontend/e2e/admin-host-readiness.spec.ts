import { ownerStream } from "./owner-stream";
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
const engines = ['codex', 'claude', 'grok', 'kimi'];
function readiness(state = 'ready', reasons: string[] = []) {
  return { state, reasons, cli_version: '1.2.3', cli_target: '1.2.3', wrapper_version: '0.9.40', wrapper_target: '0.9.40' };
}
function state() {
  const common = { status: 'active', engines: 'codex,claude,grok,kimi', engines_list: engines,
    last_refresh: new Date().toISOString(), updated_at: new Date().toISOString(), claude_last_refresh: null,
    client_version: '1.2.3', client_version_override: null, wrapper_version: '0.9.40',
    secure: true, vip: false, ip4: '192.0.2.10', insecure_enabled_until: null,
    canonical_digest: 'old-auth', claude_canonical_digest: null, grok_canonical_digest: 'old-auth', kimi_canonical_digest: 'old-auth',
    authed: false, auth_outdated: true, users: [],
  };
  return { suspended: [] as string[], rows: [
    { ...common, id: 1, fqdn: 'secure.test', engine_readiness: { codex: readiness(), claude: readiness('attention', ['auth_missing']), grok: readiness('attention', ['wrapper_outdated']), kimi: readiness() } },
    { ...common, id: 2, fqdn: 'insecure.test', secure: false, canonical_digest: null, engine_readiness: { codex: readiness(), claude: readiness(), grok: readiness('attention', ['cli_unknown']), kimi: readiness() } },
    { ...common, id: 3, fqdn: 'unassigned.test', engines: 'codex', engines_list: ['codex'], engine_readiness: { codex: readiness(), claude: readiness('inactive', ['not_assigned']), grok: readiness('inactive', ['not_assigned']), kimi: readiness('inactive', ['not_assigned']) } },
    { ...common, id: 4, fqdn: 'legacy.test', engine_readiness: undefined },
  ] };
}
async function fixture(page: Page, shared: ReturnType<typeof state>) {
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket('**/host-readiness-ws', ws => { ownerStream(ws); emit = data => ws.send(data); });
  await page.route('**/admin/**', route => {
    const request = route.request(); if (!request.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(request.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const json = (data: unknown) => route.fulfill({ json: { status: 'ok', data } });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'owner', roles: ['owner'] }, capabilities: ['admin.read', 'hosts.read', 'settings.read'] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-10-09T10:00:00Z', dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: true, url: 'ws://127.0.0.1:4173/host-readiness-ws' });
    if (path === '/admin/hosts') return json({ hosts: shared.rows });
    if (path === '/admin/engines/state') return json({ engines: engines.map(engine => ({ engine, enabled: !shared.suspended.includes(engine) })) });
    if (path === '/admin/insecure-approvals/pending') return json({ requests: [] });
    if (path === '/admin/insecure-window') return json({ enabled_until: null });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return async (type: string) => { await expect.poll(() => Boolean(emit)).toBe(true); emit!(JSON.stringify({ type, payload: {}, ts: new Date().toISOString() })); };
}
test('a four-engine desktop row keeps its host name readable next to engine warnings', async ({ page }) => {
  const shared = state();
  const host = shared.rows[0];
  host.fqdn = 'lifecycle-198.fixture.invalid';
  for (const engine of Object.keys(host.engine_readiness) as (keyof typeof host.engine_readiness)[]) {
    host.engine_readiness[engine] = readiness('attention', ['auth_missing', 'wrapper_outdated']);
  }
  await page.setViewportSize({ width: 1180, height: 850 });
  await fixture(page, shared);
  await page.goto('/admin/hosts');
  const link = page.getByRole('link', { name: host.fqdn, exact: true });
  await expect(link).toBeVisible();
  const lines = await link.evaluate(el => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  expect(lines).toBeLessThanOrEqual(3);
  await expect(page.getByRole('button', { name: 'Copy FQDN ' + host.fqdn })).toBeVisible();
});

test('mobile sort labels stay inside their keyboard-operable buttons at 320px', async ({ page }) => {
  const shared = state();
  await page.setViewportSize({ width: 320, height: 850 });
  await fixture(page, shared);
  await page.goto('/admin/hosts');
  // Phones keep search, filters and sort behind one control; the list starts grouped by state.
  await page.getByRole('button', { name: 'Search and filter hosts' }).click();
  const sort = page.getByRole('group', { name: 'Sort hosts' });
  const name = sort.getByRole('button', { name: 'Name', exact: true });
  const attention = sort.getByRole('button', { name: 'Needs attention' });
  const lastContact = sort.getByRole('button', { name: 'Last contact' });
  await expect(sort.getByRole('button', { name: 'By state' })).toHaveAttribute('aria-pressed', 'true');

  const buttons = sort.getByRole('button');
  async function expectLabelsInsideButtons() {
    const overflowing = await buttons.evaluateAll(elements => elements.filter(button => {
      const box = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button);
      return [...range.getClientRects()].some(text =>
        text.top < box.top || text.bottom > box.bottom || text.left < box.left || text.right > box.right);
    }).map(button => button.textContent?.trim()));
    expect(overflowing).toEqual([]);
  }
  await expectLabelsInsideButtons();
  await name.focus();
  await page.keyboard.press('Tab');
  await expect(attention).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  await expectLabelsInsideButtons();
  await page.keyboard.press('Tab');
  await expect(lastContact).toBeFocused();
  await page.keyboard.press('Space');
  await expect(lastContact).toHaveAttribute('aria-pressed', 'true');
  await expectLabelsInsideButtons();
  await name.focus();
  await page.keyboard.press('Enter');
  // Sorting by name twice reverses the actual card order.
  const expected = shared.rows.map(host => host.fqdn).sort();
  const hostLinks = page.getByRole('list', { name: 'Hosts' }).getByRole('link');
  await expect(hostLinks).toHaveText(expected);
  await page.keyboard.press('Enter');
  await expect(hostLinks).toHaveText(expected.reverse());
});

// Under 640 px the hosts list renders one card per host instead of table rows.
function row(page: Page, fqdn: string) { return page.getByRole((page.viewportSize()?.width ?? 1280) < 640 ? 'listitem' : 'row').filter({ has: page.getByText(fqdn, { exact: true }) }); }
for (const width of [390, 1440]) test(`engines are plain names that carry readiness in their label (${width}px)`, async ({ page }) => {
  const shared = state(); await page.setViewportSize({ width, height: 900 }); await fixture(page, shared); await page.goto('/admin/hosts?sort=status');
  await expect(row(page, 'secure.test')).toBeVisible({ timeout: 15000 });
  if (width < 640) await page.getByRole('button', { name: 'Search and filter hosts' }).click();
  await expect(page.getByRole('button', { name: 'Status', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Name', exact: true })).toContainText('Name');
  await expect(row(page, 'secure.test').getByRole('img', { name: /^Codex: ready/ })).toHaveAttribute('data-state', 'ready');
  await expect(row(page, 'secure.test').getByRole('img', { name: /^Claude: auth missing/ })).toHaveAttribute('data-state', 'attention');
  await expect(row(page, 'secure.test').getByRole('img', { name: /^Grok: wrapper not at target/ })).toHaveAttribute('data-state', 'attention');
  await expect(row(page, 'insecure.test').getByRole('img', { name: /^Claude: ready/ })).toHaveAttribute('data-state', 'ready');
  await expect(row(page, 'insecure.test').getByRole('img', { name: /^Grok: CLI version or target unknown/ })).toHaveAttribute('data-state', 'attention');
  await expect(row(page, 'unassigned.test').getByRole('img', { name: /^Claude:/ })).toHaveCount(0);
  await expect(row(page, 'unassigned.test').getByRole('img', { name: /^Codex: ready/ })).toContainText('Codex');
  await expect(row(page, 'legacy.test').getByRole('img', { name: /^Codex: status unknown/ })).toHaveAttribute('data-state', 'attention');
  const dot = row(page, 'secure.test').getByRole('img', { name: /^Codex: ready/ });
  await expect(dot).toHaveAttribute('title', /CLI 1.2.3 \/ target 1.2.3 · cxx 0.9.40 \/ target 0.9.40/);
  // Plain names: no dot, no chip, no text about drift or credentials.
  await expect(dot).toHaveText('Codex');
  await expect(dot.locator('span')).toHaveCount(0);
  await expect(row(page, 'secure.test').getByRole('img', { name: /^Grok: wrapper not at target/ })).toHaveText('Grok');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  await page.screenshot({ path: `test-results/host-readiness-${width}.png`, fullPage: true });
});
test('host, settings and fleet events refresh dots without a page reload', async ({ page }) => {
  const shared = state(); const emit = await fixture(page, shared); await page.goto('/admin/hosts');
  const claude = row(page, 'secure.test').getByRole('img', { name: /^Claude:/ });
  await expect(claude).toHaveAttribute('data-state', 'attention');
  shared.rows[0].engine_readiness!.claude = readiness(); await emit('host.updated'); await expect(claude).toHaveAttribute('data-state', 'ready');
  shared.rows[0].engine_readiness!.claude = readiness('attention', ['cli_outdated']); await emit('settings.changed'); await expect(claude).toHaveAttribute('data-state', 'attention');
  shared.suspended = ['codex']; await emit('engine.state.changed');
  // A switched-off engine is not part of the fleet: its chip goes, the others stay.
  await expect(row(page, 'secure.test').getByRole('img', { name: /^Codex:/ })).toHaveCount(0);
  await expect(claude).toHaveAttribute('data-state', 'attention');
});
