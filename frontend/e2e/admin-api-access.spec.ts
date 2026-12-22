import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { CAPABILITIES } from '../src/lib/auth/capabilities';
import { PROVIDER_KEYS_FIXTURE } from './admin-fixtures';

const key = `sk-cdx-${'0123456789abcdef'.repeat(4)}`;
const surfaces = [
  { surface: 'openai', label: 'OpenAI-compatible', base_path: '/v1', wire: 'openai', backend: 'grok', identity_backend: 'codex', disabled: false, key_count: 0 },
  { surface: 'anthropic', label: 'Anthropic-compatible', base_path: '/anthropic/v1', wire: 'anthropic', backend: 'claude', identity_backend: 'claude', disabled: false, key_count: 0 },
  { surface: 'grok', label: 'Grok (OpenAI-compatible)', base_path: '/grok/v1', wire: 'openai', backend: 'grok', identity_backend: 'grok', disabled: false, key_count: 0 },
  { surface: 'kimi', label: 'Kimi Code (OpenAI-compatible)', base_path: '/kimi/v1', wire: 'openai', backend: 'kimi', identity_backend: 'kimi', disabled: true, key_count: 0 },
];
const BACKENDS = [{ engine: 'codex', label: 'Codex' }, { engine: 'claude', label: 'Claude' }, { engine: 'grok', label: 'Grok' }, { engine: 'kimi', label: 'Kimi Code' }];
const PROVIDER = { openai: ['openai', 'OpenAI', 'codex'], anthropic: ['anthropic', 'Anthropic', 'claude'], grok: ['xai', 'xAI', 'grok'], kimi: ['moonshot', 'Moonshot AI', 'kimi'] } as const;
type SourceOptions = {
  /** Serve the source fields; without them the rows look like an older server's. */
  sources?: Partial<Record<keyof typeof PROVIDER, 'emulated' | 'upstream'>>;
  /** APIs whose provider answer falls back to the subscription. */
  fallbacks?: Partial<Record<keyof typeof PROVIDER, 'emulated'>>;
  /** Keys the list starts with, by key namespace. */
  keys?: Partial<Record<'openai' | 'claude' | 'grok' | 'kimi', Array<Record<string, unknown>>>>;
  patchError?: { status: number; code: string; message: string };
  usable?: Partial<Record<keyof typeof PROVIDER, number>>;
  sourceError?: { status: number; code: string; message: string };
  capabilities?: readonly string[];
};
async function fixture(page: Page, options: { disabledEngine?: string; failSettings?: boolean; failCreate?: boolean; hold?: boolean; longUrl?: boolean; delayedSurfaces?: boolean } & SourceOptions = {}) {
  const writes: Array<{ path: string; body: Record<string, unknown>; method?: string }> = [];
  const sources = options.sources ? { openai: 'emulated', anthropic: 'emulated', grok: 'emulated', kimi: 'emulated', ...options.sources } as Record<string, string> : null;
  const fallbacks: Record<string, string | null> = { ...options.fallbacks };
  const backendOf: Record<string, string> = {};
  const pins: Record<string, number | null> = {};
  const keyLists: Record<string, Array<Record<string, unknown>>> = Object.fromEntries(Object.entries(options.keys ?? {}).map(([ns, rows]) => [ns, rows.map(row => ({ ...row }))]));
  const withSource = (row: (typeof surfaces)[number]) => {
    if (!sources) return row;
    const [provider, provider_label, provider_engine] = PROVIDER[row.surface as keyof typeof PROVIDER];
    const usable = options.usable?.[row.surface as keyof typeof PROVIDER] ?? 0;
    const source = sources[row.surface];
    return {
      ...row, backend: backendOf[row.surface] ?? row.backend, source, fallback: source === 'upstream' ? fallbacks[row.surface] ?? null : null,
      provider_key_id: source === 'upstream' ? pins[row.surface] ?? null : null, provider, provider_engine, provider_label, provider_keys: { active: usable, usable },
    };
  };
  let release: (() => void) | undefined;
  let record: Record<string, unknown> | undefined;
  let recordPath = '';
  await page.route('**/admin/**', async route => {
    const req = route.request();
    if (req.resourceType() === 'document' || !req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['owner'] }, capabilities: [...(options.capabilities ?? CAPABILITIES)] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-10-15T00:00:00Z' } });
    if (path === '/admin/ws/info') return json({ enabled: false });
    if (path === '/admin/api/surfaces') {
      if (options.delayedSurfaces) await new Promise(resolve => setTimeout(resolve, 150));
      if (options.failSettings) return json({ message: 'Connection settings unavailable' }, 503);
      return json({ surfaces: surfaces.map(withSource).map(row => options.longUrl ? { ...row, base_path: `${'/long-proxy-prefix'.repeat(8)}${row.base_path}` } : row), backends: BACKENDS });
    }
    const backendMatch = /^\/admin\/api\/surfaces\/(\w+)$/.exec(path);
    if (backendMatch && req.method() === 'POST') {
      const body = req.postDataJSON(); writes.push({ path, body });
      if (body.backend) backendOf[backendMatch[1]] = body.backend;
      return json(withSource(surfaces.find(row => row.surface === backendMatch[1])!));
    }
    const sourceMatch = /^\/admin\/api\/surfaces\/(\w+)\/source$/.exec(path);
    if (sourceMatch && req.method() === 'POST') {
      const body = req.postDataJSON(); writes.push({ path, body });
      if (options.sourceError) return json({ status: 'error', ...options.sourceError }, options.sourceError.status);
      if (sources) {
        sources[sourceMatch[1]] = body.source;
        fallbacks[sourceMatch[1]] = body.fallback ?? null;
        pins[sourceMatch[1]] = body.source === 'upstream' ? (body.provider_key_id !== undefined ? body.provider_key_id : pins[sourceMatch[1]] ?? null) : null;
      }
      return json(withSource(surfaces.find(row => row.surface === sourceMatch[1])!));
    }
    if (path === '/admin/engines/state') return json({ engines: ['codex', 'claude', 'grok', 'kimi'].map(engine => ({ engine, label: engine === 'codex' ? 'Codex' : engine === 'claude' ? 'Claude' : engine === 'grok' ? 'Grok' : 'Kimi Code', enabled: options.disabledEngine !== engine })) });
    if (path === '/admin/api/state') return json({ disabled: false });
    if (path === '/admin/provider-keys') return json(PROVIDER_KEYS_FIXTURE);
    const keyMatch = /^\/admin\/(openai|claude|grok|kimi)\/keys\/(\d+)$/.exec(path);
    if (keyMatch && req.method() === 'PATCH') {
      const body = req.postDataJSON(); writes.push({ method: 'PATCH', path, body });
      if (options.patchError) return json({ status: 'error', ...options.patchError }, options.patchError.status);
      const found = (keyLists[keyMatch[1]] ?? []).find(row => row.id === Number(keyMatch[2]));
      if (!found) return json({ status: 'error', code: 'not_found', message: 'API key not found' }, 404);
      Object.assign(found, body);
      return json(found);
    }
    if (/\/admin\/(openai|claude|grok|kimi)\/keys$/.test(path)) {
      // The key list merges the four endpoints, so each one answers only for its own keys.
      const ns = path.split('/')[2];
      if (req.method() === 'GET') return json([...(keyLists[ns] ?? []), ...(record && recordPath === path ? [record] : [])]);
      const body = req.postDataJSON(); writes.push({ path, body });
      if (options.hold) await new Promise<void>(resolve => { release = resolve; });
      if (options.failCreate) return json({ message: 'Engine is disabled fleet-wide', code: 'engine_disabled' }, 409);
      recordPath = path;
      record = { id: 42, ...body, is_active: true, key_prefix: key.slice(0, 16), use_count: 0, created_at: '2026-10-15T00:00:00Z' };
      return json({ key, record });
    }
    return json({});
  });
  return { writes, release: () => release?.() };
}

async function chooseEngine(page: Page, label = 'Claude') {
  await page.getByRole('dialog').getByRole('combobox', { name: 'Engine', exact: true }).click();
  await page.getByRole('option', { name: label, exact: true }).click();
}
async function assertNoOverflow(page: Page) {
  expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

for (const format of ['openai', 'claude', 'grok', 'kimi']) {
  test(`${format}: can pin an engine and copies exact connection values`, async ({ page, context }) => {
    const { writes } = await fixture(page, { delayedSurfaces: true });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/admin/api-keys?dialog=new&engine=${format}`);
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill('CI runner');
    // The engine is optional (D-26): the key can be created as it is, and then follows the API.
    await expect(dialog.getByRole('combobox', { name: 'Engine', exact: true })).toContainText('API default');
    await expect(dialog.getByRole('button', { name: 'Create key', exact: true })).toBeEnabled();
    await chooseEngine(page);
    await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
    expect(writes).toEqual([{ path: `/admin/${format}/keys`, body: { name: 'CI runner', expires_at: null, backend_engine: 'claude' } }]);
    await assertNoOverflow(page);
    expect(await dialog.evaluate(el => [...el.querySelectorAll('*')].every(child => child.scrollHeight <= child.clientHeight + 1 || getComputedStyle(child).overflowY !== 'auto'))).toBe(true);
    await page.screenshot({ path: `test-results/api-access-${format}-created-desktop.png` });
    const baseUrl = `${new URL(page.url()).origin}${format === 'openai' ? '/v1' : format === 'claude' ? '/anthropic/v1' : format === 'grok' ? '/grok/v1' : '/kimi/v1'}`;
    const urls = {
      'Base URL': baseUrl, 'Models URL': `${baseUrl}/models`, 'Responses URL': `${baseUrl}/responses`,
      ...(format === 'claude' ? { 'Messages URL': `${baseUrl}/messages`, 'Completions URL': `${baseUrl}/complete` }
        : { 'Chat completions URL': `${baseUrl}/chat/completions`, 'Completions URL': `${baseUrl}/completions` }),
    };
    for (const [label, value] of Object.entries({ key, ...urls })) {
      await dialog.getByRole('button', { name: `Copy ${label}`, exact: true }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(value);
    }
    await dialog.getByText('Try a request with curl', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Copy curl example', exact: true }).click();
    const example = await page.evaluate(() => navigator.clipboard.readText());
    expect(example).toContain(format === 'claude' ? `x-api-key: ${key}` : `Authorization: Bearer ${key}`);
    expect(example).toContain(format === 'claude' ? `${baseUrl}/messages` : `${baseUrl}/chat/completions`);
    expect(example).toContain('MODEL_ID_FROM_MODELS_URL');
    if (format === 'claude') expect(example).toContain('anthropic-version: 2023-06-01');
    await assertNoOverflow(page);
    const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(axe.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(backendMenu(page, 'key CI runner')).toHaveText('Claude subscription');
    await expect(page.getByRole('row').filter({ hasText: 'CI runner' })).toContainText('Engine pinned');
  });
}

test('a key without an engine follows the API: nothing is sent and nothing reads pinned (D-26)', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/api-keys?dialog=new&engine=claude');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Follows the API');
  await expect(dialog).toContainText("Follows the API's engine, also when it changes later.");
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  expect(writes).toEqual([{ path: '/admin/claude/keys', body: { name: 'Follows the API', expires_at: null } }]);
  await expect(dialog.getByRole('region', { name: 'Key details' })).toContainText('API default');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: 'Follows the API' });
  await expect(row).not.toContainText(/pinned/i);
});

test('mobile wraps long keys and URLs and keeps actions available', async ({ page }) => {
  await fixture(page, { longUrl: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await assertNoOverflow(page);
  await chooseEngine(page, 'Codex');
  await dialog.getByLabel('Name', { exact: true }).fill('Mobile connection');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  await assertNoOverflow(page);
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeInViewport();
  await dialog.getByRole('button', { name: 'Copy Responses URL', exact: true }).scrollIntoViewIfNeeded();
  await assertNoOverflow(page);
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeInViewport();
  await page.screenshot({ path: 'test-results/api-access-created-mobile.png' });
});

test('creation failures preserve the draft and disabled engines are not offered', async ({ page }) => {
  const { writes } = await fixture(page, { disabledEngine: 'grok', failCreate: true });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Engine', exact: true }).click();
  await expect(page.getByRole('option', { name: 'Claude', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: /^Grok/ })).toHaveCount(0);
  await page.getByRole('option', { name: 'Claude', exact: true }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Keep my draft');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Failed to create key');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Keep my draft');
  expect(writes).toHaveLength(1);
});

test('in-flight creation blocks dismissal and duplicate submission', async ({ page }) => {
  const state = await fixture(page, { hold: true });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await chooseEngine(page);
  await dialog.getByLabel('Name', { exact: true }).fill('Pending');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Creating…', exact: true })).toBeDisabled();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Pending');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.mouse.click(3, 3);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Creating…', exact: true })).toBeDisabled();
  state.release();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  expect(state.writes).toHaveLength(1);
});

test('settings failures block creation and offer retry', async ({ page }) => {
  await fixture(page, { failSettings: true });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('Could not load connection settings');
  await expect(dialog.getByRole('button', { name: 'Create key', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
});

test('clipboard rejection never reports success', async ({ page }) => {
  await fixture(page);
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('Clipboard denied'); } } }));
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await chooseEngine(page);
  await dialog.getByLabel('Name', { exact: true }).fill('Copy failure');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await dialog.getByRole('button', { name: 'Copy key', exact: true }).click();
  await expect(page.getByText('Copy failed', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy key', exact: true })).toHaveText('Copy key');
});


test('API format and expiration can change without changing the assigned engine', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await chooseEngine(page, 'Codex');
  await dialog.getByRole('combobox', { name: 'API format', exact: true }).click();
  await page.getByRole('option', { name: 'Anthropic-compatible', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: 'Engine', exact: true })).toHaveText('Codex');
  await dialog.getByLabel('Name', { exact: true }).fill('Expiring connection');
  await dialog.getByRole('switch', { name: 'Set an expiration date' }).click();
  await dialog.getByLabel('Expiration date & time', { exact: true }).fill('2099-01-02T12:30');
  const expires = await page.evaluate(() => new Date('2099-01-02T12:30').toISOString());
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  expect(writes).toEqual([{ path: '/admin/claude/keys', body: { name: 'Expiring connection', backend_engine: 'codex', expires_at: expires } }]);
  await expect(dialog.getByRole('region', { name: 'Key details' })).toContainText('Codex');
});

// "Answered by" pins a key's source; "API default" sends none, which the tests above cover.
test('Answered by: a provider API key pin sends no engine and shows where it goes', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?dialog=new&engine=openai');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('combobox', { name: 'Answered by', exact: true })).toHaveText('API default (Subscription)');
  await dialog.getByLabel('Name', { exact: true }).fill('Billed to OpenAI');
  await dialog.getByRole('combobox', { name: 'Answered by', exact: true }).click();
  await page.getByRole('option', { name: 'Provider API key', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: 'Engine', exact: true })).toBeDisabled();
  await expect(dialog).toContainText('Always forwarded to OpenAI with a stored provider key and billed to that account.');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  expect(writes).toEqual([{ path: '/admin/openai/keys', body: { name: 'Billed to OpenAI', source: 'upstream', expires_at: null } }]);
  const details = dialog.getByRole('region', { name: 'Key details' });
  await expect(details).toContainText('OpenAI API key');
  await expect(details).toContainText('Not used');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(backendMenu(page, 'key Billed to OpenAI')).toHaveText('Any OpenAI key');
});

test('Answered by: the fallback pin sends source, fallback and engine', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?dialog=new&engine=openai');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Provider first');
  await dialog.getByRole('combobox', { name: 'Answered by', exact: true }).click();
  await page.getByRole('option', { name: 'Provider API key, then subscription', exact: true }).click();
  await expect(dialog).toContainText('the engine below answers instead and spends subscription quota');
  await chooseEngine(page, 'Claude');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  expect(writes).toEqual([{ path: '/admin/openai/keys', body: { name: 'Provider first', backend_engine: 'claude', source: 'upstream', fallback: 'emulated', expires_at: null } }]);
  await expect(dialog.getByRole('region', { name: 'Key details' })).toContainText('Provider API key, then subscription');
});

test('Answered by: a subscription pin keeps the chosen engine', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { anthropic: 'upstream' }, usable: { anthropic: 1 } });
  await page.goto('/admin/api-keys?dialog=new&engine=claude');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('combobox', { name: 'Answered by', exact: true })).toHaveText('API default (Provider API key)');
  await dialog.getByLabel('Name', { exact: true }).fill('Stays on Claude');
  await dialog.getByRole('combobox', { name: 'Answered by', exact: true }).click();
  await page.getByRole('option', { name: 'Subscription', exact: true }).click();
  await chooseEngine(page, 'Claude');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Key created' })).toBeVisible();
  expect(writes).toEqual([{ path: '/admin/claude/keys', body: { name: 'Stays on Claude', backend_engine: 'claude', source: 'emulated', expires_at: null } }]);
  await expect(dialog.getByRole('region', { name: 'Key details' })).toContainText('Subscription');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(backendMenu(page, 'key Stays on Claude')).toHaveText('Claude subscription');
});

test('the page keeps one tab per job in ?tab= and Back walks the tabs', async ({ page }) => {
  await fixture(page, { sources: {}, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?q=ci');
  const tabs = page.getByRole('tablist', { name: 'API keys sections' });
  await expect(tabs.getByRole('tab')).toHaveText(['Gateway keys', 'Routing', 'OpenAI keys', 'Anthropic keys', 'xAI keys', 'Moonshot AI keys']);
  await expect(tabs.getByRole('tab', { name: 'Gateway keys' })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Routing' }).click();
  await expect(page).toHaveURL(/\/admin\/api-keys\?q=ci&tab=routing$/);
  await expect(page.getByRole('heading', { name: 'Exposed APIs' })).toBeVisible();
  await tabs.getByRole('tab', { name: 'OpenAI keys' }).click();
  await expect(page).toHaveURL(/\?q=ci&tab=openai$/);
  await page.goBack();
  await expect(page).toHaveURL(/\?q=ci&tab=routing$/);
  await expect(tabs.getByRole('tab', { name: 'Routing' })).toHaveAttribute('aria-selected', 'true');
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/api-keys\?q=ci$/);
  await expect(tabs.getByRole('tab', { name: 'Gateway keys' })).toHaveAttribute('aria-selected', 'true');
  // The Configure collapsible is gone; its sections are flat on Routing.
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(0);

  // A hash from an older link picks the tab that holds its section.
  await page.goto('/admin/api-keys#kimi-proxy');
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=routing#kimi-proxy$/);
  await expect(page.locator('#kimi-proxy')).toBeVisible();
  await expect(page.locator('#kimi-proxy details')).toHaveCount(0);
  await page.goto('/admin/api-keys?tab=routing');
  await expect(page.getByRole('heading', { name: 'All API traffic' })).toBeVisible();
});

const backendMenu = (page: Page, target: string) => page.getByRole('button', { name: new RegExp(`^Change backend of ${target.replace(/[/]/g, '\\/')}:`) });
const KEY_ONE = /^Production OpenAI account/;

test('Change backend: an API moves between default, engines and provider keys; only billing asks', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  const menu = backendMenu(page, '/v1');
  const row = page.locator('#exposed-apis').getByRole('row').filter({ has: menu });
  await expect(menu).toHaveText('Grok subscription');
  await menu.click();
  await expect(page.getByRole('menuitemradio', { name: 'Grok', exact: true })).toHaveAttribute('aria-checked', 'true');
  // Default puts the API back on its own engine, at once.
  await page.getByRole('menuitemradio', { name: 'Default (Codex subscription)', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ path: '/admin/api/surfaces/openai', body: { backend: 'codex' } });
  await expect(menu).toHaveText('Default (Codex subscription)');

  // One provider key starts billing, so it asks first and names the key.
  await menu.click();
  await page.getByRole('menuitemradio', { name: KEY_ONE }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: /^Answer \/v1 with OpenAI · Production OpenAI account/ })).toBeVisible();
  await expect(dialog).toContainText('billed to that OpenAI account');
  await expect(dialog).toContainText('is tried first, also ahead of keys with monthly credit left');
  expect(writes).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Switch to provider API key', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes[1]).toEqual({ path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: null, provider_key_id: 1 } });
  await expect(menu).toContainText('OpenAI · Production OpenAI account');
  await expect(row).toContainText('pinned key first');
  await expect(page.getByRole('combobox', { name: 'Backend for /v1', exact: true })).toBeDisabled();

  // Key to key, and the fallback, apply at once.
  await menu.click();
  await page.getByRole('menuitemradio', { name: /^Any OpenAI key/ }).click();
  await expect.poll(() => writes.length).toBe(3);
  expect(writes[2]).toEqual({ path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: null, provider_key_id: null } });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await menu.click();
  await page.getByRole('menuitemradio', { name: 'Use the subscription', exact: true }).click();
  await expect.poll(() => writes.length).toBe(4);
  expect(writes[3]).toEqual({ path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: 'emulated', provider_key_id: null } });
  await expect(menu).toHaveText('Any OpenAI key, then subscription');
  await expect(row).toContainText('Used when the subscription answers');

  // An engine: the engine first (inert while upstream), then the source, so the old engine never answers in between.
  await menu.click();
  await page.getByRole('menuitemradio', { name: 'Claude', exact: true }).click();
  await expect.poll(() => writes.length).toBe(6);
  expect(writes.slice(4)).toEqual([
    { path: '/admin/api/surfaces/openai', body: { backend: 'claude' } },
    { path: '/admin/api/surfaces/openai/source', body: { source: 'emulated', fallback: null, provider_key_id: null } },
  ]);
  await expect(menu).toHaveText('Claude subscription');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // "How routing works" names the menu and the pin.
  const help = page.locator('#exposed-apis details');
  await help.locator('summary').click();
  await expect(help).toContainText('one key that is always tried first');
  await expect(help).not.toContainText(/never fall back|tiers do not apply/i);
});

test('a menu longer than a short window scrolls inside it, so its last choice stays reachable', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'upstream' }, usable: { openai: 10 } });
  const keys = Array.from({ length: 10 }, (_, index) => ({ ...PROVIDER_KEYS_FIXTURE.keys[0], id: index + 1, sort_order: index, label: `Key ${index + 1}` }));
  await page.route('**/admin/provider-keys', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { ...PROVIDER_KEYS_FIXTURE, keys } }) : route.fallback());
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto('/admin/api-keys?tab=routing');
  await backendMenu(page, '/v1').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitemradio')).toHaveCount(18);
  const inWindow = () => menu.evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; });
  await expect.poll(inWindow).toBe(true);
  // With the keyboard and with a pointer.
  await page.keyboard.press('End');
  const last = menu.getByRole('menuitemradio', { name: 'Use the subscription', exact: true });
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Home');
  await expect(last).not.toBeInViewport();
  await menu.hover();
  await page.mouse.wheel(0, 2000);
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await inWindow()).toBe(true);
  await last.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: 'emulated', provider_key_id: null } });
});

test('a popover taller than a short window scrolls inside it', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1280, height: 260 });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'API endpoints', exact: true }).click();
  const popover = page.locator('[data-popover-content]');
  await expect(popover).toBeVisible();
  await expect.poll(() => popover.evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight && el.scrollHeight > el.clientHeight; })).toBe(true);
});

test('Change backend: no usable key blocks a provider answer and a server refusal stays in the dialog', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { grok: 'upstream' }, usable: { openai: 1 }, sourceError: { status: 409, code: 'provider_key_missing', message: 'No usable provider key' } });
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  // Already upstream without a key: the row says so and links to the fix on the provider's own tab.
  const grok = page.locator('#exposed-apis').getByRole('row').filter({ has: backendMenu(page, '/grok/v1') });
  await expect(grok.getByRole('link', { name: 'No usable xAI key' })).toHaveAttribute('href', '/admin/api-keys?tab=xai');

  // Without a usable Anthropic key the provider items cannot be chosen, and the menu says why.
  await backendMenu(page, '/anthropic/v1').click();
  await expect(page.getByRole('menu')).toContainText('No usable Anthropic key is stored yet.');
  await expect(page.getByRole('menuitemradio', { name: /^Any Anthropic key/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  expect(writes).toEqual([]);

  // The count said one key, but it went away before the switch landed.
  await backendMenu(page, '/v1').click();
  await page.getByRole('menuitemradio', { name: /^Any OpenAI key/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Switch to provider API key', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('No usable OpenAI key is stored. Add one under OpenAI keys before answering with a provider API key.');
  await expect(dialog.getByRole('heading', { name: 'Answer /v1 with Any OpenAI key?' })).toBeVisible();
  expect(writes).toEqual([{ path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: null, provider_key_id: null } }]);

  // The link to the fix opens the provider's tab.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await grok.getByRole('link', { name: 'No usable xAI key' }).click();
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=xai$/);
  await expect(page.getByRole('tab', { name: 'xAI keys' })).toHaveAttribute('aria-selected', 'true');
});

test('Change backend: a gateway key switches at once, keeps its fallback and asks only when billing starts', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'upstream' }, fallbacks: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  const menu = backendMenu(page, 'key CI');
  const row = page.getByRole('row').filter({ has: menu });
  await expect(menu).toHaveText('API default (Any OpenAI key, then subscription)');

  // Already a provider answer through the API: no question, and the API's fallback travels along.
  await menu.click();
  await page.getByRole('menuitemradio', { name: KEY_ONE }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ method: 'PATCH', path: '/admin/openai/keys/7', body: { source: 'upstream', fallback: 'emulated', provider_key_id: 1 } });
  await expect(menu).toContainText('OpenAI · Production OpenAI account');
  await expect(row).toContainText('Pinned');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await menu.click();
  await page.getByRole('menuitemradio', { name: 'Claude', exact: true }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1].body).toEqual({ source: 'emulated', fallback: null, backend_engine: 'claude', provider_key_id: null });
  await expect(menu).toHaveText('Claude subscription');

  // From a subscription onto a provider key: billing starts, so it asks.
  await menu.click();
  await page.getByRole('menuitemradio', { name: /^Any OpenAI key/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Answer CI with Any OpenAI key?' })).toBeVisible();
  expect(writes).toHaveLength(2);
  await dialog.getByRole('button', { name: 'Switch to provider API key', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes[2].body).toEqual({ source: 'upstream', fallback: null, provider_key_id: null });

  await menu.click();
  await page.getByRole('menuitemradio', { name: /^API default/ }).click();
  await expect.poll(() => writes.length).toBe(4);
  expect(writes[3].body).toEqual({ source: null, fallback: null, backend_engine: null, provider_key_id: null });
  await expect(menu).toHaveText('API default (Any OpenAI key, then subscription)');
});

test('Change backend: a key whose engine was changed in the dialog shows that engine, and Default clears it', async ({ page }) => {
  const { writes } = await fixture(page, { disabledEngine: 'codex', sources: { openai: 'emulated' }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  const menu = backendMenu(page, 'key CI');
  await expect(menu).toHaveText('API default (Grok subscription)');
  await page.getByRole('button', { name: 'Actions for CI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change routing…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Engine', exact: true }).click();
  await page.getByRole('option', { name: 'Claude', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save routing', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes[0].body).toEqual({ backend_engine: 'claude' });
  await expect(menu).toHaveText('Claude subscription');
  await menu.click();
  await expect(page.getByRole('menuitemradio', { checked: true })).toHaveText(/^Claude/);
  await page.getByRole('menuitemradio', { name: /^API default/ }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1].body).toEqual({ source: null, fallback: null, backend_engine: null, provider_key_id: null });
  await expect(menu).toHaveText('API default (Grok subscription)');
});

test('Routing reflows at 320 px with the Answered by column reachable', async ({ page }) => {
  await fixture(page, { sources: { anthropic: 'upstream', grok: 'upstream' }, fallbacks: { grok: 'emulated' }, usable: { anthropic: 1 } });
  await page.setViewportSize({ width: 320, height: 800 });
  // Without the hash: a linked section is scrolled to again while the page settles, against this test's own scrolling.
  await page.goto('/admin/api-keys?tab=routing');
  const select = backendMenu(page, '/grok/v1');
  await select.scrollIntoViewIfNeeded();
  await expect(select).toBeInViewport();
  await expect(page.locator('#exposed-apis').getByRole('link', { name: 'No usable xAI key' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.locator('#exposed-apis').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const tab of ['Gateway keys', 'OpenAI keys']) {
    await page.getByRole('tab', { name: tab }).click();
    await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

const KEY = { id: 7, name: 'CI', key_prefix: 'sk-cdx-0123', is_active: true, use_count: 0, created_at: '2026-11-01T00:00:00Z', source: null, fallback: null, backend_engine: null };

test('Change routing: edits a key in place and sends only what changed', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  const row = page.getByRole('row').filter({ hasText: 'sk-cdx-0123' });
  await expect(row).toContainText('API default (Grok subscription)');
  await row.getByRole('button', { name: 'Actions for CI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change routing…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Change routing of CI' })).toBeVisible();
  const answer = dialog.getByRole('combobox', { name: 'Answered by', exact: true });
  await expect(answer).toHaveText('API default (Subscription)');
  await expect(dialog.getByRole('button', { name: 'Save routing', exact: true })).toBeDisabled();

  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('CI runner');
  await answer.click();
  await page.getByRole('option', { name: 'Provider API key, then subscription', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText("This key's requests will be billed to your OpenAI account; a fallback spends subscription quota.");
  await expect(dialog).toContainText('Used when the subscription answers.');
  await dialog.getByRole('combobox', { name: 'Engine', exact: true }).click();
  await page.getByRole('option', { name: 'Claude', exact: true }).click();

  // A draft is not dropped by accident.
  page.once('dialog', prompt => prompt.dismiss());
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('CI runner');

  await dialog.getByRole('button', { name: 'Save routing', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ method: 'PATCH', path: '/admin/openai/keys/7', body: { name: 'CI runner', source: 'upstream', fallback: 'emulated', backend_engine: 'claude', provider_key_id: null } }]);
  const renamed = page.getByRole('row').filter({ hasText: 'CI runner' });
  await expect(renamed).toContainText('Any OpenAI key, then subscription');
  await expect(renamed).toContainText('Pinned');
  await expect(renamed).toContainText('Fallback engine: Claude (pinned)');

  // Back to the API default clears both halves of the route together.
  await renamed.getByRole('button', { name: 'Actions for CI runner', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change routing…' }).click();
  await dialog.getByRole('combobox', { name: 'Answered by', exact: true }).click();
  await page.getByRole('option', { name: 'API default (Subscription)', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save routing', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes[1]).toEqual({ method: 'PATCH', path: '/admin/openai/keys/7', body: { source: null, fallback: null } });
});

test('Change routing: a refusal stays in the dialog with the draft', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [KEY] }, patchError: { status: 409, code: 'engine_disabled', message: 'Engine is disabled fleet-wide' } });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Actions for CI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change routing…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Engine', exact: true }).click();
  await page.getByRole('option', { name: 'Claude', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save routing', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Claude is switched off fleet-wide');
  await expect(dialog.getByRole('combobox', { name: 'Engine', exact: true })).toHaveText('Claude');
  expect(writes).toEqual([{ method: 'PATCH', path: '/admin/openai/keys/7', body: { backend_engine: 'claude' } }]);
});

test('Change routing: a provider answer of its own can start with one provider key', async ({ page }) => {
  const upstream = { ...KEY, source: 'upstream' };
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [upstream] } });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Actions for CI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change routing…' }).click();
  const dialog = page.getByRole('dialog');
  const pin = dialog.getByRole('combobox', { name: 'Provider key', exact: true });
  await expect(pin).toHaveText('Any OpenAI key (failover order)');
  await pin.click();
  await page.getByRole('option', { name: /^Production OpenAI account/ }).click();
  await expect(dialog).toContainText('Tried first, also ahead of keys with monthly credit left');
  await dialog.getByRole('button', { name: 'Save routing', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ method: 'PATCH', path: '/admin/openai/keys/7', body: { provider_key_id: 1 } }]);
  await expect(backendMenu(page, 'key CI')).toContainText('OpenAI · Production OpenAI account');
});

test('routing is read-only without keys.manage', async ({ page }) => {
  await fixture(page, { sources: {}, keys: { openai: [KEY] }, capabilities: CAPABILITIES.filter(c => c !== 'keys.manage') });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Actions for CI', exact: true }).click();
  const action = page.getByRole('menuitem', { name: 'Change routing…' });
  await expect(action).toBeDisabled();
  await expect(action).toHaveAttribute('title', /keys\.manage/);
  await page.keyboard.press('Escape');
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  await expect(backendMenu(page, '/v1')).toBeDisabled();
  await page.goto('/admin/api-keys');
  await expect(backendMenu(page, 'key CI')).toBeDisabled();
});

test('the endpoint summary judges each API by its answer', async ({ page }) => {
  await fixture(page, { sources: { openai: 'upstream', grok: 'upstream', anthropic: 'upstream' }, fallbacks: { anthropic: 'emulated' }, usable: { openai: 2 } });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'API endpoints', exact: true }).click();
  await expect(page.locator('[data-endpoint="openai"]')).toContainText('Enabled, provider API key');
  await expect(page.locator('[data-endpoint="grok"]')).toContainText('No usable provider key');
  // No Anthropic key, but the subscription answers instead.
  await expect(page.locator('[data-endpoint="anthropic"]')).toContainText('Enabled, subscription answers');
});

test('read-only roles get disabled controls that name the missing capability', async ({ page }) => {
  await fixture(page, { sources: {}, keys: { openai: [KEY] }, capabilities: CAPABILITIES.filter(c => c !== 'keys.manage' && c !== 'settings.manage') });
  await page.goto('/admin/api-keys');
  await expect(page.getByRole('button', { name: 'New key' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'New key' })).toHaveAttribute('title', /keys\.manage/);
  const active = page.getByRole('switch', { name: 'Active: CI' });
  await expect(active).toBeDisabled();
  await expect(active).toHaveAttribute('title', /keys\.manage/);
  await page.getByRole('button', { name: 'Actions for CI', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Revoke key' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  await expect(page.getByRole('switch', { name: 'Enable /v1' })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Backend for /v1' })).toBeDisabled();
  await expect(page.getByRole('switch', { name: /^API traffic/ })).toBeDisabled();
  await expect(page.locator('#api-state')).toContainText('settings.manage');
});

test('an engine the operator switched off does not light the Endpoints dot, a missing provider key does', async ({ page }) => {
  await fixture(page, { disabledEngine: 'grok' });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'API endpoints', exact: true }).click();
  await expect(page.locator('[data-endpoint="openai"]')).toContainText('Default engine off');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'API endpoints' }).locator('.bg-warning')).toHaveCount(0);

  await fixture(page, { sources: { grok: 'upstream' } });
  await page.goto('/admin/api-keys');
  await expect(page.getByRole('button', { name: 'API endpoints' }).locator('.bg-warning')).toHaveCount(1);
});
