import { chooseOption } from "./select-option";
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { installFixtures } from './admin-fixtures';

const scope = { categories: { hosts: 'ro', projects: 'ro' }, tools: [], hosts: [1], projects: ['test-project'], global: false, sensitive: [] };
const ceiling = { ...scope, categories: { ...scope.categories, memory: 'ro' }, global: true };
const policy = { enabled: true, providers: { chatgpt: true, claude: true, grok: true, kimi: true }, ceiling };
const config = { policy, can_manage: true, issuer: 'https://connector.example', mcp_url: 'https://connector.example/connectors/mcp', ready: true, hosts: [{ id: 1, name: 'test-host' }], projects: ['test-project'], catalog: [{ name: 'host_list', category: 'hosts', description: 'List the hosts.' }] };
const connection = { id: 'connection-1', provider: 'chatgpt', userId: 1, createdAt: '2026-11-09T00:00:00Z', last_call_at: null, operations: ['host_list'], scope };

/** The apps to choose from; the connected ones stand above in a list of their own. */
const connect = (page: Page) => page.locator('#connect');
const allow = (page: Page) => page.getByRole('button', { name: 'Allow access', exact: true });

test.beforeEach(async ({ page }) => {
  await installFixtures(page, (path, body) => {
    if (path === '/admin/theme') return { theme: 'system' };
    if (path === '/admin/connectors/config') return config;
    if (path === '/admin/connectors/connections') return { connections: [connection] };
    if (path === '/admin/connectors/clients') return { client_id: 'client-1' };
    if (path === '/admin/connectors/consent/request-1') return body ? { redirect: '/admin/connectors' } : { client: { name: 'Test app', provider: 'chatgpt' }, csrf: 'test' };
    if (path === '/admin/connectors/preview') return { scope: body, operations: ['host_list'] };
    return undefined;
  });
});

for (const theme of ['light', 'dark'] as const) for (const width of [320, 1440]) {
  test(`setup reflow and accessibility ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(t => localStorage.setItem('codex.theme', t), theme);
    await page.goto('/admin/connectors');
    if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/);
    else await expect(page.locator('html')).not.toHaveClass(/dark/);
    await expect(page.getByText('1 chat app connected', { exact: false })).toBeVisible();
    for (const provider of ['ChatGPT', 'Claude', 'Grok']) {
      const app = connect(page).getByRole('button', { name: provider, exact: true });
      await app.click();
      await expect(app).toHaveAttribute('aria-expanded', 'true');
      // One app is open at a time, so its address is on the page exactly once.
      await expect(page.getByText('https://connector.example/connectors/mcp', { exact: true })).toBeVisible();
      expect(await page.locator('main').evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(2);
    }
    await connect(page).getByRole('button', { name: 'ChatGPT', exact: true }).click();
    await page.screenshot({ path: info.outputPath(`setup-${theme}-${width}.png`), fullPage: true });
    const results = await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
    expect(results.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
  });
}

test('copy, manual registration, limits and disconnect', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  let stored: typeof policy = policy;
  await page.route('**/admin/connectors/config', route => {
    if (route.request().method() === 'PUT') stored = route.request().postDataJSON();
    return route.fulfill({ json: { status: 'ok', data: { ...config, policy: stored } } });
  });
  await page.goto('/admin/connectors');
  await connect(page).getByRole('button', { name: 'ChatGPT', exact: true }).click();
  await page.getByRole('button', { name: 'Copy Name' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Orchestrator');
  await page.getByRole('button', { name: 'Set up OAuth by hand' }).click();
  await page.getByLabel('Callback URL').screenshot({ path: info.outputPath('manual.png') });
  await page.getByLabel('Callback URL').fill('https://app.example/callback');
  await page.getByRole('button', { name: 'Create client ID' }).click();
  await expect(page.getByText('client-1', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Copy Client ID' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('client-1');

  // Every row saves its own part and leaves the rest of the policy as it was.
  const save = async (row: string) => {
    await page.locator(row).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator(row).getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  };
  await page.getByRole('button', { name: 'Hosts and agents', exact: true }).click();
  await page.locator('#connector-hosts').screenshot({ path: info.outputPath('policy.png') });
  await chooseOption(page.getByLabel('Hosts access'), 'Read and write');
  await page.getByRole('checkbox', { name: 'test-host' }).uncheck();
  await save('#connector-hosts');
  expect(stored).toEqual({ ...policy, ceiling: { ...ceiling, categories: { ...ceiling.categories, hosts: 'rw' }, hosts: [] } });
  await page.getByRole('checkbox', { name: 'test-host' }).check();
  await save('#connector-hosts');
  expect(stored.ceiling.hosts).toEqual([1]);

  await page.getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('checkbox', { name: 'test-project' }).uncheck();
  await save('#connector-projects');
  expect(stored.ceiling.projects).toEqual([]);
  await page.getByRole('checkbox', { name: 'test-project' }).check();
  await save('#connector-projects');
  expect(stored.ceiling.projects).toEqual(['test-project']);

  await page.getByRole('button', { name: 'Shared fleet data', exact: true }).click();
  const shared = page.getByRole('checkbox', { name: 'Data the whole fleet shares' });
  await expect(shared).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'See which secrets exist' })).toHaveCount(0);
  await chooseOption(page.getByLabel('Skills and secrets access'), 'Read only');
  await page.getByRole('checkbox', { name: 'See which secrets exist' }).check();
  await save('#connector-shared');
  expect(stored.ceiling.sensitive).toEqual(['secrets.metadata']);
  await shared.uncheck();
  await save('#connector-shared');
  expect(stored.ceiling.global).toBe(false);

  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('checkbox', { name: 'host_list' }).check();
  await save('#connector-tools');
  expect(stored.ceiling.tools).toEqual(['host_list']);
  expect(stored.ceiling.categories).toMatchObject({ hosts: 'rw', projects: 'ro' });

  const disconnect = page.getByRole('button', { name: 'Disconnect ChatGPT', exact: true });
  await disconnect.click();
  const dialog = page.getByRole('dialog', { name: 'Disconnect ChatGPT?' });
  await expect(dialog).toContainText('loses access at once');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText('ChatGPT disconnected')).toHaveCount(0);
  await disconnect.click();
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByText('ChatGPT disconnected')).toBeVisible();
});

test('Kimi Code is named as Kimi Code and is set up through mcp.json, not OAuth', async ({ page }) => {
  await page.goto('/admin/connectors');
  await connect(page).getByRole('button', { name: 'Kimi Code', exact: true }).click();
  const steps = page.getByRole('list', { name: 'Connect Kimi Code' });
  await expect(steps).toContainText('Open the mcp.json of Kimi Code and add an MCP server.');
  await expect(steps).toContainText('https://connector.example/connectors/mcp');
  await expect(connect(page).getByText('OAuth', { exact: false })).toHaveCount(0);
});

test('switching connector access off asks first and names the connections it revokes', async ({ page }) => {
  let saved = false;
  await page.route('**/admin/connectors/config', route => {
    if (route.request().method() === 'PUT') { saved = true; return route.fulfill({ json: { status: 'ok', data: { policy: { ...policy, enabled: false } } } }); }
    return route.fallback();
  });
  await page.goto('/admin/connectors');
  const turnOff = async () => {
    const access = page.getByRole('switch', { name: 'Chat apps may connect' });
    if (!(await access.isVisible())) await page.getByRole('button', { name: 'Connectors options' }).click();
    await access.click();
  };
  await turnOff();
  const dialog = page.getByRole('dialog', { name: 'Turn connectors off?' });
  await expect(dialog).toContainText('This ends 1 connection at once.');
  expect(saved).toBe(false);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toBe(false);
  await turnOff();
  await dialog.getByRole('button', { name: 'Turn off and disconnect' }).click();
  await expect.poll(() => saved).toBe(true);
});

test('taking an app off the list asks first when that ends its connection', async ({ page }) => {
  const saved: boolean[] = [];
  await page.route('**/admin/connectors/config', route => {
    if (route.request().method() === 'PUT') saved.push(route.request().postDataJSON().providers.chatgpt);
    return route.fallback();
  });
  await page.goto('/admin/connectors');
  const row = page.locator('#connector-apps');
  await row.getByRole('button', { name: 'Apps that may connect' }).click();
  await row.getByRole('checkbox', { name: 'ChatGPT' }).uncheck();
  await row.getByRole('button', { name: 'Save', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Stop ChatGPT from connecting?' });
  await expect(dialog).toContainText('This ends 1 connection at once.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // Keeping things as they are is no failure: the change waits in its row.
  await expect(row.getByRole('alert')).toHaveCount(0);
  await expect(row.getByRole('checkbox', { name: 'ChatGPT' })).not.toBeChecked();
  expect(saved).toEqual([]);
  // An app without a connection loses nothing, so nobody is asked.
  await row.getByRole('checkbox', { name: 'ChatGPT' }).check();
  await row.getByRole('checkbox', { name: 'Grok' }).uncheck();
  await row.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => saved).toEqual([true]);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('consent is reviewed by the server for exactly this choice and can be denied', async ({ page }) => {
  let release: (() => void) | undefined;
  await page.route('**/admin/connectors/preview', async route => {
    await new Promise<void>(resolve => { release = resolve; });
    return route.fallback();
  });
  const answer = async () => { await expect.poll(() => Boolean(release)).toBe(true); release!(); release = undefined; };
  await page.goto('/admin/connectors?request=request-1');
  await expect(page.getByText('Test app', { exact: true })).toBeVisible();
  await expect(page.getByText('(ChatGPT) wants to use this server with your account.', { exact: false })).toBeVisible();
  await expect(allow(page)).toBeDisabled();
  await expect(page.getByText('Working out what this gives it…')).toBeVisible();
  await answer();
  await expect(page.getByText('Test app gets 1 tool.')).toBeVisible();
  await expect(page.getByText('host_list', { exact: true })).toBeVisible();
  await expect(allow(page)).toBeEnabled();
  // Another choice needs its own answer.
  await page.getByRole('button', { name: 'Shared fleet data' }).click();
  await page.getByRole('checkbox', { name: 'Data the whole fleet shares' }).check();
  await expect(allow(page)).toBeDisabled();
  await expect(page.getByText('Test app gets 1 tool.')).toHaveCount(0);
  await answer();
  await expect(allow(page)).toBeEnabled();
  await page.getByRole('button', { name: 'Deny' }).click();
  await expect(page).toHaveURL(/\/admin\/connectors$/);
});

test('registration errors retain callback and undo discards a change of the limits', async ({ page }) => {
  await page.route('**/admin/connectors/clients', route => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ status: 'error', message: 'Invalid callback' }) }));
  await page.goto('/admin/connectors');
  await connect(page).getByRole('button', { name: 'ChatGPT', exact: true }).click();
  await page.getByRole('button', { name: 'Set up OAuth by hand' }).click();
  await page.getByLabel('Callback URL').fill('https://app.example/callback');
  await page.getByRole('button', { name: 'Create client ID' }).click();
  await expect(page.getByText('Could not create a client ID: Invalid callback', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Callback URL')).toHaveValue('https://app.example/callback');
  const row = page.locator('#connector-apps');
  await row.getByRole('button', { name: 'Apps that may connect' }).click();
  await row.getByRole('checkbox', { name: 'Grok' }).uncheck();
  await row.getByRole('button', { name: 'Undo changes' }).click();
  await expect(row.getByRole('checkbox', { name: 'Grok' })).toBeChecked();
});

test('authorization submits the reviewed permissions', async ({ page }, info) => {
  let submitted: any;
  await page.route('**/admin/connectors/consent/request-1', route => {
    if (route.request().method() === 'POST') {
      submitted = route.request().postDataJSON();
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ redirect: '/admin/connectors' }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ client: { name: 'Test app', provider: 'chatgpt' }, csrf: 'test' }) });
  });
  await page.goto('/admin/connectors?request=request-1');
  await page.getByRole('checkbox', { name: 'test-host' }).check();
  await expect(allow(page)).toBeEnabled();
  await page.screenshot({ path: info.outputPath('consent.png'), fullPage: true });
  await allow(page).click();
  await expect(page).toHaveURL(/\/admin\/connectors$/);
  expect(submitted.approve).toBe(true);
  expect(submitted.csrf).toBe('test');
  expect(submitted.scope.hosts).toEqual([1]);
});
