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
    if (url.pathname.endsWith('/content')) urls.push('content');
    if (url.pathname.endsWith('/events')) return json({ events: [] });
    if (url.pathname === '/admin/transfers') {
      urls.push(url.search);
      const live = [row({ id: 'f1', ttl_clamped: true, requested_ttl_seconds: 259200 }), row({ id: 'f2', name: 'upload.bin', status: 'uploading', expected_size_bytes: 2097152 })];
      return json({ transfers: url.searchParams.get('include_retired') === '1' ? [...live, row({ id: 'f3', name: 'old.log', status: 'deleted', download_count: 3 })] : live });
    }
    return json({});
  });
  return urls;
}

test('upload rows say why they cannot be used, a shortened deadline is said in words, and All brings back the trail', async ({ page }) => {
  const urls = await fixture(page);
  await page.goto('/admin/transfers');
  await expect(page.getByRole('cell', { name: /^build\.tar/ })).toBeVisible();
  await expect(page.getByRole('cell', { name: /^old\.log/ })).toHaveCount(0);

  // The reason is part of the name and the button stays reachable, so it is not only a faded icon.
  const row = page.getByRole('row', { name: /upload\.bin/ });
  await expect(row).toContainText('Uploading');
  await expect(row).toContainText('1 of 2 MiB');
  const blocked = row.getByRole('button', { name: 'Download upload.bin: Still uploading; download when it is complete' });
  await expect(blocked).toHaveAttribute('aria-disabled', 'true');
  await blocked.focus();
  await page.keyboard.press('Enter');
  expect(urls.some((search) => search.includes('content'))).toBe(false);
  await expect(page.getByRole('button', { name: 'Download build.tar', exact: true })).not.toHaveAttribute('aria-disabled', 'true');

  await page.getByRole('button', { name: 'build.tar', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'build.tar' })).toContainText('1 day, asked for 3 days');
  await expect(page.getByText('clamped', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page.getByRole('cell', { name: /^old\.log/ })).toBeVisible();
  expect(urls.some((search) => search.includes('include_retired=1'))).toBe(true);
  // The view is part of the address, so a link or a reload shows the same files.
  await expect(page).toHaveURL(/show=all/);
  await page.reload();
  await expect(page.getByRole('cell', { name: /^old\.log/ })).toBeVisible();
  // A phone has no column for it, so the row says it, once somebody fetched the file.
  await page.setViewportSize({ width: 390, height: 844 });
  const phone = page.getByRole('list', { name: 'Shared files' }).getByRole('listitem');
  await expect(phone.filter({ hasText: 'old.log' })).toContainText('Fetched 3×');
  await expect(phone.filter({ hasText: 'build.tar' })).not.toContainText('Fetched');
});

test('a limit is edited in words of its own, refuses an impossible value and saves only itself', async ({ page }) => {
  const limits: unknown[] = [];
  await fixture(page);
  await page.route('**/admin/transfers/limits', (route) => { limits.push(route.request().postDataJSON()); return route.fulfill({ json: { enabled: true, updated_at: stamp, used_bytes: 0, live_count: 2, default_ttl_seconds: 7200, max_ttl_seconds: 86400, max_file_bytes: 0, quota_bytes: 0 } }); });
  await page.goto('/admin/transfers#transfer-limits');
  const sheet = page.getByRole('dialog', { name: 'Shared files options' });
  await expect(sheet.getByText('No limit')).toHaveCount(2);
  await sheet.getByRole('button', { name: 'Usual time', exact: true }).click();
  const amount = sheet.getByRole('spinbutton', { name: 'Files stay', exact: true });
  await expect(amount).toHaveValue('1');
  await amount.fill('30');
  await expect(sheet.getByText('Longer than the longest time (1 day).')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await amount.fill('');
  await expect(sheet.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await amount.fill('2');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => limits).toEqual([{ default_ttl_seconds: 7200 }]);
});

test('an outage is said once, and Retry brings back the files and their pool', async ({ page }) => {
  await fixture(page);
  let down = true;
  await page.route(/\/admin\/transfers(\/state)?(\?|$)/, (route) => (down && route.request().headers().accept?.includes('application/json') ? route.fulfill({ status: 503, json: { message: 'Database unavailable' } }) : route.fallback()));
  await page.goto('/admin/transfers');
  await expect(page.getByRole('alert')).toHaveText(/^\s*Could not load shared files: Database unavailable\s*Retry\s*$/);
  // Nothing known is not "nothing there": no count, no empty list.
  await expect(page.getByText('No shared files')).toHaveCount(0);
  await expect(page.getByText('2 files')).toHaveCount(0);
  down = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'build.tar', exact: true })).toBeVisible();
  await expect(page.getByText('2 files', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a download that fails says so at its file, and Try again fetches it once more', async ({ page }) => {
  await fixture(page);
  let tries = 0;
  await page.route('**/admin/transfers/f1/content', (route) => (++tries < 3
    ? route.fulfill({ status: 500, json: { message: 'The file is not readable' } })
    : route.fulfill({ body: 'bytes', headers: { 'content-type': 'application/octet-stream' } })));
  await page.goto('/admin/transfers');
  await page.getByRole('button', { name: 'Download build.tar' }).click();
  const line = page.getByRole('row', { name: /build\.tar/ });
  await expect(line.getByRole('alert')).toContainText('Could not download: The file is not readable');
  await expect(page.getByRole('alert')).toHaveCount(1);
  // The open file repeats the reason beside its own button.
  await page.getByRole('button', { name: 'build.tar', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'build.tar' });
  await sheet.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(sheet.getByRole('alert')).toContainText('Could not download: The file is not readable');
  await page.keyboard.press('Escape');
  await line.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(tries).toBe(3);
});

test('an empty pool has nothing to search, says how a file gets there and leads to the files that are gone', async ({ page }) => {
  await fixture(page);
  await page.route(/\/admin\/transfers(\?|$)/, (route) => (route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { transfers: route.request().url().includes('include_retired=1') ? [row({ id: 'f3', name: 'old.log', status: 'expired' })] : [] } })
    : route.fallback()));
  await page.goto('/admin/transfers');
  await expect(page.getByText('No shared files', { exact: true })).toBeVisible();
  await expect(page.getByRole('search')).toHaveCount(0);
  await expect(page.getByText('cxx transfer put FILE --ttl-seconds 3600', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy command', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show expired and deleted files' }).click();
  await expect(page.getByRole('button', { name: 'old.log', exact: true })).toBeVisible();
  // With a file in the list nobody has to be told.
  await expect(page.getByText('cxx transfer put', { exact: false })).toHaveCount(0);
  // Narrowed to everything, the list keeps the row that says so.
  await expect(page.getByRole('search')).toBeVisible();
});
