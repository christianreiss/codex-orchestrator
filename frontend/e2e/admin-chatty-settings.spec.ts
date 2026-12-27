import { expect, test, type Page } from '@playwright/test';
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';

async function fixture(page: Page, opts: { manage?: boolean; fail?: boolean } = {}) {
  const manage = opts.manage ?? true;
  const settings = { enabled: false, engine_order: ['codex', 'claude', 'grok', 'kimi'], concurrency: 1, queue_limit: 4, steps: 6, timeout_seconds: 120 };
  const puts: Array<Record<string, unknown>> = [];
  await page.route('**/admin/**', route => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['owner'] }, capabilities: ['admin.read', 'settings.read', ...(manage ? ['settings.manage', 'chatty.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-10-09T08:00:00Z', dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: false });
    if (path === '/admin/chatty/settings') {
      if (req.method() === 'PUT') {
        const body = req.postDataJSON(); puts.push(body);
        if (opts.fail) return json({ status: 'error', message: 'Chatty store unavailable' }, 503);
        Object.assign(settings, body);
      }
      return json(settings);
    }
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return { settings, puts };
}

test('Chatty settings save the switch, the priority and the number of parallel requests', async ({ page }) => {
  const f = await fixture(page);
  await page.goto('/admin/settings#chatty');
  const area = page.locator('#chatty');
  const toggle = area.getByRole('switch', { name: 'Chatty in the console' });
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(f.puts.at(-1)).toMatchObject({ enabled: true });
  await area.getByRole('combobox', { name: 'Automatic priority' }).click();
  await page.getByRole('option', { name: 'Claude → Grok → Codex → Kimi Code', exact: true }).click();
  await expect.poll(() => f.puts.at(-1)?.engine_order).toEqual(['claude', 'grok', 'codex', 'kimi']);
  // Only 1 or 2 can be chosen, and the choice saves at once.
  const parallel = area.getByRole('group', { name: 'Parallel Chatty requests' });
  await expect(parallel.getByRole('button')).toHaveText(['1', '2']);
  await parallel.getByRole('button', { name: '2' }).click();
  await expect.poll(() => f.puts.at(-1)?.concurrency).toBe(2);
});

test('a failed Chatty save is visible at the control and the switch keeps the server value', async ({ page }) => {
  await fixture(page, { fail: true });
  await page.goto('/admin/settings#chatty');
  const area = page.locator('#chatty');
  const toggle = area.getByRole('switch', { name: 'Chatty in the console' });
  await toggle.click();
  await expect(area).toContainText('Not saved: Chatty store unavailable');
  await expect(toggle).not.toBeChecked();
});

test('without chatty.manage the section names the missing permission instead of vanishing', async ({ page }) => {
  await fixture(page, { manage: false });
  await page.goto('/admin/settings#chatty');
  const area = page.locator('#chatty');
  await expect(area.getByRole('heading', { name: 'Chatty', exact: true })).toBeVisible();
  await expect(area).toContainText('chatty.manage');
  await expect(area.getByRole('switch')).toHaveCount(0);
});
