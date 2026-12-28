import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { CAPABILITIES } from '../src/lib/auth/capabilities';
import { answerDraft, PROVIDER_KEYS_FIXTURE } from './admin-fixtures';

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
  fallbacks?: Partial<Record<keyof typeof PROVIDER, 'emulated' | 'credit_drain'>>;
  /** The stored OpenAI key carries a monthly credit. */
  credit?: boolean;
  /** Keys the list starts with, by key namespace. */
  keys?: Partial<Record<'openai' | 'claude' | 'grok' | 'kimi', Array<Record<string, unknown>>>>;
  patchError?: { status: number; code: string; message: string; id?: number };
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
    if (path === '/admin/provider-keys') {
      const credit = { amount_cents: 20_000, reset_day: 12, period_start: '2026-11-12T00:00:00.000Z', next_reset_at: '2026-12-12T00:00:00.000Z', spent_cents: 0, remaining_cents: 20_000, exhausted: false, provider_refused_at: null, unmetered_requests: 0, unpriced_model: null, adjusted_at: null };
      return json({ ...PROVIDER_KEYS_FIXTURE, keys: PROVIDER_KEYS_FIXTURE.keys.map(k => ({ ...k, credit: options.credit && k.provider === 'openai' ? credit : null })) });
    }
    const keyMatch = /^\/admin\/(openai|claude|grok|kimi)\/keys\/(\d+)$/.exec(path);
    if (keyMatch && req.method() === 'PATCH') {
      const body = req.postDataJSON(); writes.push({ method: 'PATCH', path, body });
      if (options.patchError && (options.patchError.id ?? Number(keyMatch[2])) === Number(keyMatch[2])) return json({ status: 'error', ...options.patchError }, options.patchError.status);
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

const radio = (page: Page, name: string | RegExp) => page.getByRole('dialog').getByRole('radio', typeof name === 'string' ? { name, exact: true } : { name });
/** An engine in the list of who answers. */
const engine = (page: Page, label = 'Claude') => page.getByRole('dialog').getByRole('radiogroup', { name: 'Who answers', exact: true }).getByRole('radio', { name: new RegExp(`^${label}`) });
const chooseEngine = (page: Page, label = 'Claude') => engine(page, label).click();
/** The subscription that takes over from a provider key. */
const takeover = (page: Page, label: string) => page.getByRole('dialog').getByRole('radiogroup', { name: 'Which subscription', exact: true }).getByRole('radio', { name: label, exact: true });
/** A new key's answer and expiry wait under More options. */
const openMore = (page: Page) => page.getByRole('dialog').getByRole('button', { name: /^More options/ }).click();
/** The new key stands in a dialog of its own: the form is gone once it shows. */
async function created(page: Page) {
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Key created' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
}
/** The button that opens an app key, and the answer its row names. */
const openKey = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const details = (page: Page) => page.getByRole('dialog').getByLabel('Key details', { exact: true });
const answered = (page: Page, name: string) => page.getByRole('row').filter({ has: openKey(page, name) }).locator('[id^="key-backend-"]');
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
    await openMore(page);
    // The engine is optional (D-26): the key can be created as it is, and then follows the API.
    await expect(radio(page, /^Follow the API/)).toBeChecked();
    await expect(dialog.getByRole('button', { name: 'Create key', exact: true })).toBeEnabled();
    await chooseEngine(page);
    await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
    await created(page);
    expect(writes).toEqual([{ path: `/admin/${format}/keys`, body: { name: 'CI runner', expires_at: null, source: 'emulated', backend_engine: 'claude' } }]);
    await dialog.getByRole('button', { name: 'More addresses and an example', exact: true }).click();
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
    await expect(answered(page, 'CI runner')).toHaveText('Claude Own choice');
  });
}

test('a key without an engine follows the API: nothing is sent and nothing reads pinned (D-26)', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/api-keys?dialog=new&engine=claude');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Follows the API');
  await openMore(page);
  await expect(radio(page, /^Follow the API/)).toBeChecked();
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await created(page);
  expect(writes).toEqual([{ path: '/admin/claude/keys', body: { name: 'Follows the API', expires_at: null } }]);
  await expect(details(page)).toHaveText(/Answered by\s*Claude\s*$/);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(answered(page, 'Follows the API')).toHaveText('Claude');
});

test('mobile wraps long keys and URLs and keeps actions available', async ({ page }) => {
  await fixture(page, { longUrl: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await assertNoOverflow(page);
  await openMore(page);
  await chooseEngine(page, 'Codex');
  await assertNoOverflow(page);
  await dialog.getByLabel('Name', { exact: true }).fill('Mobile connection');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await created(page);
  await assertNoOverflow(page);
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeInViewport();
  await dialog.getByRole('button', { name: 'More addresses and an example', exact: true }).click();
  await dialog.getByRole('button', { name: 'Copy Responses URL', exact: true }).scrollIntoViewIfNeeded();
  await assertNoOverflow(page);
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeInViewport();
  await page.screenshot({ path: 'test-results/api-access-created-mobile.png' });
});

test('creation failures preserve the draft and disabled engines are not offered', async ({ page }) => {
  const { writes } = await fixture(page, { disabledEngine: 'grok', failCreate: true });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await openMore(page);
  await chooseEngine(page);
  await expect(engine(page, 'Grok')).toHaveCount(0);
  await dialog.getByLabel('Name', { exact: true }).fill('Keep my draft');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Could not create the key: Engine is disabled fleet-wide');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Keep my draft');
  expect(writes).toHaveLength(1);
});

test('a new key with something typed asks before it closes, an untouched form closes at once', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/api-keys?dialog=new');
  const form = page.getByRole('dialog', { name: 'New app key', exact: true });
  const name = form.getByLabel('Name', { exact: true });
  await name.fill('Half typed');
  await page.keyboard.press('Escape');
  await answerDraft(page, 'Discard the new key?', 'Keep editing');
  await expect(name).toHaveValue('Half typed');
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await answerDraft(page, 'Discard the new key?', 'Discard');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'New key', exact: true }).click();
  await expect(name).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('in-flight creation blocks dismissal and duplicate submission', async ({ page }) => {
  const state = await fixture(page, { hold: true });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await openMore(page);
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
  await created(page);
  expect(state.writes).toHaveLength(1);
});

test('settings failures block creation and offer retry', async ({ page }) => {
  await fixture(page, { failSettings: true });
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('Could not load the APIs.');
  await expect(dialog.getByRole('button', { name: 'Create key', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
});

test('clipboard rejection never reports success', async ({ page }) => {
  await fixture(page);
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('Clipboard denied'); } } }));
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await openMore(page);
  await chooseEngine(page);
  await dialog.getByLabel('Name', { exact: true }).fill('Copy failure');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await created(page);
  await dialog.getByRole('button', { name: 'Copy key', exact: true }).click();
  await expect(page.getByText('Copy failed', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy key', exact: true })).toHaveText('Copy key');
});


test('the API and the expiry can change without changing the assigned engine', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/api-keys?dialog=new');
  const dialog = page.getByRole('dialog');
  await openMore(page);
  await chooseEngine(page, 'Codex');
  await radio(page, 'Anthropic').click();
  await expect(engine(page, 'Codex')).toBeChecked();
  await dialog.getByLabel('Name', { exact: true }).fill('Expiring connection');
  await dialog.getByRole('switch', { name: 'Expires', exact: true }).click();
  await dialog.getByLabel('Expires on', { exact: true }).fill('2099-01-02T12:30');
  const expires = await page.evaluate(() => new Date('2099-01-02T12:30').toISOString());
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await created(page);
  expect(writes).toEqual([{ path: '/admin/claude/keys', body: { name: 'Expiring connection', source: 'emulated', backend_engine: 'codex', expires_at: expires } }]);
  await expect(details(page)).toContainText('Codex');
});

test('New key: a provider API key sends its route, names the bill and can start with one key', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?dialog=new&engine=openai');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Billed to OpenAI');
  await openMore(page);
  await expect(radio(page, /^OpenAI API key/)).toHaveAccessibleDescription('Sent unchanged to OpenAI, billed to your account there.');
  await radio(page, /^OpenAI API key/).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'billed' })).toHaveText('Requests with this key are billed to your OpenAI account.');
  await expect(dialog.getByRole('radiogroup', { name: 'Which subscription' })).toHaveCount(0);
  await dialog.getByRole('combobox', { name: 'Provider key', exact: true }).click();
  await page.getByRole('option', { name: KEY_ONE }).click();
  await radio(page, /^When no key can answer/).click();
  await takeover(page, 'Claude').click();
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await created(page);
  expect(writes).toEqual([{ path: '/admin/openai/keys', body: { name: 'Billed to OpenAI', source: 'upstream', fallback: 'emulated', provider_key_id: 1, backend_engine: 'claude', expires_at: null } }]);
  await expect(details(page)).toContainText('OpenAI API key');
  await expect(details(page)).toContainText(/Billed, then Claude · .+ first · Own choice/);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(answered(page, 'Billed to OpenAI')).toHaveText('OpenAI API key Billed, then Claude · Own choice');
});

test('New key: another API drops a provider answer, and an API without a usable key offers none', async ({ page }) => {
  await fixture(page, { sources: {}, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?dialog=new&engine=openai');
  await openMore(page);
  await radio(page, /^OpenAI API key/).click();
  await radio(page, 'Anthropic').click();
  await expect(radio(page, /^Follow the API/)).toBeChecked();
  await expect(radio(page, /^Anthropic API key/)).toBeDisabled();
  await expect(radio(page, /^Anthropic API key/)).toHaveAccessibleDescription('No usable Anthropic key is stored yet.');
});

test('the page keeps one tab per job in ?tab= and Back walks the tabs', async ({ page }) => {
  await fixture(page, { sources: {}, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?q=ci');
  const tabs = page.getByRole('tablist', { name: 'API keys sections' });
  await expect(tabs.getByRole('tab')).toHaveText(['App keys', 'Who answers', 'Provider keys']);
  await expect(tabs.getByRole('tab', { name: 'App keys' })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Who answers' }).click();
  await expect(page).toHaveURL(/\/admin\/api-keys\?q=ci&tab=routing$/);
  await expect(page.getByRole('region', { name: 'Who answers your apps' })).toBeVisible();
  await tabs.getByRole('tab', { name: 'Provider keys' }).click();
  await expect(page).toHaveURL(/\?q=ci&tab=provider-keys$/);
  await page.goBack();
  await expect(page).toHaveURL(/\?q=ci&tab=routing$/);
  await expect(tabs.getByRole('tab', { name: 'Who answers' })).toHaveAttribute('aria-selected', 'true');
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/api-keys\?q=ci$/);
  await expect(tabs.getByRole('tab', { name: 'App keys' })).toHaveAttribute('aria-selected', 'true');
  // The Configure collapsible is gone; its sections are flat on Who answers.
  await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(0);

  // A hash from an older link picks the tab that holds its section.
  await page.goto('/admin/api-keys#kimi-proxy');
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=routing#kimi-proxy$/);
  await expect(page.locator('#kimi-proxy')).toBeVisible();
  // The link opens its subscription, and only one is open at a time.
  await expect(page.locator('#kimi-proxy-model')).toBeVisible();
  await expect(page.locator('#grok-proxy-model')).not.toBeVisible();
  await page.locator('#grok-proxy').getByRole('button', { name: 'Grok', exact: true }).click();
  await expect(page.locator('#grok-proxy-model')).toBeVisible();
  await expect(page.locator('#kimi-proxy-model')).not.toBeVisible();
  await page.goto('/admin/api-keys?tab=routing');
  await expect(page.getByRole('region', { name: 'All API traffic' })).toBeVisible();
});

const backend = (page: Page, target: string) => page.getByRole('button', { name: new RegExp(`: change who answers ${target}$`) });
/** The answer an API's row on the Who answers tab names, in words. */
const answer = (page: Page, surface: string) => page.locator(`#api-backend-${surface}`);
const KEY_ONE = /^Production OpenAI account/;
const save = (page: Page, name = 'Save changes') => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
const closed = (page: Page) => expect(page.getByRole('dialog')).toHaveCount(0);

test('an API moves between engines and provider keys in one editor, and the button names a new bill', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 } });
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  const cell = backend(page, '/v1');
  await expect(answer(page, 'openai')).toContainText("Grok subscription No bill, but it uses up the plan's limit.");
  await cell.click();
  const dialog = page.getByRole('dialog', { name: 'Who answers /v1?' });
  await expect(engine(page, 'Grok')).toBeChecked();
  // An API follows nothing, and nothing is written before the save.
  await expect(radio(page, /^Follow the API/)).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  await chooseEngine(page, 'Codex');
  expect(writes).toEqual([]);
  await save(page);
  await closed(page);
  expect(writes).toEqual([{ path: '/admin/api/surfaces/openai', body: { backend: 'codex' } }]);
  await expect(answer(page, 'openai')).toContainText('Codex subscription');
  await expect(cell).toBeFocused();

  // To the provider: the bill is named before the save; the source goes first, the fallback engine second.
  await cell.click();
  await radio(page, /^OpenAI API key/).click();
  await expect(dialog.getByRole('status')).toContainText('go unchanged to OpenAI and are billed to that account.');
  await dialog.getByRole('combobox', { name: 'Provider key', exact: true }).click();
  await page.getByRole('option', { name: KEY_ONE }).click();
  await radio(page, /^When no key can answer/).click();
  await takeover(page, 'Claude').click();
  await expect(dialog.getByRole('status')).toContainText('a Claude subscription answers instead and spends its quota');
  await save(page, 'Save and bill OpenAI');
  await closed(page);
  expect(writes.slice(1)).toEqual([
    { path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: 'emulated', provider_key_id: 1 } },
    { path: '/admin/api/surfaces/openai', body: { backend: 'claude' } },
  ]);
  await expect(answer(page, 'openai').getByRole('listitem')).toHaveText([/^\s*First OpenAI API key Every request is charged to your OpenAI account\. Starts with the key “Production OpenAI account[^”]*”\.$/, /^\s*Then Claude subscription Takes over when no key can answer\./]);

  // Already billed: a change says so no more. Back to a subscription, the engine goes first.
  await cell.click();
  await chooseEngine(page, 'Kimi Code');
  await save(page);
  await closed(page);
  expect(writes.slice(3)).toEqual([
    { path: '/admin/api/surfaces/openai', body: { backend: 'kimi' } },
    { path: '/admin/api/surfaces/openai/source', body: { source: 'emulated', fallback: null, provider_key_id: null } },
  ]);
  await expect(answer(page, 'openai')).toContainText('Kimi Code subscription');
  await expect(page.getByRole('link', { name: 'How answers work (manual)' })).toHaveAttribute('href', '/admin/manual/shortcuts-api');
});

test('the editor keeps its buttons in view in a short window, and works with the keyboard', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'upstream' }, usable: { openai: 10 }, keys: { openai: [KEY] } });
  const keys = Array.from({ length: 10 }, (_, index) => ({ ...PROVIDER_KEYS_FIXTURE.keys[0], id: index + 1, sort_order: index, label: `Key ${index + 1}` }));
  await page.route('**/admin/provider-keys', route => route.request().headers().accept?.includes('application/json')
    ? route.fulfill({ json: { ...PROVIDER_KEYS_FIXTURE, keys } }) : route.fallback());
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto('/admin/api-keys');
  const cell = openKey(page, 'CI');
  await cell.focus();
  await page.keyboard.press('Enter');
  await radio(page, /^Follow the API/).focus();
  await page.keyboard.press('ArrowDown');
  await expect(engine(page, 'Codex')).toBeChecked();
  await page.keyboard.press('End');
  await expect(radio(page, /^OpenAI API key/)).toBeChecked();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Save changes', exact: true })).toBeInViewport({ ratio: 1 });
  await page.getByRole('combobox', { name: 'Provider key', exact: true }).click();
  await page.keyboard.press('End');
  const last = page.getByRole('option', { name: /^Key 10/ });
  // Less than a pixel goes to rounding: the list is as high as the space the window leaves.
  await expect(last).toBeInViewport({ ratio: 0.95 });
  await page.keyboard.press('Enter');
  const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
  expect(axe.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);
  await save(page);
  await closed(page);
  expect(writes[0]).toEqual({ method: 'PATCH', path: '/admin/openai/keys/7', body: { source: 'upstream', fallback: null, provider_key_id: 10 } });
  await expect(cell).toBeFocused();
});

test('the addresses scroll inside their sheet in a short window', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1280, height: 260 });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Addresses', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Addresses' });
  await expect(sheet).toBeVisible();
  await expect.poll(() => sheet.evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight && el.scrollHeight > el.clientHeight; })).toBe(true);
});

test('no usable key blocks a provider answer, and a server refusal stays in the editor', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { grok: 'upstream' }, usable: { openai: 1 }, sourceError: { status: 409, code: 'provider_key_missing', message: 'No usable provider key' } });
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  // Already upstream without a key: the row says so and links to the fix, the provider's own keys.
  const grok = page.locator('[data-api="grok"]');
  await expect(grok).toContainText('No usable xAI key is stored. Requests get no answer.');
  await expect(grok.getByRole('link', { name: 'Open xAI keys' })).toHaveAttribute('href', '/admin/api-keys?tab=provider-keys#provider-xai');

  await backend(page, '/anthropic/v1').click();
  await expect(radio(page, /^Anthropic API key/)).toBeDisabled();
  await expect(radio(page, /^Anthropic API key/)).toHaveAccessibleDescription('No usable Anthropic key is stored yet.');
  await page.keyboard.press('Escape');
  await closed(page);

  // The count said one key, but it went away before the save landed.
  await backend(page, '/v1').click();
  await radio(page, /^OpenAI API key/).click();
  await save(page, 'Save and bill OpenAI');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toHaveText('No usable OpenAI key is stored. Add one under Provider keys first.');
  await expect(radio(page, /^OpenAI API key/)).toBeChecked();
  expect(writes).toEqual([{ path: '/admin/api/surfaces/openai/source', body: { source: 'upstream', fallback: null, provider_key_id: null } }]);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await answerDraft(page, 'Discard the changes to /v1?', 'Discard');
  await closed(page);
  await grok.getByRole('link', { name: 'Open xAI keys' }).click();
  await expect(page).toHaveURL(/\/admin\/api-keys\?tab=provider-keys#provider-xai$/);
  await expect(page.locator('#provider-xai')).toBeInViewport();
});

test('a key moved from its API to another engine shows that engine at once, and can follow the API again', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  const cell = answered(page, 'CI');
  await expect(cell).toHaveText('Grok');
  await openKey(page, 'CI').click();
  await chooseEngine(page);
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('Requests to /v1 with this key are answered by a Claude subscription.');
  await save(page);
  await closed(page);
  expect(writes[0]).toEqual({ method: 'PATCH', path: '/admin/openai/keys/7', body: { source: 'emulated', fallback: null, backend_engine: 'claude', provider_key_id: null } });
  await expect(cell).toHaveText('Claude Own choice');
  await openKey(page, 'CI').click();
  await expect(engine(page)).toBeChecked();
  await radio(page, /^Follow the API/).click();
  await save(page);
  await closed(page);
  expect(writes[1].body).toEqual({ source: null, fallback: null, backend_engine: null, provider_key_id: null });
  await expect(cell).toHaveText('Grok');
});

test('a key that stores only its engine shows that engine', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, keys: { openai: [{ ...KEY, backend_engine: 'claude' }] } });
  await page.goto('/admin/api-keys');
  await expect(answered(page, 'CI')).toHaveText('Claude Own choice');
  await openKey(page, 'CI').click();
  await expect(engine(page)).toBeChecked();
  await page.getByRole('dialog').getByRole('textbox', { name: /^Name/ }).fill('CI two');
  await save(page);
  await closed(page);
  // A rename leaves the stored backend alone.
  expect(writes[0].body).toEqual({ name: 'CI two' });
});

test('a key whose engine is switched off stays listed, says so and can be moved (EX-4)', async ({ page }) => {
  await fixture(page, { disabledEngine: 'grok', sources: { openai: 'emulated' }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  const row = page.getByRole('row').filter({ hasText: 'sk-cdx-0123' });
  await expect(row).toContainText('Grok is off. Requests get no answer.');
  await expect(row.getByRole('link', { name: 'Open Engines' })).toHaveAttribute('href', '/admin/engines');
  await expect(page.getByText(/from switched-off engines/)).toHaveCount(0);
  await openKey(page, 'CI').click();
  await expect(radio(page, /^Grok/)).toHaveCount(0);
  await chooseEngine(page);
  await save(page);
  await closed(page);
  await expect(row).not.toContainText('switched off');
  await expect(answered(page, 'CI')).toContainText('Claude');
});

test('the APIs, the key list and the provider keys reflow at 320 px with every answer reachable', async ({ page }) => {
  await fixture(page, { sources: { anthropic: 'upstream', grok: 'upstream' }, fallbacks: { grok: 'emulated' }, usable: { anthropic: 1 }, keys: { openai: [KEY] } });
  await page.setViewportSize({ width: 320, height: 800 });
  // Without the hash: a linked section is scrolled to again while the page settles, against this test's own scrolling.
  await page.goto('/admin/api-keys?tab=routing');
  const select = backend(page, '/grok/v1');
  await select.scrollIntoViewIfNeeded();
  await expect(select).toBeInViewport();
  await expect(page.locator('#exposed-apis').getByRole('link', { name: 'Open xAI keys' })).toBeVisible();
  await page.locator('#grok-proxy').getByRole('button', { name: 'Grok', exact: true }).click();
  await expect(page.locator('#grok-proxy-model')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.locator('#exposed-apis').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const tab of ['App keys', 'Provider keys']) {
    await page.getByRole('tab', { name: tab }).click();
    await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.getByRole('tab', { name: 'App keys' }).click();
  await openKey(page, 'CI').click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Save changes', exact: true })).toBeInViewport({ ratio: 1 });
  expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

const KEY = { id: 7, name: 'CI', key_prefix: 'sk-cdx-0123', is_active: true, use_count: 0, created_at: '2026-11-01T00:00:00Z', source: null, fallback: null, backend_engine: null };

test('Edit key: renames and moves in one save, and a draft is not dropped by accident', async ({ page }) => {
  const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  await openKey(page, 'CI').click();
  const dialog = page.getByRole('dialog', { name: 'CI', exact: true });
  await expect(dialog).toContainText('OpenAI API /v1');
  await expect(dialog.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  const name = dialog.getByRole('textbox', { name: /^Name/ });
  await name.fill('CI runner');
  await radio(page, /^OpenAI API key/).click();
  await radio(page, /^When no key can answer/).click();
  await takeover(page, 'Claude').click();

  await page.keyboard.press('Escape');
  await answerDraft(page, 'Discard the changes to CI?', 'Keep editing');
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue('CI runner');

  await save(page, 'Save and bill OpenAI');
  await closed(page);
  expect(writes).toEqual([{ method: 'PATCH', path: '/admin/openai/keys/7', body: { name: 'CI runner', source: 'upstream', fallback: 'emulated', backend_engine: 'claude', provider_key_id: null } }]);
  await expect(answered(page, 'CI runner')).toHaveText('OpenAI API key Billed, then Claude · Own choice');
});

test('Who answers: an API can spend its monthly credit only, once a key carries one', async ({ page }) => {
  await fixture(page, { sources: { openai: 'upstream', grok: 'upstream' }, usable: { openai: 1, grok: 1 } });
  await page.goto('/admin/api-keys?tab=routing');
  await backend(page, '/v1').click();
  await expect(radio(page, /^Never/)).toBeChecked();
  await expect(radio(page, /^When the monthly credit is used up/)).toBeDisabled();
  await expect(radio(page, /^When the monthly credit is used up/)).toHaveAccessibleDescription('No usable OpenAI key carries a monthly credit yet. Enter it on the key first.');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  // No price table for xAI: the choice is not offered at all.
  await backend(page, '/grok/v1').click();
  await expect(radio(page, /^When no key can answer/)).toBeVisible();
  await expect(radio(page, /^When the monthly credit is used up/)).toHaveCount(0);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Edit key: monthly credit, then a subscription (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    const { writes } = await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [KEY] }, credit: true });
    await page.goto('/admin/api-keys');
    await openKey(page, 'CI').click();
    const dialog = page.getByRole('dialog');
    await radio(page, /^OpenAI API key/).click();
    await radio(page, /^When the monthly credit is used up/).click();
    await expect(dialog).toContainText('The key whose credit renews soonest goes first.');
    await takeover(page, 'Claude').click();
    await expect(dialog.getByRole('status')).toContainText('while its keys have monthly credit left. Then a Claude subscription answers');
    await page.screenshot({ path: `test-results/credit-drain-picker-${colorScheme}.png`, fullPage: true });
    const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(axe.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);
    // Nothing is billed beyond the credit, so the button does not announce a bill.
    await save(page);
    await closed(page);
    expect(writes).toEqual([{ method: 'PATCH', path: '/admin/openai/keys/7', body: { source: 'upstream', fallback: 'credit_drain', backend_engine: 'claude', provider_key_id: null } }]);
    await expect(answered(page, 'CI')).toHaveText('OpenAI API key Monthly credit, then Claude · Own choice');
  });
}

test('Edit key: a refusal stays in the editor with the draft', async ({ page }) => {
  await fixture(page, { sources: { openai: 'emulated' }, usable: { openai: 1 }, keys: { openai: [KEY] }, patchError: { status: 409, code: 'engine_disabled', message: 'Engine is disabled fleet-wide' } });
  await page.goto('/admin/api-keys');
  await openKey(page, 'CI').click();
  await chooseEngine(page);
  await save(page);
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Claude is off');
  await expect(engine(page)).toBeChecked();
});

test('answers are plain text without keys.manage; settings.manage alone still moves an API between engines', async ({ page }) => {
  const { writes } = await fixture(page, { sources: {}, usable: { openai: 1 }, keys: { openai: [KEY] }, capabilities: CAPABILITIES.filter(c => c !== 'keys.manage') });
  await page.goto('/admin/api-keys');
  await expect(page.locator('#key-backend-openai-7')).toContainText('Grok');
  await expect(page.locator('#api-keys')).toContainText('keys.manage');
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  await backend(page, '/v1').click();
  await expect(radio(page, /^OpenAI API key/)).toBeDisabled();
  await expect(radio(page, /^OpenAI API key/)).toHaveAccessibleDescription(/keys\.manage/);
  await chooseEngine(page);
  await save(page);
  await closed(page);
  expect(writes).toEqual([{ path: '/admin/api/surfaces/openai', body: { backend: 'claude' } }]);
});

test('keys.manage alone moves an API between subscription and provider key, not between engines', async ({ page }) => {
  await fixture(page, { sources: { openai: 'upstream' }, usable: { openai: 1 }, capabilities: CAPABILITIES.filter(c => c !== 'settings.manage') });
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  await backend(page, '/v1').click();
  await expect(engine(page)).toBeDisabled();
  await chooseEngine(page, 'Grok');
  await expect(engine(page, 'Grok')).toBeChecked();
  await expect(engine(page)).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('settings.manage');
});

test('the addresses judge each API by its answer', async ({ page }) => {
  await fixture(page, { sources: { openai: 'upstream', grok: 'upstream', anthropic: 'upstream' }, fallbacks: { anthropic: 'emulated' }, usable: { openai: 2 } });
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Addresses', exact: true }).click();
  await expect(page.locator('[data-endpoint="openai"]')).toContainText('OpenAI API key answers');
  await expect(page.locator('[data-endpoint="grok"]')).toContainText('No usable provider key');
  // No Anthropic key, but the subscription answers instead.
  await expect(page.locator('[data-endpoint="anthropic"]')).toContainText('On, subscription answers');
});

test('read-only roles see no control they may not use, and the page names the missing capability', async ({ page }) => {
  await fixture(page, { sources: {}, keys: { openai: [KEY] }, capabilities: CAPABILITIES.filter(c => c !== 'keys.manage' && c !== 'settings.manage') });
  await page.goto('/admin/api-keys');
  await expect(page.locator('#key-backend-openai-7')).toContainText('Grok');
  await expect(page.locator('#api-keys')).toContainText('keys.manage');
  for (const name of ['New key', 'More actions', 'Turn off CI', 'Revoke CI']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  // The addresses are for everybody who may read the page.
  await expect(page.getByRole('button', { name: 'Addresses', exact: true })).toBeVisible();
  await page.goto('/admin/api-keys?tab=routing#exposed-apis');
  await expect(answer(page, 'openai')).toContainText('Grok');
  await expect(page.locator('#configuration')).toContainText('keys.manage');
  await expect(page.getByRole('switch', { name: 'Enable /v1' })).toBeDisabled();
  await expect(backend(page, '/v1')).toHaveCount(0);
  await expect(page.getByRole('switch', { name: /^API traffic/ })).toBeDisabled();
});

test('without keys.manage a key opens to look at: how much it is used and when it ends, nothing to change', async ({ page }) => {
  await fixture(page, { sources: {}, keys: { openai: [{ ...KEY, use_count: 1204, expires_at: '2099-01-02T00:00:00Z' }] }, capabilities: CAPABILITIES.filter(c => c !== 'keys.manage') });
  await page.goto('/admin/api-keys');
  await openKey(page, 'CI').click();
  const sheet = page.getByRole('dialog', { name: 'CI', exact: true });
  await expect(sheet).toContainText('OpenAI API · sk-cdx-0123…');
  await expect(sheet.locator('dt')).toHaveText(['Answered by', 'Last used', 'Requests', 'Expires']);
  await expect(sheet.locator('dd')).toHaveText([/Grok/, 'Never', '1,204', /^in \d+ years$/]);
  for (const role of ['textbox', 'radio', 'switch'] as const) await expect(sheet.getByRole(role)).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: /Save|Revoke/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('an engine the operator switched off raises no alarm, a missing provider key does', async ({ page }) => {
  await fixture(page, { disabledEngine: 'grok' });
  await page.goto('/admin/api-keys?tab=routing');
  await expect(answer(page, 'openai')).toContainText('Grok is off. Requests get no answer.');
  await expect(page.locator('#exposed-apis').getByRole('link')).toHaveCount(0);
  await expect(page.getByText('1 API answers', { exact: true })).toBeVisible();
  await expect(page.getByText(/needs? you$/)).toHaveCount(0);
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Addresses', exact: true }).click();
  await expect(page.locator('[data-endpoint="openai"]')).toContainText('Default engine off');
  await expect(page.locator('[data-endpoint="openai"] .text-warning')).toHaveCount(0);

  await fixture(page, { sources: { grok: 'upstream' } });
  await page.goto('/admin/api-keys?tab=routing');
  await expect(page.getByText('The Grok API needs you', { exact: true })).toBeVisible();
  await expect(page.locator('[data-api="grok"]').getByRole('link', { name: 'Open xAI keys' })).toBeVisible();
  await page.goto('/admin/api-keys');
  await page.getByRole('button', { name: 'Addresses', exact: true }).click();
  await expect(page.locator('[data-endpoint="grok"] .text-warning')).toHaveText('No usable provider key');
});

test('a dead key is one click and a save away from an engine that is on', async ({ page }) => {
  const { writes } = await fixture(page, { disabledEngine: 'grok', sources: { openai: 'emulated' }, keys: { openai: [KEY] } });
  await page.goto('/admin/api-keys');
  // The first engine that is on; the button opens the editor and writes nothing itself.
  await page.getByRole('button', { name: 'Answer with Codex…: CI', exact: true }).click();
  await expect(engine(page, 'Codex')).toBeChecked();
  // The saved backend stays offered although nobody answers it, and says so.
  await expect(radio(page, /^Follow the API/)).toBeEnabled();
  await expect(radio(page, /^Follow the API/)).toHaveAccessibleDescription(/Grok is off\. Requests get no answer\./);
  expect(writes).toEqual([]);
  await chooseEngine(page);
  await save(page);
  await closed(page);
  expect(writes).toEqual([{ method: 'PATCH', path: '/admin/openai/keys/7', body: { source: 'emulated', fallback: null, backend_engine: 'claude', provider_key_id: null } }]);
  await expect(page.getByRole('button', { name: /^Answer with/ })).toHaveCount(0);

  // Once it has its own engine, following the dead API again is not possible.
  await openKey(page, 'CI').click();
  await expect(radio(page, /^Follow the API/)).toBeDisabled();
});

test('New key: starts on an engine that is on when nobody answers its API', async ({ page }) => {
  const { writes } = await fixture(page, { disabledEngine: 'grok' });
  await page.goto('/admin/api-keys?dialog=new&engine=openai');
  const dialog = page.getByRole('dialog');
  // Said without opening the options, too.
  await expect(dialog.getByRole('status').filter({ hasText: 'Nobody' })).toHaveText('Nobody answers this API now, so Codex answers this key.');
  await openMore(page);
  await expect(engine(page, 'Codex')).toBeChecked();
  await expect(radio(page, /^Follow the API/)).toBeDisabled();
  // Untouched, it takes the default of whichever API is picked.
  await radio(page, 'Anthropic').click();
  await expect(radio(page, /^Follow the API/)).toBeChecked();
  await radio(page, 'OpenAI').click();
  await dialog.getByLabel('Name', { exact: true }).fill('Works at once');
  await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
  await created(page);
  expect(writes[0].body).toEqual({ name: 'Works at once', source: 'emulated', backend_engine: 'codex', expires_at: null });
});

const BULK = {
  openai: [KEY, { ...KEY, id: 8, name: 'Billed', key_prefix: 'sk-cdx-0008', source: 'upstream' }],
  claude: [{ ...KEY, id: 9, name: 'Morning', key_prefix: 'sk-ant-0009' }],
  grok: [{ ...KEY, id: 10, name: 'Old Grok', key_prefix: 'sk-cgx-0010', backend_engine: 'grok' }],
};
const setAll = (page: Page) => page.getByRole('dialog', { name: 'Set all to…' });
async function openSetAll(page: Page) {
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Set all to…', exact: true }).click();
}

test('Set all to…: previews every listed key, writes only the ticked ones and keeps a refusal beside its key', async ({ page }) => {
  const refused = { status: 409, code: 'engine_disabled', message: 'Engine is disabled fleet-wide', id: 10 };
  const options = { sources: { openai: 'emulated' as const }, usable: { openai: 1 }, keys: BULK, patchError: refused as typeof refused | undefined };
  const { writes } = await fixture(page, options);
  await page.goto('/admin/api-keys');
  await openSetAll(page);
  const dialog = setAll(page);
  await expect(dialog).toContainText('All 4 keys, as listed.');
  await chooseEngine(page);
  // Morning follows an API Claude answers already, so it is not pinned.
  await expect(dialog.getByRole('listitem')).toHaveCount(3);
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Billed' })).toContainText('OpenAI API key (Billed)');
  await expect(dialog.getByText('No change for 1 key', { exact: true })).toBeVisible();
  await dialog.getByRole('checkbox', { name: 'Billed', exact: true }).click();
  expect(writes).toEqual([]);
  const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
  expect(axe.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);

  await dialog.getByRole('button', { name: 'Set 2 keys to Claude', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('1 of 2 keys changed. 1 key could not be changed');
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Old Grok' })).toContainText('Claude is off');
  const body = { source: 'emulated', fallback: null, backend_engine: 'claude', provider_key_id: null };
  expect(writes).toEqual([
    { method: 'PATCH', path: '/admin/openai/keys/7', body },
    { method: 'PATCH', path: '/admin/grok/keys/10', body },
  ]);

  // Again: only what is left.
  options.patchError = undefined;
  await dialog.getByRole('button', { name: 'Set 1 key to Claude', exact: true }).click();
  await closed(page);
  expect(writes.slice(2)).toEqual([{ method: 'PATCH', path: '/admin/grok/keys/10', body }]);
  await expect(answered(page, 'CI')).toHaveText('Claude Own choice');
  await expect(answered(page, 'Billed')).toContainText('OpenAI API key');
  await expect(answered(page, 'Morning')).toHaveText('Claude');
});

test('Set all to…: takes the filtered list, blocks an API without an answer and names a new bill', async ({ page }) => {
  const own = (id: number, name: string) => ({ ...KEY, id, name, source: 'emulated', backend_engine: 'claude' });
  const { writes } = await fixture(page, {
    disabledEngine: 'grok', sources: { anthropic: 'upstream' }, usable: { anthropic: 1 },
    keys: { openai: [own(7, 'CI')], claude: [{ ...own(9, 'Morning'), backend_engine: 'codex' }] },
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/admin/api-keys');
  await openSetAll(page);
  await setAll(page).getByRole('radio', { name: /^Follow the API/ }).click();
  // /v1 is answered by Grok, which is off.
  await expect(setAll(page).getByRole('checkbox', { name: 'CI', exact: true })).toBeDisabled();
  await expect(setAll(page).getByRole('listitem').filter({ hasText: 'CI' })).toContainText('Grok is off. Requests get no answer.');
  await expect(setAll(page).getByRole('button', { name: 'Let 1 key follow its API and start billing', exact: true })).toBeInViewport({ ratio: 1 });
  await assertNoOverflow(page);
  await page.keyboard.press('Escape');
  await closed(page);

  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('radio', { name: 'OpenAI', exact: true }).click();
  await page.keyboard.press('Escape');
  await openSetAll(page);
  await expect(setAll(page)).toContainText('1 of 2 keys (API: OpenAI), as listed.');
  await chooseEngine(page);
  await expect(setAll(page)).toContainText('None. Every listed key already answers with Claude.');
  await expect(setAll(page).getByRole('button', { name: 'Set 0 keys to Claude', exact: true })).toBeDisabled();
  expect(writes).toEqual([]);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the page says who answers and what it costs, without serious axe findings (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await fixture(page, { sources: { anthropic: 'upstream' }, fallbacks: { anthropic: 'credit_drain' }, usable: { anthropic: 1 }, disabledEngine: 'kimi' });
    await page.goto('/admin/api-keys?tab=routing');
    await expect(answer(page, 'anthropic').getByRole('listitem')).toHaveText([/^\s*First Anthropic API key Spends only the monthly credit of its keys\./, /^\s*Then Claude subscription Takes over while no credit is left\./]);
    // Switched off by default: the row says what that means and raises no alarm about its engine.
    const kimi = page.locator('[data-api="kimi"]');
    await expect(kimi).toContainText('Off: apps that use it get an error.');
    await expect(kimi).not.toContainText('is off');
    await expect(page.locator('#claude-proxy')).toContainText('Answers the Anthropic API');
    // A switched-off engine has no row (INT-1), and the page says so.
    await expect(page.locator('#kimi-proxy')).toHaveCount(0);
    await expect(page.locator('#configuration')).toContainText('1 item from switched-off engines is hidden.');
    await page.locator('#grok-proxy').getByRole('button', { name: 'Grok', exact: true }).click();
    await expect(page.locator('#grok-proxy-model')).toBeVisible();
    const axe = await new AxeBuilder({ page }).include('#configuration').analyze();
    expect(axe.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);
  });
}

const REFUSED = { at: new Date(Date.now() - 12 * 60_000).toISOString(), code: 'credit_used_up', message: 'The monthly credit of every Anthropic key is used up. A subscription cannot answer this request: tools.43: The server tool "web_fetch_20260318" is not supported by this backend.' };
const refusedKeys = { claude: [
  { id: 1, name: 'Docs bot', key_prefix: 'sk-ant-0123456789', is_active: true, use_count: 12, last_used_at: REFUSED.at, created_at: '2026-10-15T00:00:00Z', refusal: null },
  { id: 2, name: 'Jarvis', key_prefix: 'sk-ant-abcdef0123', is_active: true, use_count: 4711, last_used_at: REFUSED.at, created_at: '2026-10-15T00:00:00Z', refusal: REFUSED },
  { id: 3, name: 'Old phone', key_prefix: 'sk-ant-fedcba9876', is_active: false, use_count: 3, last_used_at: null, created_at: '2026-10-15T00:00:00Z', refusal: REFUSED },
] };
for (const colorScheme of ['light', 'dark'] as const) for (const [device, viewport] of Object.entries({ desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } })) {
  test(`a key whose requests are refused stands first in red, on its page and on the Overview (${colorScheme}, ${device})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize(viewport);
    await fixture(page, { keys: refusedKeys });
    await page.goto('/admin/dashboard');
    const row = page.getByRole('list', { name: 'Needs you' }).getByRole('listitem').filter({ hasText: 'app key' });
    await expect(row).toHaveText('Requests with the app key Jarvis are refused');
    await expect(row).toHaveAttribute('data-tone', 'danger');
    await page.screenshot({ path: `test-results/refused-key-overview-${colorScheme}-${device}.png`, animations: 'disabled' });
    await row.getByRole('link').click();
    await expect(page).toHaveURL(/\/admin\/api-keys$/);

    // One refusal: the switched-off key had one too, but nobody waits for it.
    const refusal = page.getByTestId('key-refusal');
    await expect(refusal).toHaveCount(1);
    await expect(refusal).toContainText('Requests refused, last 12 minutes ago');
    await expect(refusal).toContainText('web_fetch_20260318');
    await expect(refusal.locator('[data-glyph="cross"]')).toBeVisible();
    await expect(page.getByText('1 app key needs you', { exact: true })).toBeVisible();
    const names = page.getByRole('button', { name: /^(Jarvis|Docs bot|Old phone)$/ });
    await expect(names).toHaveText(['Jarvis', 'Docs bot', 'Old phone']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/refused-key-list-${colorScheme}-${device}.png`, animations: 'disabled' });
    const axe = await new AxeBuilder({ page }).include('main').analyze();
    expect(axe.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);

    await openKey(page, 'Jarvis').click();
    await expect(page.getByRole('dialog').getByTestId('key-refusal')).toContainText(REFUSED.message);
    await assertNoOverflow(page);
    await page.screenshot({ path: `test-results/refused-key-sheet-${colorScheme}-${device}.png`, animations: 'disabled' });
    const sheet = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(sheet.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? ''))).toEqual([]);
  });
}
