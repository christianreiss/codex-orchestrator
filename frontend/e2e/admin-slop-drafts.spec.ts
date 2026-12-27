import { test, expect } from '@playwright/test';
import { answerDraft, CHATTY_RICH_EVENTS, installFixtures, LEAVE } from './admin-fixtures';
import { openChatty } from './chatty-fixtures';

for (const suggestion of [false, true]) {
  test(`Chatty preserves ${suggestion ? 'an unrelated composer draft after a suggestion' : 'text typed while sending'}`, async ({ page }) => {
    await installFixtures(page, path => {
      if (path === '/admin/chatty/status') return { visible: true, ready: true, enabled: true, engines: [{ engine: 'codex', ready: true, models: [], reason: null }] };
      if (path === '/admin/chatty/session') return { generation: 1, selection: { engine: null, model: null }, events: suggestion ? CHATTY_RICH_EVENTS : [], active: null, has_older: false };
      return undefined;
    });
    await page.route('**/admin/chatty/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }));
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    await page.route('**/admin/chatty/messages', async route => {
      started = true;
      await response;
      await route.fulfill({ json: { status: 'ok', data: { id: 'fixture-run', status: 'queued' } } });
    });
    await page.goto('/admin/hosts');
    await openChatty(page);
    const input = page.getByRole('textbox', { name: 'Message to Chatty' });
    await input.fill(suggestion ? 'Independent draft' : 'Submitted draft');
    if (suggestion) await page.getByRole('group', { name: 'Suggested follow-up questions' }).getByRole('button', { name: 'Ist console.example.test aktuell?' }).click();
    else await page.getByRole('button', { name: 'Send message' }).click();
    await expect.poll(() => started).toBe(true);
    if (!suggestion) await input.fill('Newer draft entered while waiting');
    release();
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await expect(input).toHaveValue(suggestion ? 'Independent draft' : 'Newer draft entered while waiting');
  });
}

test('AI generation locks its prompt and mode and ignores a canceled response', async ({ page }) => {
  await installFixtures(page);
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  await page.route('**/admin/skills/generate', async route => {
    started = true;
    await response;
    await route.fulfill({ json: { status: 'ok', data: { manifest: 'Obsolete generated manifest' } } });
  });
  await page.goto('/admin/library/skills/design-fixture');
  const manifest = page.getByRole('textbox', { name: 'Skill manifest' });
  const original = await manifest.inputValue();
  await page.getByRole('button', { name: 'AI assist', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'AI assist', exact: true });
  const prompt = dialog.getByRole('textbox', { name: 'What agents should be able to do with it, and when' });
  await prompt.fill('Original generation prompt');
  await dialog.getByRole('button', { name: 'Generate manifest', exact: true }).click();
  await expect.poll(() => started).toBe(true);
  await expect(prompt).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Ask about this skill' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  release();
  await expect(manifest).toHaveValue(original);
  await page.getByRole('button', { name: 'AI assist', exact: true }).click();
  await expect(prompt).toBeEnabled();
  await prompt.fill('Next generation prompt');
  await expect(prompt).toHaveValue('Next generation prompt');
  await expect(manifest).toHaveValue(original);
});

test('project discard restores both baselines and invalidates delayed assistance', async ({ page }) => {
  await installFixtures(page);
  await page.goto('/admin/projects/fleet-console');
  const about = page.getByRole('button', { name: 'About', exact: true });
  await about.click();
  const dialog = page.getByRole('dialog', { name: 'Project details' });
  const title = dialog.getByRole('textbox', { name: 'Title', exact: true });
  const roster = dialog.getByRole('textbox', { name: 'Roster', exact: true });
  // The roster is read as text until somebody edits it.
  const editRoster = dialog.getByRole('button', { name: 'Edit roster', exact: true });
  await title.fill('Discarded project title');
  await editRoster.click();
  await roster.fill('Discarded roster');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await answerDraft(page, 'Discard the changes to the project details?', 'Keep editing');
  await expect(title).toHaveValue('Discarded project title');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await answerDraft(page, 'Discard the changes to the project details?', 'Discard');
  await expect(dialog).toBeHidden();
  await about.click();
  await expect(title).toHaveValue('Fleet console');
  await editRoster.click();
  await expect(roster).toHaveValue('# Roster\n- @operator — owner');
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  await page.route('**/admin/projects/fleet-console/assist', async route => {
    started = true;
    await response;
    await route.fulfill({ json: { status: 'ok', data: { about: { title: 'Obsolete assist title' } } } });
  });
  await dialog.getByRole('button', { name: 'AI assist', exact: true }).click();
  await expect.poll(() => started).toBe(true);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await about.click();
  release();
  await expect(dialog.getByRole('button', { name: 'AI assist', exact: true })).toBeEnabled();
  await expect(title).toHaveValue('Fleet console');
});

test('quota edits replace saved feedback with dirty state and guard navigation', async ({ page }) => {
  const policy = { unlimited: false, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: false, long_auto_resume: false };
  await installFixtures(page, path => path.startsWith('/admin/quota-policy/') ? { defaults: policy, override: null, effective: policy, emulation: { enabled: false, window_hours: 5, action: 'suggest_pause', auto_resume: false } } : undefined);
  await page.goto('/admin/limits#quota-policy-codex');
  const form = page.getByRole('form', { name: 'Codex quota policy', exact: true });
  const threshold = form.getByRole('spinbutton', { name: 'Warning threshold (%)' }).first();
  // Nothing edited: nothing to store.
  await expect(form.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await threshold.fill('90');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByText('Saved', { exact: true })).toBeVisible();
  await threshold.fill('80');
  await expect(form.getByText('Unsaved changes', { exact: true })).toBeVisible();
  await expect(form.getByText('Saved', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Hosts', exact: true }).first().click();
  await answerDraft(page, LEAVE, 'Keep editing');
  await expect(page).toHaveURL(/\/admin\/limits/);
  await expect(threshold).toHaveValue('80');
});

for (const fails of [false, true]) {
  test(`Chatty preserves text typed during a ${fails ? 'failed' : 'successful'} conversation reset`, async ({ page }) => {
    await installFixtures(page, path => {
      if (path === '/admin/chatty/status') return { visible: true, ready: true, enabled: true, engines: [{ engine: 'codex', ready: true, models: [], reason: null }] };
      if (path === '/admin/chatty/session') return { generation: 1, selection: { engine: null, model: null }, events: CHATTY_RICH_EVENTS, active: null, has_older: false };
      return undefined;
    });
    await page.route('**/admin/chatty/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }));
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    await page.route('**/admin/chatty/conversations/1', async route => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      started = true;
      await response;
      await route.fulfill({ status: fails ? 500 : 200, json: fails ? { status: 'error', message: 'Reset failed' } : { status: 'ok', data: {} } });
    });
    await page.goto('/admin/hosts');
    await openChatty(page);
    const input = page.getByRole('textbox', { name: 'Message to Chatty' });
    await input.fill('Text before reset');
    // Deleting asks once, then runs; New chat keeps the conversation and is covered in admin-chatty.
    await page.getByRole('button', { name: 'More Chatty actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete conversation…', exact: true }).click();
    await page.getByRole('button', { name: 'Delete conversation', exact: true }).click();
    await expect.poll(() => started).toBe(true);
    await input.fill('New text typed while reset was pending');
    release();
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await expect(input).toHaveValue('New text typed while reset was pending');
    if (fails) await expect(page.getByText('Reset failed', { exact: true })).toBeVisible();
  });
}
