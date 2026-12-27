import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { answerDraft, installFixtures, LEAVE } from './admin-fixtures';

test('account mutations keep errors and safe drafts beside the task', async ({ page }) => {
  await installFixtures(page);
  let fail = true;
  await page.route('**/admin/auth/password/change', route => route.fulfill({
    status: fail ? 400 : 200,
    json: fail ? { status: 'error', message: 'Current password is incorrect' } : { status: 'ok', data: {} },
  }));
  await page.goto('/admin/account#security');
  await page.getByRole('button', { name: 'Password', exact: true }).click();
  await expect(page.getByTestId('password-change-scope')).toHaveText('Your other sessions, paired phones and connected apps are then signed out.');
  await page.getByLabel('Current password', { exact: true }).fill('old-password');
  await page.getByLabel('New password', { exact: true }).fill('New-password-123');
  await page.getByLabel('Confirm new password', { exact: true }).fill('New-password-123');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByText('Current password is incorrect', { exact: true })).toBeVisible();
  await expect(page.getByLabel('New password', { exact: true })).toHaveValue('New-password-123');
  fail = false;
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Password changed' })).toBeVisible();
  await expect(page.getByLabel('New password', { exact: true })).toHaveValue('');

  await page.route('**/admin/theme', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 503, json: { status: 'error', message: 'Appearance storage unavailable' } })
    : route.fallback());
  await page.getByRole('radio', { name: 'Dark', exact: true }).click();
  const failure = page.locator('#appearance').getByRole('alert');
  await expect(failure).toContainText('Appearance storage unavailable');
  await expect(failure).toContainText('Only this device shows it.');
  await expect(page.locator('html')).toHaveClass(/dark/);
});

test('choosing a theme by keyboard keeps its place while the choice is saved, and the last choice is saved last', async ({ page }) => {
  const saved: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await installFixtures(page, path => path === '/admin/theme' ? { theme: 'light' } : undefined);
  await page.route('**/admin/theme', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    saved.push(route.request().postDataJSON().theme);
    if (saved.length === 1) await held;
    return route.fulfill({ json: { status: 'ok', data: {} } });
  });
  await page.goto('/admin/account#appearance');
  const option = (name: string) => page.getByRole('radio', { name, exact: true });
  await expect(option('Light')).toBeChecked();
  await option('Light').focus();
  await page.keyboard.press('ArrowRight');
  await expect(option('Dark')).toBeChecked();
  await expect.poll(() => saved).toEqual(['dark']);
  // The first save still runs: the focus stays on the choice and the next arrow key works all the same.
  await expect(option('Dark')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(option('System')).toBeFocused();
  await expect(option('System')).toBeChecked();
  expect(saved).toEqual(['dark']);
  release();
  await expect.poll(() => saved).toEqual(['dark', 'auto']);
  await expect(page.locator('#appearance').getByRole('status')).toHaveText('Appearance saved');
});

test('leaving with a half-typed password asks first, closing its row does not', async ({ page }) => {
  await installFixtures(page);
  await page.goto('/admin/account#password');
  await page.getByLabel('Current password', { exact: true }).fill('half');
  await page.getByRole('button', { name: 'Password', exact: true }).click();
  await expect(page.getByLabel('Current password', { exact: true })).toHaveCount(0);
  await expect(page.locator('#password').getByText('Unsaved changes')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('link', { name: 'Overview', exact: true }).first().click();
  await answerDraft(page, LEAVE, 'Keep editing');
  await expect(page).toHaveURL(/\/admin\/account#password$/);
  await page.getByRole('button', { name: 'Password', exact: true }).click();
  await expect(page.getByLabel('Current password', { exact: true })).toHaveValue('half');
});

test('devices distinguish empty, failed loading and failed actions', async ({ page }) => {
  await installFixtures(page);
  await page.route('**/admin/companion/devices', route => route.fulfill({ json: { devices: [], push_configured: true } }));
  await page.goto('/admin/account#devices');
  await expect(page.getByText('No paired devices', { exact: true })).toBeVisible();
  await page.route('**/admin/companion/pairings', route => route.fulfill({ status: 503, json: { status: 'error', message: 'Pairing unavailable' } }));
  await page.getByRole('button', { name: 'Pair companion device', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Pairing unavailable' })).toBeVisible();
  await page.route('**/admin/companion/devices', route => route.fulfill({ status: 503, json: { status: 'error', message: 'Device list unavailable' } }));
  await page.reload();
  await expect(page.getByText('Could not load your devices: Device list unavailable', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('No paired devices', { exact: true })).not.toBeVisible();
});

test('an answer without its list fails in its own section and leaves the rest of the page standing', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await installFixtures(page, path => path === '/admin/companion/devices' ? {} : undefined);
  await page.goto('/admin/account');
  await expect(page.locator('#devices').getByRole('alert')).toContainText('The server\'s answer for companion devices is missing', { timeout: 15000 });
  await expect(page.getByRole('heading', { name: 'My account', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Password', exact: true })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'Theme' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('expired pairing codes disappear and cannot be copied', async ({ page }) => {
  await installFixtures(page);
  await page.route('**/admin/companion/pairings', route => route.fulfill({ json: { qr: 'test-only-expired-pairing', expires_at: new Date(Date.now() - 1000).toISOString() } }));
  await page.goto('/admin/account#devices');
  await page.getByRole('button', { name: 'Pair companion device', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Pair a companion device' });
  await expect(dialog.getByText('Code expired', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('img')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy pairing code' })).toBeDisabled();
});

for (const theme of ['light', 'dark', 'system'] as const) {
  test(`personal account sections reflow and remain accessible in ${theme}`, async ({ page }, testInfo) => {
    test.setTimeout(120000);
    await installFixtures(page, path => {
      if (path === '/admin/theme') return { theme: theme === 'system' ? 'auto' : theme };
      if (path === '/admin/companion/devices') return { push_configured: false, devices: [
        { id: 'phone', name: 'Personal Android phone with a deliberately long device name', created_at: '2026-10-25T12:00:00Z', last_seen_at: '2026-10-26T06:00:00Z', revoked_at: null },
        { id: 'old', name: 'Previous tablet', created_at: '2026-10-20T12:00:00Z', last_seen_at: null, revoked_at: '2026-10-25T12:00:00Z' },
      ] };
      return undefined;
    });
    await page.emulateMedia({ colorScheme: theme === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' });
    await page.addInitScript(value => localStorage.setItem('codex.theme', value), theme);
    await page.goto('/admin/account');
    // Everything that opens in place is open: the widest and longest the page gets.
    for (const row of ['Operator laptop', 'Password']) await page.getByRole('button', { name: row, exact: true }).click();
    await expect(page.getByLabel('Current password', { exact: true })).toBeVisible();
    for (const width of [320, 390, 768, 1440, 1920]) {
      await page.setViewportSize({ width, height: width === 768 ? 1024 : width >= 1440 ? 900 : 844 });
      for (const [id, name] of [['security', 'Sign-in'], ['appearance', 'Appearance'], ['devices', 'Companion devices']]) {
        await expect(page.locator(`#${id}`).getByRole('heading', { name, exact: true })).toBeVisible();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.locator('main').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      if (width === 320) {
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
        expect(results.violations).toEqual([]);
      }
      if ((width === 1440 && theme === 'light') || (width === 390 && theme === 'dark')) {
        await page.screenshot({ path: testInfo.outputPath(`account-${theme}-${width}.png`), fullPage: true });
      }
    }
  });
}

test('passkey rename drafts survive closing the row and report failures; removal stays scoped', async ({ page }) => {
  let name = 'Operator laptop';
  let removed = false;
  let fail = true;
  await installFixtures(page, path => path === '/admin/passkeys' ? { passkeys: removed ? [] : [{ id: 1, name, created_at: '2026-10-25T12:00:00Z', last_used_at: null }] } : undefined);
  await page.route('**/admin/passkeys/1/name', route => {
    if (fail) return route.fulfill({ status: 503, json: { status: 'error', message: 'Rename unavailable' } });
    name = route.request().postDataJSON().name;
    return route.fulfill({ json: {} });
  });
  await page.route('**/admin/passkeys/1', route => { removed = true; return route.fulfill({ json: {} }); });
  await page.goto('/admin/account#security');
  const row = page.getByRole('button', { name: 'Operator laptop', exact: true });
  const field = page.getByRole('textbox', { name: 'Name', exact: true });
  await row.click();
  await field.fill('My security key');
  // Another section, and the closed row: what was typed stays.
  await page.goto('/admin/account#devices');
  await page.goto('/admin/account#security');
  await expect(field).toHaveValue('My security key');
  await row.click();
  await expect(field).toHaveCount(0);
  await expect(page.locator('#passkey-1').getByText('Unsaved changes')).toBeVisible();
  await row.click();
  await expect(field).toHaveValue('My security key');
  const form = page.getByRole('form', { name: 'Rename Operator laptop' });
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByRole('alert').filter({ hasText: 'Rename unavailable' })).toBeVisible();
  fail = false;
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'My security key', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Remove My security key', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove My security key?' });
  await expect(dialog).toContainText('This cannot be undone.');
  await dialog.getByRole('button', { name: 'Remove passkey', exact: true }).click();
  await expect(page.getByText('None yet.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'My security key', exact: true })).toHaveCount(0);
});

test('a new passkey is named in its own row, and a cancelled prompt is no failure', async ({ page }) => {
  let passkeys: { id: number; name: string; created_at: string; last_used_at: string | null }[] = [];
  await installFixtures(page, path => path === '/admin/passkeys' ? { passkeys } : undefined);
  await page.route('**/admin/auth/passkey/register/options', route => route.fulfill({ json: { status: 'ok', data: { challenge: 'dGVzdA', rp: { name: 'Console' }, user: { id: 'dXNlcg', name: 'operator', displayName: 'Operator' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } } }));
  await page.route('**/admin/auth/passkey/register', route => {
    passkeys = [{ id: 7, name: '', created_at: new Date().toISOString(), last_used_at: null }];
    return route.fulfill({ json: { status: 'ok', data: { passkey: passkeys[0] } } });
  });
  // The browser's own dialog: closed the first time, answered the second time.
  await page.addInitScript(() => {
    let prompts = 0;
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    navigator.credentials.create = () => ++prompts === 1
      ? Promise.reject(new DOMException('Not allowed', 'NotAllowedError'))
      : Promise.resolve({ id: 'AQID', rawId: bytes, type: 'public-key', authenticatorAttachment: 'platform', getClientExtensionResults: () => ({}), response: { attestationObject: bytes, clientDataJSON: bytes } } as unknown as Credential);
  });
  await page.goto('/admin/account#security');
  const add = page.getByRole('button', { name: 'Add passkey', exact: true });
  await add.click();
  await expect(page.getByText('Cancelled. No passkey was added.')).toBeVisible();
  await expect(page.locator('#security').getByRole('alert')).toHaveCount(0);
  await add.click();
  await expect(page.getByText('Passkey added. Password sign-in is now off.')).toBeVisible();
  await expect(page.getByTestId('password-off-note')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
});

test('failed device revocation preserves the device and a visible failure', async ({ page }) => {
  await installFixtures(page, path => path === '/admin/companion/devices' ? { push_configured: true, devices: [
    { id: 'phone', name: 'Personal phone', created_at: '2026-10-25T12:00:00Z', last_seen_at: null, revoked_at: null },
    { id: 'widget', name: 'Desk widget', created_at: '2026-10-25T12:00:00Z', last_seen_at: null, revoked_at: null },
  ] } : undefined);
  await page.route('**/admin/companion/devices/phone', route => route.fulfill({ status: 503, json: { status: 'error', message: 'Could not confirm revocation' } }));
  await page.goto('/admin/account#devices');
  const rows = page.getByRole('list', { name: 'Paired companion devices' }).getByRole('listitem');
  const phone = rows.filter({ hasText: 'Personal phone' });
  await expect(phone.getByText('Never connected', { exact: true }).filter({ visible: true })).toBeVisible();
  await page.getByRole('button', { name: 'Revoke Personal phone', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Revoke device', exact: true }).click();
  await expect(phone.getByRole('alert')).toContainText('Could not confirm revocation');
  await expect(phone.getByRole('alert')).toContainText('It may still have access.');
  await expect(rows.filter({ hasText: 'Desk widget' }).getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Revoke Personal phone', exact: true })).toBeVisible();
  await expect(page.getByText('Paired', { exact: true })).toHaveCount(0);
});

test('passkeys come first and say that they turn password sign-in off (D-4)', async ({ page }) => {
  let passkeys = [{ id: 1, name: 'Operator laptop', created_at: '2026-07-30T08:00:00Z', last_used_at: null }];
  await installFixtures(page, (path) => (path === '/admin/passkeys' ? { passkeys } : undefined));
  await page.goto('/admin/account#security');
  const security = page.locator('#security');
  const passkeysHeading = security.getByRole('heading', { name: 'Passkeys', level: 3 });
  const password = security.getByRole('button', { name: 'Password', exact: true });
  await expect(passkeysHeading).toBeVisible();
  const [keysTop, passwordTop] = [(await passkeysHeading.boundingBox())!.y, (await password.boundingBox())!.y];
  expect(keysTop).toBeLessThan(passwordTop);
  const note = page.getByTestId('password-off-note');
  await expect(note).toHaveText('Works again once you have no passkey.');
  await expect(security.getByText('Off', { exact: true })).toBeVisible();
  // The form stays: the password is needed again after the last passkey goes.
  await password.click();
  await expect(page.getByLabel('Current password', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Remove Operator laptop', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove Operator laptop?' });
  await expect(confirm).toContainText('It is your last passkey, so you will sign in with your password again.');
  await page.route('**/admin/passkeys/1', route => { passkeys = []; return route.fulfill({ json: { status: 'ok', data: {} } }); });
  await confirm.getByRole('button', { name: 'Remove passkey' }).click();
  await expect(page.getByText('None yet.', { exact: false })).toBeVisible();
  await expect(note).toHaveCount(0);
});
