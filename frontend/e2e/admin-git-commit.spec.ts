import { pick } from "./admin-fixtures";
import { ownerStream } from "./owner-stream";
import { expect, test, type Page } from '@playwright/test';

type Settings = { message_style: 'short' | 'long'; ai_attribution: boolean };
function state() {
  return { settings: { message_style: 'short', ai_attribution: false } as Settings, writes: [] as Settings[], fail: false };
}
/** Commit-settings reads and a "settings changed" event per page, to tell when the owner stream has settled. */
const reads = new WeakMap<Page, number>();
const changed = new WeakMap<Page, () => Promise<void>>();

/**
 * Opens the settings once the owner stream has connected and its resync refetch has answered. The
 * controls are disabled while the settings refetch, which closes a menu opened just before; under
 * load the stream connects late and a first pick could land in that refetch. The stream keeps its
 * order, so once an event sent now has caused a read, everything before it is through.
 */
async function open(page: Page, editable = true) {
  await page.goto('/admin/git-director?view=settings');
  await expect(page.getByLabel('Message length', { exact: true })).toBeVisible();
  const before = reads.get(page) ?? 0;
  await changed.get(page)!();
  await expect.poll(() => reads.get(page) ?? 0).toBeGreaterThan(before);
  if (editable) await expect(page.getByLabel('Message length', { exact: true })).toBeEnabled();
}

async function fixture(page: Page, shared: ReturnType<typeof state>, manage = true) {
  let emit: ((data: string) => void) | undefined;
  await page.routeWebSocket('**/commit-ws', (ws) => { ownerStream(ws); emit = (data) => ws.send(data); });
  await page.route('**/admin/**', (route) => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true,
      user: { id: 1, username: 'operator', roles: [manage ? 'owner' : 'viewer'] },
      capabilities: ['admin.read', 'git_director.read', ...(manage ? ['git_director.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true,
      checks: [], next_actions: [], wizard: { completed_at: '2026-10-09T08:00:00Z', dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: true, url: new URL('/commit-ws', req.url()).href.replace(/^http/, 'ws') });
    if (path === '/admin/git-director/state') return json({ enabled: false, model: 'test', clones: 0, worktrees: 0, updated_at: null });
    if (path === '/admin/git-director') return json({ clones: [] });
    if (path === '/admin/git-director/commit-settings') {
      if (req.method() === 'GET') reads.set(page, (reads.get(page) ?? 0) + 1);
      if (req.method() === 'POST') {
        const payload = req.postDataJSON() as Settings;
        shared.writes.push(payload);
        if (shared.fail) return json({ status: 'error', message: 'Save failed' }, 503);
        shared.settings = payload;
      }
      return json({ status: 'ok', data: shared.settings });
    }
    return json({});
  });
  const refresh = async () => {
    await expect.poll(() => Boolean(emit)).toBe(true);
    emit!(JSON.stringify({ type: 'settings.changed', payload: { key: 'git_commit_settings' }, ts: new Date().toISOString() }));
  };
  changed.set(page, refresh);
  return refresh;
}

test('saves all combinations and previews each engine with the Director disabled', async ({ page }) => {
  const shared = state();
  await fixture(page, shared);
  await open(page);
  const card = page.locator('#git-commit-messages');
  const style = card.getByLabel('Message length', { exact: true });
  const attribution = card.getByRole('switch', { name: 'AI attribution', exact: true });
  await expect(style).toHaveText('Short');
  await expect(attribution).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Enable git merges' })).not.toBeChecked();
  for (const message_style of ['long', 'short'] as const) {
    await pick(page, style, message_style === 'long' ? 'Long' : 'Short');
    await expect(style).toHaveText(message_style === 'long' ? 'Long' : 'Short');
    await expect(style).toBeEnabled();
    for (const ai_attribution of [true, false]) {
      await attribution.click();
      await expect(attribution).toBeChecked({ checked: ai_attribution });
      await expect(attribution).toBeEnabled();
      for (const engine of ['Codex', 'Claude', 'Grok', 'Kimi Code']) {
        await pick(page, card.getByLabel('Engine', { exact: true }), engine);
        const preview = card.getByLabel('Commit preview');
        await expect(preview).toHaveText('Fix stale host status'
          + (message_style === 'long' ? '\n\nRefresh host status after configuration changes so the dashboard shows the current state.' : '')
          + (ai_attribution ? `\n\nAI-Assisted-By: ${engine}` : ''), { useInnerText: true });
      }
    }
  }
  expect(shared.writes).toContainEqual({ message_style: 'long', ai_attribution: true });
  expect(shared.writes).toContainEqual({ message_style: 'short', ai_attribution: false });
  await page.reload();
  await expect(style).toHaveText('Short');
  await expect(attribution).not.toBeChecked();
});

test('failed saves restore controls; another tab receives settings updates', async ({ page, context }) => {
  const shared = state();
  await fixture(page, shared);
  const other = await context.newPage();
  const refreshOther = await fixture(other, shared);
  await open(page);
  const style = page.getByLabel('Message length', { exact: true });
  await expect(style).toBeEnabled();
  await open(other);
  await expect(other.getByLabel('Message length', { exact: true })).toBeEnabled();
  shared.fail = true;
  await pick(page, style, 'Long');
  await expect(page.locator('#git-commit-messages')).toContainText('Save failed');
  await expect(style).toHaveText('Short');
  await expect(style).toBeEnabled();
  await page.getByRole('switch', { name: 'AI attribution', exact: true }).click();
  await expect.poll(() => shared.writes.length).toBe(2);
  await expect(page.getByRole('switch', { name: 'AI attribution', exact: true })).not.toBeChecked();
  shared.fail = false;
  await expect(style).toBeEnabled();
  await pick(page, style, 'Long');
  await expect(style).toHaveText('Long');
  await refreshOther();
  await expect(other.getByLabel('Message length', { exact: true })).toHaveText('Long');
});

test('read-only users see disabled settings and previews on mobile', async ({ page }) => {
  const shared = state();
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, shared, false);
  await open(page, false);
  await expect(page.getByLabel('Message length', { exact: true })).toBeDisabled();
  await expect(page.getByRole('switch', { name: 'AI attribution', exact: true })).toBeDisabled();
  await pick(page, page.getByLabel('Engine', { exact: true }), 'Grok');
  await expect(page.getByLabel('Commit preview')).toBeVisible();
  expect(shared.writes).toEqual([]);
});
