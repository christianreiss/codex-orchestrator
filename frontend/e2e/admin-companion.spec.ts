import { expect, test } from '@playwright/test';

test('pairs and revokes an Android device from Account', async ({ page }) => {
  const devices = [{ id: 'c9d58569-a10f-49e4-b331-9e1633a84176', name: 'Pixel test', created_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), revoked_at: null as string | null },
    { id: 'retired', name: 'Retired phone', created_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), revoked_at: new Date().toISOString() }];
  let paired = 0;
  await page.route('**/admin/**', async route => {
    if (route.request().resourceType() === 'document') return route.continue();
    const path = new URL(route.request().url()).pathname;
    if (!route.request().headers().accept?.includes('application/json')) return route.continue();
    let data: unknown = {};
    if (path === '/admin/auth/status') data = { authenticated: true, enforced: true, user: { id: 1, name: 'Operator', username: 'operator', access_level: 'owner' }, roles: ['owner'], capabilities: ['account.self_manage'] };
    else if (path === '/admin/setup/status') data = { setup_complete: true, next_actions: [], checks: [], critical_complete: true, wizard: { completed_at: new Date().toISOString() } };
    else if (path === '/admin/ws/info') data = { enabled: false };
    else if (path === '/admin/companion/devices') data = { devices, push_configured: false };
    else if (path === '/admin/companion/pairings') { paired++; data = { qr: JSON.stringify({ version: 1, server: 'https://fleet.example', token: 'a'.repeat(64) }), expires_at: new Date(Date.now() + 300000).toISOString() }; }
    else if (path.startsWith('/admin/companion/devices/') && route.request().method() === 'DELETE') devices[0].revoked_at = new Date().toISOString();
    await route.fulfill({ json: { status: 'ok', data } });
  });
  await page.goto('/admin/account#devices');
  await expect(page.getByRole('heading', { name: 'Companion devices', exact: true })).toBeVisible();
  await expect(page.getByText('An Android phone or KDE Plasma widget, signed in as you.', { exact: true })).toBeVisible();
  await expect(page.locator('#devices [data-row]').filter({ has: page.getByRole('heading', { name: 'Android notifications', exact: true }) })).toContainText('Not set up');
  await expect(page.getByText('Retired phone', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Paired companion devices' }).getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Pair companion device', exact: true }).click();
  await expect(page.getByRole('img', { name: 'One-time pairing QR code for Android' })).toBeVisible();
  await expect(page.getByText('or copy it into the KDE Plasma widget', { exact: false })).toBeVisible();
  expect(paired).toBe(1);
  await page.screenshot({ path: 'test-results/companion-pairing.png' });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Revoke Pixel test', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Revoke Pixel test?' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Revoke Pixel test', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Revoke Pixel test', exact: true }).click();
  await page.getByRole('button', { name: 'Revoke device', exact: true }).click();
  await expect(page.getByText('Pixel test', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Retired phone', { exact: true })).toHaveCount(0);
  await expect(page.getByText('No paired devices', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revoke Pixel test', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('No paired devices', { exact: true })).toBeVisible();
  await expect(page.getByText('Retired phone', { exact: true })).toHaveCount(0);
  expect(devices).toHaveLength(2);
});
