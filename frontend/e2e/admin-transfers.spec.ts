import { expect, test, type Page } from '@playwright/test';
const stamp = '2026-10-09T09:00:00Z';
const row = (over: Record<string, unknown>) => ({
  id: 'f1', name: 'build.tar', description: null, mime_type: 'application/x-tar', size_bytes: 1048576, expected_size_bytes: null, content_sha256: null,
  status: 'live', source_host_id: 1, uploaded_by: 'Beate', uploaded_from: null, requested_ttl_seconds: 86400, ttl_clamped: false, download_count: 0,
  expires_at: '2026-10-10T09:00:00Z', sealed_at: stamp, created_at: stamp, updated_at: stamp, ...over,
});
async function fixture(page: Page) {
  const urls: string[] = [];
  await page.route('**/admin/**', (route) => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const url = new URL(req.url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.pathname === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['owner'] }, capabilities: ['admin.read', 'transfers.read', 'transfers.manage', 'transfers.download'] });
    if (url.pathname === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: stamp, dismissed_at: null } });
    if (url.pathname === '/admin/ws/info') return json({ enabled: false });
    if (url.pathname === '/admin/transfers/state') return json({ enabled: true, updated_at: stamp, used_bytes: 0, live_count: 2, default_ttl_seconds: 3600, max_ttl_seconds: 86400, max_file_bytes: 0, quota_bytes: 0 });
    if (url.pathname === '/admin/transfers') {
      urls.push(url.search);
      const live = [row({ id: 'f1', ttl_clamped: true, requested_ttl_seconds: 259200 }), row({ id: 'f2', name: 'upload.bin', status: 'uploading', expected_size_bytes: 2097152 })];
      return json({ transfers: url.searchParams.get('include_retired') === '1' ? [...live, row({ id: 'f3', name: 'old.log', status: 'deleted' })] : live });
    }
    return json({});
  });
  return urls;
}

test('a shortened deadline is a caption, upload rows say why they cannot be used, and All brings back the trail', async ({ page }) => {
  const urls = await fixture(page);
  await page.goto('/admin/transfers');
  await expect(page.getByRole('cell', { name: /^build\.tar/ })).toBeVisible();
  await expect(page.getByText('shortened from 3 d')).toBeVisible();
  await expect(page.getByText('clamped',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('cell', { name: /^old\.log/ })).toHaveCount(0);

  await page.getByRole('button', { name: 'Actions for upload.bin' }).click();
  await expect(page.getByRole('menuitem', { name: 'Download' })).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('menuitem', { name: 'Download' })).toHaveAttribute('title', 'Still uploading; download when it is complete');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page.getByRole('cell', { name: /^old\.log/ })).toBeVisible();
  expect(urls.some((search) => search.includes('include_retired=1'))).toBe(true);
});
