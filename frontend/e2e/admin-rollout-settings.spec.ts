import { expect, test, type Page } from '@playwright/test';
import { fixture as adminFixture, SECTION_FIXTURES } from './admin-fixtures';

type Posts = Array<{ path: string; body: unknown }>;

async function fixture(page: Page, opts: { manage?: boolean; failHalt?: boolean; failEnabled?: boolean } = {}) {
  const manage = opts.manage ?? true;
  const state = { enabled: false, source: 'env' as 'env' | 'setting', status: 'active' as 'active' | 'halted' | 'complete', stage: 0 };
  const posts: Posts = [];
  // The names the server gives its default stages (stageLabel in api/src/services/wrapper-rollout.ts).
  const stages = ['canary', '10%', '50%', '100%'];
  // Host 1 tries new versions first and is the only one that has this one; each later stage adds hosts of its own.
  const added = [[1], [2], [3], [4, 5]];
  const admitted = () => added.slice(0, state.stage + 1).flat();
  const rollout = () => ({
    enabled: state.enabled, enabled_source: state.source,
    settings: { stages, soak_minutes: 30 },
    hosts: added.flat().map((id) => ({ id, canary: id === 1, excluded: false, running: id === 1 ? '1.2.0' : '1.1.0', admitted: admitted().includes(id) })),
    rollout: {
      id: 'r1', target_version: '1.2.0', from_version: '1.1.0', stage_index: state.stage, stage: stages[state.stage] ?? 'done', next_stage: stages[state.stage + 1] ?? null,
      stage_started_at: '2026-11-12T08:00:00Z', soak_minutes: 30, soak_ends_at: '2026-11-12T08:30:00Z', status: state.status,
      halted_reason: state.status === 'halted' ? 'halted by operator' : null, admitted_host_ids: admitted(), stage_host_ids: added[state.stage] ?? [], confirmed_host_ids: [1], started_at: '2026-11-12T08:00:00Z', history: [],
    },
  });
  await page.route('**/admin/**', route => {
    const req = route.request();
    if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: [manage ? 'owner' : 'viewer'] }, capabilities: ['admin.read', 'settings.read', 'hosts.read', ...(manage ? ['hosts.manage', 'settings.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: '2026-10-09T08:00:00Z', dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: false });
    if (path === '/admin/wrapper/rollout') return json(rollout());
    if (path === '/admin/wrapper/rollout/enabled' && req.method() === 'POST') {
      posts.push({ path, body: req.postDataJSON() });
      if (opts.failEnabled) return json({ status: 'error', message: 'Setting store unavailable' }, 503);
      state.enabled = req.postDataJSON().enabled; state.source = 'setting';
      return json({ enabled: state.enabled, source: state.source });
    }
    if (path.startsWith('/admin/wrapper/rollout/') && req.method() === 'POST') {
      posts.push({ path, body: req.postDataJSON() });
      if (opts.failHalt) return json({ status: 'error', message: 'Rollout is locked by another operator' }, 409);
      const action = path.split('/').at(-1);
      if (action === 'promote') state.stage += 1;
      if (action === 'complete') state.stage = stages.length;
      state.status = action === 'halt' ? 'halted' : state.stage >= stages.length ? 'complete' : 'active';
      return json(rollout());
    }
    if (path === '/admin/communicator/api-version') return json({ api_version: 1, min_api: 1, default_min_api: 1, override_min_api: null, override_updated_at: null, clients: { hosts: { observed: 0, below_min: 0, below_current: 0, at_current: 0, unreported: 0 }, communicators: { observed: 0, below_min: 0, below_current: 0, at_current: 0, unreported: 0 } } });
    return json(SECTION_FIXTURES.has(path) ? adminFixture(path) : {});
  });
  return { state, posts };
}

test('the rollout switch is stored and says where its value comes from', async ({ page }) => {
  const f = await fixture(page);
  await page.goto('/admin/settings#cxx-rollout');
  await expect(page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('link', { name: 'Updates', exact: true })).toHaveAttribute('aria-current', 'page');
  const toggle = page.getByRole('switch', { name: 'Staged releases' });
  await expect(toggle).not.toBeChecked();
  // Where the value comes from stands behind the row's info mark.
  const origin = page.getByRole('tooltip').filter({ hasText: "This is the server's default" });
  await page.getByRole('button', { name: 'About Staged releases' }).focus();
  await expect(origin).toBeVisible();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(f.posts).toEqual([{ path: '/admin/wrapper/rollout/enabled', body: { enabled: true } }]);
  await expect(page.locator('#wrapper-rollout').getByRole('status')).toHaveText('Saved: Staged releases');
  await page.getByRole('button', { name: 'About Staged releases' }).focus();
  await expect(page.getByRole('tooltip').filter({ hasText: 'A stage needs one of its own hosts' })).toBeVisible();
  await expect(origin).toHaveCount(0);
  // The old "set an environment variable" instruction is gone.
  await expect(page.locator('#cxx-rollout')).not.toContainText('CXX_WRAPPER_ROLLOUT_ENABLED=');
});

test('halting asks first and a failure stays in the dialog', async ({ page }) => {
  const f = await fixture(page, { failHalt: true });
  f.state.enabled = true; f.state.source = 'setting';
  await page.goto('/admin/settings?group=rollout');
  await page.getByRole('button', { name: 'Halt', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Halt this rollout?' });
  await expect(dialog).toBeVisible();
  expect(f.posts).toEqual([]);
  await dialog.getByRole('button', { name: 'Halt rollout' }).click();
  await expect(dialog).toContainText('Rollout is locked by another operator');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
});

test('the stages and every question use the words of the page', async ({ page }) => {
  const f = await fixture(page);
  f.state.enabled = true; f.state.source = 'setting';
  await page.goto('/admin/settings?group=rollout');
  const group = page.locator('#cxx-rollout'), progress = page.getByTestId('rollout-progress');
  const button = (name: string) => progress.getByRole('button', { name, exact: true });
  const ask = async (name: string, title: string) => {
    await button(name).press('Enter');
    const dialog = page.getByRole('dialog', { name: title });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText(/soak|\bwave|canary|manifest|admitted|\bbuild\b/i);
    return dialog;
  };
  await expect(group).toContainText('Hosts that try new versions first: 1 of 5. Each stage waits 30 minutes.');
  const steps = progress.getByRole('list', { name: 'Rollout stages' }).getByRole('listitem');
  await expect(steps).toHaveText([/^\s*First hosts/, /^\s*10% of the rest/, /^\s*50% of the rest/, /^\s*All hosts/]);
  await expect(steps.nth(0)).toContainText('1 of 1 on the new version · next stage from');
  await expect(group).not.toContainText(/soak|\bwave|canary|manifest/i);

  // A halt does not stop the hosts that were already offered the version, and says so.
  let dialog = await ask('Halt', 'Halt this rollout?');
  await expect(dialog).toContainText('Hosts that were already offered 1.2.0 keep it or can still install it.');
  await dialog.getByRole('button', { name: 'Halt rollout' }).press('Enter');
  await expect(progress).toContainText('Rollout halted.');
  await expect(button('Resume')).toBeFocused();
  dialog = await ask('Next stage now', 'Go on to 10% of the rest now?');
  await expect(dialog).toContainText('This also ends the halt.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  dialog = await ask('Resume', 'Resume this rollout?');
  await expect(dialog).toContainText("The next stage follows when it is over and one of this stage's hosts runs 1.2.0.");
  await dialog.getByRole('button', { name: 'Resume rollout' }).click();
  await expect(button('Halt')).toBeVisible();

  // Hosts refuse a lower number, so the way back is a new one.
  dialog = await ask('Release to all now', 'Release to every host now?');
  await expect(dialog).toContainText('To go back, publish the earlier version again under a higher number.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  for (const next of ['10% of the rest', '50% of the rest', 'all hosts']) {
    dialog = await ask('Next stage now', `Go on to ${next} now?`);
    await expect(dialog).toContainText('even if none of its hosts runs 1.2.0 yet');
    // Pressed twice at once: the second one must not go on by another stage.
    await dialog.getByRole('button', { name: `Go on to ${next}`, exact: true }).evaluate((element: HTMLButtonElement) => { element.click(); element.click(); });
    await expect(dialog).toHaveCount(0);
    await expect(progress).toContainText('The next stage has started.');
    await expect(button(next === 'all hosts' ? 'Finish now' : 'Next stage now')).toBeFocused();
    // A stage waits for a host of its own; the one from the first stage does not count here.
    await expect(progress.locator('[aria-current="step"]')).toContainText(next === 'all hosts' ? '0 of 2 on the new version · can finish from' : '0 of 1 on the new version · next stage from');
  }
  await expect(button('Release to all now')).toHaveCount(0);
  dialog = await ask('Finish now', 'Finish this rollout now?');
  await dialog.getByRole('button', { name: 'Finish rollout' }).click();
  await expect(progress).toContainText('1.1.0 → 1.2.0 is released to every host');
  await expect(progress).toContainText('Rollout finished.');
  expect(f.posts.map(({ path }) => path.split('/').at(-1))).toEqual(['halt', 'resume', 'promote', 'promote', 'promote', 'promote']);
});

test('read-only operators see the permission instead of an editable switch', async ({ page }) => {
  await fixture(page, { manage: false });
  await page.goto('/admin/settings?group=rollout');
  await expect(page.getByRole('switch', { name: 'Staged releases' })).toBeDisabled();
  await expect(page.locator('#wrapper-rollout')).toContainText('Changes need hosts.manage.');
  await expect(page.getByRole('button', { name: 'Halt', exact: true })).toBeDisabled();
});

test('a failed switch save shows the error at the control and keeps the server value', async ({ page }) => {
  const f = await fixture(page, { failEnabled: true });
  await page.goto('/admin/settings?group=rollout');
  const toggle = page.getByRole('switch', { name: 'Staged releases' });
  await toggle.click();
  await expect(page.locator('#wrapper-rollout')).toContainText('Not saved: Setting store unavailable');
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  expect(f.posts).toHaveLength(1);
});

test('turning staging off during a live rollout asks first', async ({ page }) => {
  const f = await fixture(page);
  f.state.enabled = true; f.state.source = 'setting';
  await page.goto('/admin/settings?group=rollout');
  await page.getByRole('switch', { name: 'Staged releases' }).click();
  const dialog = page.getByRole('dialog', { name: 'Stop staging new releases?' });
  await expect(dialog).toBeVisible();
  expect(f.posts).toEqual([]);
  // A cancelled question leaves the switch where the server has it.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('switch', { name: 'Staged releases' })).toBeChecked();
  await page.getByRole('switch', { name: 'Staged releases' }).click();
  await dialog.getByRole('button', { name: 'Turn staging off' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Staged releases' })).toBeFocused();
  expect(f.posts).toEqual([{ path: '/admin/wrapper/rollout/enabled', body: { enabled: false } }]);
  await expect(page.getByRole('switch', { name: 'Staged releases' })).not.toBeChecked();
});
