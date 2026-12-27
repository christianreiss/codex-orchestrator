import { expect, test } from '@playwright/test';
import { installFixtures } from './admin-fixtures';

test('each engine limits choices and restores saved older preferences', async ({ page }) => {
  const models = { codex: ['gpt-6-sol', 'gpt-6.1-sol'], claude: ['claude-opus-5', 'claude-opus-5-5'], grok: ['grok-4.6', 'grok-4.7'], kimi: ['kimi-k2', 'k3'] };
  type Engine = keyof typeof models;
  /** What the choice reads; a model this console does not know by name shows its id. */
  const names: Record<string, string> = { 'gpt-6-sol': 'GPT-6 Sol', 'gpt-6.1-sol': 'GPT-6.1 Sol', 'claude-opus-5': 'Opus 5', 'claude-opus-5-5': 'Opus 5.5', 'grok-4.6': 'Grok 4.6', 'grok-4.7': 'Grok 4.7', 'kimi-k2': 'kimi-k2', k3: 'k3' };
  const flags: Record<Engine, boolean> = { codex: false, claude: false, grok: false, kimi: false };
  const writes: string[] = [];
  await page.route('**/admin/**', async route => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state");
    const json = (data: unknown) => route.fulfill({ json: data });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'owner', roles: ['owner'] }, capabilities: ['admin.read', 'settings.read', 'settings.manage', 'content.read'] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-10-16T00:00:00Z' } });
    if (path === '/admin/ws/info') return json({ enabled: false });
    if (path === '/admin/engines/state') return json({ engines: Object.keys(models).map(engine => ({ engine, enabled: true })) });
    if (path === '/admin/chatty/status') return json({ visible: false, engines: [] });
    const policy = path.match(/^\/admin\/model-policy\/(codex|claude|grok|kimi)$/);
    if (policy) {
      const engine = policy[1] as Engine;
      if (req.method() === 'PUT') { flags[engine] = req.postDataJSON().latest_only; writes.push(engine); }
      const [old, current] = models[engine];
      return json({ engine, latest_only: flags[engine], latest_models: [current], replacements: { [old!]: current, [current!]: current } });
    }
    const defaults = path.match(/^\/admin\/model-defaults\/(codex|claude|grok|kimi)$/);
    if (defaults) {
      const engine = defaults[1] as Engine;
      const [old, current] = models[engine];
      return json({ engine, model: flags[engine] ? current : old, ...(flags[engine] ? { stored_model: old } : {}), reasoning_effort: 'high', catalog: (flags[engine] ? [current] : [old, current]).map(model => ({ model, persistent_efforts: ['low', 'high'], default_effort: 'high' })) });
    }
    if (/\/config$/.test(path)) return json({ status: 'missing', revision: null, settings: {} });
    return json({});
  });
  await page.goto('/admin/engines');
  for (const engine of Object.keys(models) as Engine[]) {
    const [old, current] = models[engine];
    await page.getByRole('tab', { name: (engine === "kimi" ? "Kimi Code" : engine[0]!.toUpperCase() + engine.slice(1)) }).click();
    const toggle = page.locator(`#${engine}-model-policy`).getByRole('switch', { name: 'Only current models' });
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    const region = page.getByRole('region', { name: (engine === "kimi" ? "Kimi Code" : engine[0]!.toUpperCase() + engine.slice(1)), exact: true });
    const choice = region.getByRole('combobox', { name: 'Default model', exact: true });
    const offered = async () => { await choice.click(); const labels = await page.getByRole('option').allInnerTexts(); await page.keyboard.press('Escape'); await expect(page.getByRole('listbox')).toHaveCount(0); return labels.map(text => text.trim()); };
    await expect(choice).toHaveText(names[current!]!);
    // The older preference is kept and named, but no longer on offer.
    await expect(region).toContainText(`${names[old!]} is stored, but only current models may start.`);
    expect(await offered()).toEqual([names[current!]]);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(choice).toHaveText(names[old!]!);
    expect(await offered()).toEqual([names[old!], names[current!]]);
  }
  expect(writes).toEqual(['codex', 'codex', 'claude', 'claude', 'grok', 'grok', 'kimi', 'kimi']);
});

test('no switch shows a position before the server has said how it stands', async ({ page }) => {
  await installFixtures(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  for (const path of ['engines/state', 'model-policy/codex', 'cdx-silent', 'config']) await page.route(`**/admin/${path}`, async (route) => { await held; await route.fallback(); });
  await page.goto('/admin/engines?engine=codex');
  const region = page.getByRole('region', { name: 'Codex', exact: true });
  const rows = ['Codex', 'Only current models', 'Silent start', 'Async compaction'].map((name) => region.locator('[data-row]').filter({ has: page.getByText(name, { exact: true }) }).first());
  for (const row of rows) {
    await expect(row).toContainText('Loading…');
    await expect(row.getByRole('switch')).toHaveCount(0);
  }
  answer();
  for (const row of rows) {
    await expect(row.getByRole('switch')).toBeVisible();
    await expect(row).not.toContainText('Loading…');
  }
});
