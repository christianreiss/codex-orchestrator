import { fixture as adminFixture, SECTION_FIXTURES } from "./admin-fixtures";
import { ownerStream } from "./owner-stream";
import { expect, test, type Page } from '@playwright/test';
const rule = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
function effective(value = rule) { return { ...value, source: 'fleet', override: null, fleet: { ...value } }; }
async function fixture(page: Page, manage = true) {
  const policies = { codex: effective(), claude: effective(), grok: effective(), kimi: effective() };
  const writes: { engine: string; value: typeof rule }[] = [];
  let emit: ((content: string) => void) | undefined;
  await page.routeWebSocket('**/housekeeping-ws', ws => { ownerStream(ws); emit = content => ws.send(content); });
  await page.route('**/admin/**', route => {
    const req = route.request(); if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (data: unknown) => route.fulfill({ json: { status: 'ok', data } });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: [manage ? 'owner' : 'viewer'] }, capabilities: ['admin.read', 'settings.read', ...(manage ? ['settings.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: new Date().toISOString() } });
    if (path === '/admin/ws/info') return json({ enabled: true, url: new URL('/housekeeping-ws', req.url()).href.replace(/^http/, 'ws') });
    if (path === '/admin/session-housekeeping') return json(policies);
    if (path.startsWith('/admin/session-housekeeping/')) {
      const engine = path.split('/').pop() as keyof typeof policies;
      const value = req.postDataJSON(); writes.push({ engine, value }); policies[engine] = effective(value); return json(policies[engine]);
    }
    if (path === '/admin/authorization') return json({ mode: 'compatible', updated_at: null, would_deny: [] });
    if (['auto-update', 'reverse-dns', 'api-keys-in-chat'].includes(path.split('/').pop()!)) return json({ enabled: false });
    if (path === '/admin/overview') return json({ inactivity_window_days: 30 });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return { policies, writes, update: async () => { await expect.poll(() => !!emit).toBe(true); emit!(JSON.stringify({ type: 'settings.changed', payload: {}, ts: new Date().toISOString() })); } };
}
/** One engine's row; its name opens the editor below it. */
function engineRule(page: Page, engine: string, label: string) {
  const row = page.locator(`#session-housekeeping-${engine}`);
  return { row, name: row.getByRole('button', { name: label, exact: true }), days: row.getByLabel('Keep for (days)'), save: row.getByRole('button', { name: 'Save', exact: true }) };
}
test('saves independent engine rules and validates minimum age', async ({ page }) => {
  const f = await fixture(page); await page.goto('/admin/settings#session-housekeeping');
  const grok = engineRule(page, 'grok', 'Grok'), codex = engineRule(page, 'codex', 'Codex');
  await expect(grok.row).toContainText('After 30 days or 5 GiB');
  await expect(grok.days).toHaveCount(0);
  await grok.name.click(); await expect(grok.days).toHaveValue('30');
  await grok.days.fill('60');
  await grok.row.getByLabel('At most (GiB)').fill('8');
  await grok.save.click();
  await expect.poll(() => f.writes.length).toBe(1);
  expect(f.writes[0]).toEqual({ engine: 'grok', value: { ...rule, retention_days: 60, max_bytes: 8 * 1024 ** 3 } });
  await expect(grok.row.getByRole('form').getByRole('status')).toHaveText('Saved');
  await grok.name.click(); await expect(grok.row.getByText('After 60 days or 8 GiB')).toBeVisible();
  await codex.name.click(); await expect(codex.days).toHaveValue('30');
  await codex.row.getByLabel('Never younger than (days)').fill('31'); await expect(codex.save).toBeDisabled();
  await expect(codex.row.getByRole('alert')).toContainText('must not exceed “Keep for”');
});
test('names hosts whose cleanup has not completed for a week', async ({ page }) => {
  const f = await fixture(page);
  Object.assign(f.policies, { stalled: [{ host_id: 7, fqdn: 'one.example', engine: 'codex', reason: 'native_process_active', skipped_since: '2026-11-01T08:00:00Z' }] });
  await page.goto('/admin/settings#session-housekeeping');
  const row = page.getByRole('list', { name: 'Hosts without a completed cleanup' }).getByRole('listitem');
  await expect(row).toContainText('one.example Codex');
  await expect(row).toContainText('the engine is always running there');
  await expect(row.getByRole('link')).toHaveAttribute('href', '/admin/hosts/7#host-housekeeping');
});
test('preserves drafts and blocks overwriting a remotely changed rule', async ({ page }) => {
  const f = await fixture(page); await page.goto('/admin/settings#session-housekeeping');
  const codex = engineRule(page, 'codex', 'Codex'); await codex.name.click(); await expect(codex.days).toHaveValue('30');
  await codex.days.fill('45'); f.policies.codex = effective({ ...rule, retention_days: 60 }); await f.update();
  await expect(codex.row.getByRole('alert')).toContainText('Saved values changed elsewhere. Your draft is kept'); await expect(codex.days).toHaveValue('45');
  await expect(codex.save).toBeDisabled();
  await codex.row.getByRole('button', { name: 'Undo changes' }).click(); await expect(codex.days).toHaveValue('60'); expect(f.writes).toHaveLength(0);
});
test('read-only operators cannot change housekeeping', async ({ page }) => {
  await fixture(page, false); await page.goto('/admin/settings#session-housekeeping');
  const codex = engineRule(page, 'codex', 'Codex'); await codex.name.click();
  await expect(codex.days).toHaveValue('30'); await expect(codex.days).toBeDisabled();
  await expect(codex.row.getByRole('switch', { name: 'Delete old Codex sessions' })).toBeDisabled(); await expect(codex.save).toBeDisabled();
});
test('an unsaved rule survives closing its row and work on another engine', async ({ page }) => {
  await fixture(page); await page.goto('/admin/settings#session-housekeeping');
  const codex = engineRule(page, 'codex', 'Codex'), claude = engineRule(page, 'claude', 'Claude');
  await codex.name.click(); await codex.days.fill('45');
  await codex.name.click(); await expect(codex.days).toHaveCount(0);
  await expect(codex.row.getByText('Unsaved changes')).toBeVisible();
  await claude.name.click(); await expect(claude.days).toHaveValue('30');
  await expect(claude.row.getByText('Unsaved changes')).toHaveCount(0);
  await codex.name.click(); await expect(codex.days).toHaveValue('45');
  await codex.row.getByRole('button', { name: 'Undo changes' }).click(); await codex.name.click();
  await expect(codex.row.getByText('After 30 days or 5 GiB')).toBeVisible();
});
