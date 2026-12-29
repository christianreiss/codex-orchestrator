import { expect, test } from '@playwright/test';
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';

for (const colorScheme of ['light', 'dark'] as const) test.describe(colorScheme, () => {
  test.use({ colorScheme });
  test('calls from agents: the switch, and what still keeps them from working', async ({ page }) => {
    let state = { enabled: true, voice: 'ready', phones: 0 };
    const written: unknown[] = [];
    await page.route('**/admin/**', route => {
      const request = route.request();
      if (!request.headers().accept?.includes('application/json')) return route.continue();
      const path = new URL(request.url()).pathname;
      let body: unknown = SECTION_FIXTURES.has(path) ? adminFixture(path) : {};
      if (path === '/admin/auth/status') body = { authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['owner'] }, capabilities: ['admin.read', 'settings.read', 'settings.manage', 'agent_portal.manage', 'agent_messaging.read'] };
      if (path === '/admin/setup/status') body = { setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-11-12T00:00:00Z' } };
      if (path === '/admin/ws/info') body = { enabled: false };
      if (path === '/admin/calls') {
        if (request.method() === 'PUT') { written.push(request.postDataJSON()); state = { ...state, ...request.postDataJSON() }; }
        body = state;
      }
      return route.fulfill({ json: body });
    });
    await page.goto('/admin/settings?group=agents#calls');
    const row = page.locator('#calls'), toggle = row.getByRole('switch');
    await expect(toggle).toBeChecked();
    await expect(row).toContainText('No phone can be called yet');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await row.screenshot({ path: `test-results/calls-${colorScheme}-${width}.png` });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(written).toEqual([{ enabled: false }]);
    // Off, nothing is missing any more.
    await expect(row).not.toContainText('No phone can be called yet');
  });
});
