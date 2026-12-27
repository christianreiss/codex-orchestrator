import { answerDraft, LEAVE, pick } from "./admin-fixtures";
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { FeedbackItem, FeedbackConfiguration } from '../src/lib/api/feedback';

const id = '00000000-0000-4000-8000-000000000061';
const stamp = '2026-10-12T08:00:00.000Z';
async function fixture(page: Page, manage = true, userMode = false) {
  let enabled = false;
  let configuration: FeedbackConfiguration = { mode: userMode ? 'user' : 'source_developer', auto_publish: false,
    runner_enabled: false, engine: null, model: null, token_configured: false, revision: 'initial', repository: 'christianreiss/codex-orchestrator' };
  let item: FeedbackItem = {
    id, title: 'Wrapper manifest parsing fails', type: 'bug', priority: 'high', component: 'wrapper',
    status: 'open', version: 1, report: { description: 'Original reproduction evidence', actual: 'Parser throws', expected: 'Manifest loads' },
    source: { host_id: 32, engine: 'codex' }, claim_owner: null as Record<string, unknown> | null,
    claim_expires_at: null as string | null, result: null as Record<string, unknown> | null,
    deployment: 'unknown', deployment_ref: null as string | null, duplicate_of: null,
    created_at: stamp, updated_at: stamp,
  };
  if (userMode) item.pipeline = { version_state: 'old_version', review_state: 'needs_retest', delivery_state: 'local',
    created_commit: 'a'.repeat(40), tested_commit: 'a'.repeat(40), upstream_commit: 'b'.repeat(40),
    github_url: null, github_issue_number: null, reason: 'old_version: update and retest before publishing',
    checked_at: null, next_attempt_at: null, updated_at: stamp, evidence_urls: [], probe: null, baseline: null, retest: null };
  const events: Record<string, unknown>[] = [{ id: 'event1', version: 1, action: 'submitted', actor: item.source, detail: { report: item.report }, created_at: stamp }];
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  await page.route('**/admin/**', async (route) => {
    const req = route.request();
    if (req.resourceType() === 'document' || !req.headers().accept?.includes('application/json')) return route.continue();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    if (path === '/admin/auth/status') return json({ authenticated: true, enforced: true, user: { id: 1, username: 'operator', roles: ['owner'] }, capabilities: ['admin.read', 'feedback.read', ...(manage ? ['feedback.manage'] : [])] });
    if (path === '/admin/setup/status') return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: stamp, dismissed_at: null } });
    if (path === '/admin/ws/info') return json({ enabled: false });
    if (req.method() === 'POST') {
      const body = req.postDataJSON(); writes.push({ path, body });
      if (path === '/admin/feedback/configuration') {
        configuration = { ...configuration, ...body.config, revision: 'saved', token_configured: Boolean(body.token) };
        return json(configuration);
      }
      if (path === `/admin/feedback/${id}/recheck`) {
        item = { ...item, version: item.version + 1, pipeline: { ...item.pipeline!, version_state: 'recent', review_state: 'new', delivery_state: 'sent',
          tested_commit: 'b'.repeat(40), github_issue_number: 42, github_url: 'https://github.com/christianreiss/codex-orchestrator/issues/42', reason: 'Publication confirmed on GitHub' } };
        return json({ queued: true });
      }
      if (path === '/admin/feedback/state') { enabled = body.enabled; return json({ enabled }); }
      if (path === '/admin/feedback') { item = { ...item, ...body, report: body }; return json({ feedback: item, replayed: false }); }
      if (path === `/admin/feedback/${id}/claim`) {
        item = { ...item, status: 'open', version: item.version + 1, claim_owner: null, claim_expires_at: null };
        return json({ feedback: item });
      }
      if (body.expected_version !== item.version) return json({ status: 'error', message: 'Feedback changed; read current version before updating', code: 'feedback_version_conflict' }, 409);
      item = { ...item, ...body, version: item.version + 1 };
      if (body.status === 'resolved') { item.result = { resolution: body.resolution, fix_ref: body.fix_ref, verification: body.verification }; item.deployment = body.deployment ?? 'not_deployed'; }
      events.push({ id: `event${item.version}`, version: item.version, action: 'updated', actor: { admin_user_id: 1 }, detail: body, created_at: stamp });
      return json({ feedback: item });
    }
    if (path === '/admin/feedback/state') return json({ enabled });
    if (path === '/admin/feedback/configuration') return json(configuration);
    if (path === '/admin/feedback/summary') return json({ open: item.status === 'open' ? 1 : 0, in_progress: item.status === 'in_progress' ? 1 : 0, blocked: item.status === 'blocked' ? 1 : 0 });
    if (path === '/admin/feedback') {
      const status = url.searchParams.get('status'); const query = url.searchParams.get('query');
      const matches = (!status || status.split(',').includes(item.status)) && (!query || item.title.includes(query));
      return json({ feedback: matches ? [item] : [], next_offset: null });
    }
    if (path === `/admin/feedback/${id}`) return json({ feedback: item, events });
    return json({});
  });
  return { writes, bump: () => { item.version += 1; }, block: () => { item = { ...item, status: 'blocked' }; }, claim: () => {
    item = { ...item, status: 'in_progress', claim_owner: { host_id: 32, engine: 'grok' }, claim_expires_at: '2099-10-12T10:00:00.000Z' };
  } };
}

const openOptions = (page: Page) => page.getByRole('button', { name: 'Feedback options', exact: true }).click();

test('activation, triage, evidence, verified fix and separate deployment', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/reports');
  await openOptions(page);
  const agents = page.getByRole('switch', { name: 'Enable agent reports' });
  await expect(agents).not.toBeChecked();
  await agents.click();
  await expect(agents).toBeChecked();
  expect(writes[0]).toEqual({ path: '/admin/feedback/state', body: { enabled: true } });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Wrapper manifest parsing fails/ }).click();
  const report = page.getByRole('dialog', { name: 'Wrapper manifest parsing fails' });
  await expect(report.getByText('Original reproduction evidence', { exact: true })).toBeVisible();
  await report.getByRole('button', { name: 'Add note', exact: true }).click();
  await report.getByLabel('Note', { exact: true }).fill('Reproduced on all three engines');
  await report.getByRole('button', { name: 'Save note', exact: true }).click();
  const history = report.getByRole('region', { name: 'History' });
  await expect(history).toContainText('You added a note');
  await expect(history).toContainText('Reproduced on all three engines');
  await report.getByRole('button', { name: 'Resolve', exact: true }).click();
  // Nothing is sent while something is missing: each field says what, and the first one has the focus.
  await report.getByRole('button', { name: 'Mark as resolved', exact: true }).click();
  await expect(report.getByText('Say what fixes it.')).toBeVisible();
  await expect(report.getByText('Say how it was checked.')).toBeVisible();
  await expect(report.getByLabel('Resolution', { exact: true })).toBeFocused();
  await report.getByLabel('Resolution', { exact: true }).fill('Corrected manifest parser');
  await report.getByLabel('Fix reference', { exact: true }).fill('commit:abc123');
  await report.getByLabel('Verification', { exact: true }).fill('Regression test and builds passed');
  await report.getByRole('button', { name: 'Mark as resolved', exact: true }).click();
  await expect(report.getByText('Deployment: not deployed', { exact: true })).toBeVisible();
  // A resolved report offers its deployment next, as a step of its own.
  await report.getByRole('button', { name: 'Record deployment', exact: true }).click();
  await expect(report.getByRole('combobox', { name: 'Deployment' })).toHaveText('Deployed');
  await report.getByLabel('Deployment reference').fill('release:v1');
  await report.getByRole('button', { name: 'Save deployment', exact: true }).click();
  await expect(report.getByText('Deployment: deployed · release:v1', { exact: true })).toBeVisible();
  // Each step sends only what it changes, against the version it was made for.
  const updates = writes.filter((w) => w.path === `/admin/feedback/${id}`).map((w) => w.body);
  expect(updates).toEqual([
    { expected_version: 1, note: 'Reproduced on all three engines' },
    { expected_version: 2, status: 'resolved', resolution: 'Corrected manifest parser', fix_ref: 'commit:abc123', verification: 'Regression test and builds passed' },
    { expected_version: 3, deployment: 'deployed', deployment_ref: 'release:v1' },
  ]);
  await page.screenshot({ path: test.info().outputPath('cxx-feedback-desktop.png'), animations: 'disabled', fullPage: true });
});

test('the rarer steps ask for what they need and send only that', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/reports');
  await page.getByRole('button', { name: /Wrapper manifest parsing fails/ }).click();
  const report = page.getByRole('dialog', { name: 'Wrapper manifest parsing fails' });
  const step = async (name: string) => {
    await report.getByRole('button', { name: 'More steps' }).click();
    await page.getByRole('menuitem', { name }).click();
  };
  // Deleting is only for closed reports.
  await report.getByRole('button', { name: 'More steps' }).click();
  await expect(page.getByRole('menuitem', { name: 'Edit…' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Delete report…' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await step('Ask for a decision…');
  await report.getByLabel('What has to be decided', { exact: true }).fill('Keep the old format?');
  await report.getByRole('button', { name: 'Ask for a decision', exact: true }).click();
  await expect(report.getByText('Needs a decision', { exact: true })).toBeVisible();
  await report.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(report.getByText('Open', { exact: true })).toBeVisible();
  await step('Edit…');
  await report.getByLabel('Component', { exact: true }).fill('installer');
  await report.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(report.getByText('installer', { exact: true })).toBeVisible();
  await step('Mark as duplicate…');
  await report.getByLabel('ID of the first report').fill('00000000-0000-4000-8000-000000000012');
  await report.getByRole('button', { name: 'Mark as duplicate', exact: true }).click();
  await expect(report.getByText('Duplicate', { exact: true })).toBeVisible();
  await step('Delete report…');
  await expect(page.getByRole('dialog', { name: 'Delete this report?' })).toContainText('every report marked as its duplicate');
  expect(writes.map((w) => w.body)).toEqual([
    { expected_version: 1, status: 'blocked', reason: 'Keep the old format?' },
    { expected_version: 2, status: 'open' },
    { expected_version: 3, component: 'installer' },
    { expected_version: 4, status: 'duplicate', duplicate_of: '00000000-0000-4000-8000-000000000012' },
  ]);
});

test('a refused step keeps its error to itself, and an outcome can be corrected later', async ({ page }) => {
  const { writes } = await fixture(page);
  let refuse = true;
  await page.route(`**/admin/feedback/${id}`, (route) => refuse && route.request().method() === 'POST'
    ? route.fulfill({ status: 503, json: { status: 'error', message: 'The database did not answer in time.' } })
    : route.fallback());
  await page.goto('/admin/reports');
  await page.getByRole('button', { name: /Wrapper manifest parsing fails/ }).click();
  const report = page.getByRole('dialog', { name: 'Wrapper manifest parsing fails' });
  await report.getByRole('button', { name: 'Add note', exact: true }).click();
  await report.getByLabel('Note', { exact: true }).fill('Seen again');
  await report.getByRole('button', { name: 'Save note', exact: true }).click();
  const failure = (step: string) => report.getByRole('form', { name: step, exact: true }).getByText('The database did not answer in time.');
  await expect(failure('Add note')).toBeVisible();
  await report.getByRole('button', { name: 'Cancel', exact: true }).click();
  await report.getByRole('button', { name: 'Resolve', exact: true }).click();
  await expect(report.getByLabel('Resolution', { exact: true })).toBeFocused();
  await expect(failure('Resolve')).toHaveCount(0);

  refuse = false;
  await report.getByLabel('Resolution', { exact: true }).fill('Corrected manifest parser');
  await report.getByLabel('Fix reference', { exact: true }).fill('commit:abc123');
  await report.getByLabel('Verification', { exact: true }).fill('Regression test passed');
  await report.getByRole('button', { name: 'Mark as resolved', exact: true }).click();
  // Without reopening it, which would forget the deployment too.
  await report.getByRole('button', { name: 'More steps' }).click();
  await page.getByRole('menuitem', { name: 'Correct the outcome…' }).click();
  await expect(report.getByLabel('Resolution', { exact: true })).toHaveValue('Corrected manifest parser');
  await report.getByLabel('Fix reference', { exact: true }).fill('commit:def456');
  await report.getByRole('button', { name: 'Save outcome', exact: true }).click();
  await expect(report.getByLabel('Fix reference', { exact: true })).toHaveCount(0);
  expect(writes.map((w) => w.body)).toEqual([
    { expected_version: 1, status: 'resolved', resolution: 'Corrected manifest parser', fix_ref: 'commit:abc123', verification: 'Regression test passed' },
    { expected_version: 2, status: 'resolved', resolution: 'Corrected manifest parser', fix_ref: 'commit:def456', verification: 'Regression test passed' },
  ]);
});

test('leaving the page asks before a new report is dropped', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/reports');
  await page.getByRole('button', { name: 'New report', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'New report' });
  await sheet.getByLabel('Title', { exact: true }).fill('Missing MCP feature');
  await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
  await answerDraft(page, 'Discard the new report?', 'Keep editing');
  await expect(sheet.getByLabel('Title', { exact: true })).toHaveValue('Missing MCP feature');
  // Put aside, the draft is out of sight and still there.
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await page.getByRole('link', { name: 'Overview', exact: true }).first().click();
  await answerDraft(page, LEAVE, 'Keep editing');
  await expect(page).toHaveURL(/\/admin\/reports$/);
  await page.getByRole('button', { name: 'New report', exact: true }).click();
  await expect(sheet.getByLabel('Title', { exact: true })).toHaveValue('Missing MCP feature');
  await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
  await answerDraft(page, 'Discard the new report?', 'Discard');
  await expect(sheet).toHaveCount(0);
});

test('GitHub settings require explicit engine/model and persist automatic-publication opt-in without returning the token', async ({ page }) => {
  const { writes } = await fixture(page);
  await page.goto('/admin/reports');
  await openOptions(page);
  const options = page.getByRole('dialog', { name: 'Feedback options' });
  await pick(page, options.getByRole('combobox', { name: 'Reports go to' }), 'This inbox and GitHub');
  // Turning the checks on without an engine and a model opens the choice; nothing is saved before both are there.
  const checks = options.getByRole('switch', { name: 'Automatic checks' });
  await checks.click();
  await expect(checks).not.toBeChecked();
  const turnOn = options.getByRole('button', { name: 'Turn on checks', exact: true });
  await expect(turnOn).toBeDisabled();
  await pick(page, options.getByRole('combobox', { name: 'Engine' }), 'Claude');
  await expect(turnOn).toBeDisabled();
  await options.getByLabel('Model', { exact: true }).fill('fixture-model');
  await turnOn.click();
  await expect(checks).toBeChecked();
  await options.getByRole('button', { name: 'GitHub access', exact: true }).click();
  await options.getByLabel('GitHub token', { exact: true }).fill('test-only-not-a-real-token');
  await options.getByRole('button', { name: 'Store token', exact: true }).click();
  await expect(options.getByLabel('GitHub token', { exact: true })).toHaveValue('');
  // Publishing is public, so it asks once more.
  await options.getByRole('switch', { name: 'Publish automatically' }).click();
  await page.getByRole('dialog', { name: 'Publish reports automatically?' }).getByRole('button', { name: 'Publish automatically', exact: true }).click();
  await expect(options.getByRole('switch', { name: 'Publish automatically' })).toBeChecked();
  const saves = writes.filter((w) => w.path === '/admin/feedback/configuration').map((w) => w.body);
  expect(saves[0]).toEqual({ expected_revision: 'initial', config: { mode: 'user', runner_enabled: false, auto_publish: false, engine: null, model: null } });
  expect(saves.at(-1)).toEqual({ expected_revision: 'saved', config: { mode: 'user', runner_enabled: true, auto_publish: true, engine: 'claude', model: 'fixture-model' } });
  expect(saves.filter((body) => 'token' in body)).toHaveLength(1);
});

test('User reports retain separate version/review/delivery state and show confirmed publication after checking', async ({ page }) => {
  await fixture(page, true, true);
  await page.goto('/admin/reports');
  await page.getByRole('button', { name: /Wrapper manifest parsing fails/ }).click();
  const review = page.getByRole('region', { name: 'GitHub review' });
  await expect(review).toContainText('Only here · Reported version: Old · Check result: Needs a retest');
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  await expect(review).toContainText('Published · Reported version: Recent · Check result: New');
  await expect(review.getByRole('link', { name: /Confirmed publication/ })).toHaveAttribute('href', 'https://github.com/christianreiss/codex-orchestrator/issues/42');
});

test('the report list leaves machine states off the row', async ({ page }) => {
  await fixture(page, true, true);
  await page.goto('/admin/reports');
  const row = page.getByRole('list', { name: 'Reports' }).getByRole('listitem').filter({ hasText: 'Wrapper manifest parsing fails' });
  await expect(row).toContainText('High priority');
  await expect(row).toContainText('Bug');
  for (const noise of ['old version', 'old_version', 'needs retest', 'local', 'Open']) await expect(row).not.toContainText(noise);
});

test('an empty default view says nothing is open instead of offering to clear filters', async ({ page }) => {
  const context = await fixture(page);
  context.claim();
  await page.goto('/admin/reports');
  await expect(page.getByText('Nothing open', { exact: true })).toBeVisible();
  // A report somebody works on is not open, and not handled either.
  await expect(page.getByText('1 report is being worked on.')).toBeVisible();
  await expect(page.getByTestId('verdict')).toHaveText('1 in progress');
  await expect(page.getByText(/^Nothing matches/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Open ?0$/ })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Show all reports', exact: true }).click();
  await expect(page.getByRole('button', { name: /Wrapper manifest parsing fails/ })).toBeVisible();
});

test('User settings reflow at 320px and expose accessible controls in both themes', async ({ page }) => {
  await fixture(page, true, true);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/admin/reports');
  await openOptions(page);
  const options = page.getByRole('dialog', { name: 'Feedback options' });
  await options.getByRole('button', { name: 'Automatic checks', exact: true }).click();
  await options.getByRole('button', { name: 'GitHub access', exact: true }).click();
  await expect(options.getByLabel('GitHub token', { exact: true })).toBeVisible();
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => { document.documentElement.classList.toggle('dark', value === 'dark'); }, theme);
    await page.waitForTimeout(250); // Allow the shared 120ms theme color transition to settle before contrast measurement.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    const accessibility = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(accessibility.violations).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`cxx-feedback-user-${theme}-320.png`), fullPage: true });
  }
  await page.keyboard.press('Escape');
  const list = await new AxeBuilder({ page }).include('main').analyze();
  expect(list.violations).toEqual([]);
});

test('new report, search and version conflict retain the draft', async ({ page }) => {
  const context = await fixture(page);
  await page.goto('/admin/reports');
  await page.getByRole('button', { name: 'New report', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'New report' });
  await sheet.getByRole('button', { name: 'Feature', exact: true }).click();
  await sheet.getByLabel('Title', { exact: true }).fill('Missing MCP feature');
  await sheet.getByLabel('What should it do?', { exact: true }).fill('Agents need a new function');
  // Closing the sheet by accident keeps what was written.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'New report', exact: true }).click();
  await expect(sheet.getByLabel('Title', { exact: true })).toHaveValue('Missing MCP feature');
  await sheet.getByRole('button', { name: 'Add report', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Missing MCP feature', exact: true })).toBeVisible();
  expect(context.writes[0].body).toMatchObject({ type: 'feature', title: 'Missing MCP feature', description: 'Agents need a new function', component: 'other', priority: 'normal' });
  expect(context.writes[0].body.client_request_id).toMatch(/^[0-9a-f-]{36}$/);
  // The new report opens in a side sheet; close it to use the list filters.
  await page.keyboard.press('Escape');
  await page.getByLabel('Search reports', { exact: true }).fill('no match');
  await expect(page.getByText('Nothing matches “no match”', { exact: true })).toBeVisible();
  await page.getByLabel('Search reports', { exact: true }).fill('');
  await page.getByRole('button', { name: /Missing MCP feature/ }).click();
  const report = page.getByRole('dialog', { name: 'Missing MCP feature' });
  await report.getByRole('button', { name: 'Add note', exact: true }).click();
  await report.getByLabel('Note', { exact: true }).fill('Keep this draft');
  context.bump();
  await report.getByRole('button', { name: 'Save note', exact: true }).click();
  await expect(report.getByRole('button', { name: 'Load current version' })).toBeVisible();
  await expect(report.getByLabel('Note', { exact: true })).toHaveValue('Keep this draft');
  await expect(report.getByRole('button', { name: 'Save note', exact: true })).toBeDisabled();
  // Leaving with an unsaved note asks first.
  await page.keyboard.press('Escape');
  await answerDraft(page, 'Discard your changes?', 'Keep editing');
  await expect(report.getByLabel('Note', { exact: true })).toHaveValue('Keep this draft');
  await report.getByRole('button', { name: 'Load current version' }).click();
  await report.getByRole('button', { name: 'Save note', exact: true }).click();
  await expect(report.getByLabel('Note', { exact: true })).toHaveCount(0);
  expect(context.writes.at(-1)?.body).toMatchObject({ note: 'Keep this draft' });
});

test('mobile read-only details and retained disabled history', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, false);
  await page.goto('/admin/reports');
  await expect(page.getByText('Read only. Changes need feedback.manage.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New report', exact: true })).toHaveCount(0);
  // Agents cannot report, which a reader sees and cannot change.
  await expect(page.getByText('Agents cannot report yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Let agents report' })).toHaveCount(0);
  await openOptions(page);
  await expect(page.getByRole('switch', { name: 'Enable agent reports' })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Reports go to' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Wrapper manifest parsing fails/ }).click();
  const report = page.getByRole('dialog', { name: 'Wrapper manifest parsing fails' });
  await expect(report.getByText('Original reproduction evidence', { exact: true })).toBeVisible();
  for (const name of ['Resolve', 'Add note', 'More steps']) await expect(report.getByRole('button', { name, exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: test.info().outputPath('cxx-feedback-mobile.png'), animations: 'disabled', fullPage: true });
});

test('administrator can release an active claim with a reason', async ({ page }) => {
  const context = await fixture(page);
  context.claim();
  await page.goto('/admin/reports');
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await pick(page, page.getByRole('combobox', { name: 'Status' }), 'In progress');
  await expect(page).toHaveURL(/status=in_progress/);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Wrapper manifest parsing fails/ }).click();
  const report = page.getByRole('dialog', { name: 'Wrapper manifest parsing fails' });
  await expect(report.getByText(/^Grok on host #32 works on it until/)).toBeVisible();
  await report.getByRole('button', { name: 'More steps' }).click();
  await page.getByRole('menuitem', { name: "End the agent's claim…" }).click();
  await report.getByLabel('Reason', { exact: true }).fill('Handing off to another agent');
  await report.getByRole('button', { name: 'End claim', exact: true }).click();
  await expect(report.getByText(/works on it/)).toHaveCount(0);
  expect(context.writes[0]).toEqual({ path: `/admin/feedback/${id}/claim`, body: { action: 'force_release', reason: 'Handing off to another agent' } });
});

test('the sidebar counts unhandled reports quietly and leads to them', async ({ page }) => {
  await fixture(page);
  await page.goto('/admin/dashboard');
  const entry = page.getByRole('navigation').getByRole('link', { name: /^Feedback/ });
  const count = entry.getByTestId('reports-nav-count');
  await expect(count).toHaveText('1');
  // Unclaimed reports wait on triage, not on the operator (D-R5): a plain number, no colour.
  await expect(entry).toHaveAccessibleName(/1 report open/);
  await expect(count).toHaveClass(/text-muted-foreground/);
  await expect(entry.getByTestId('reports-nav-badge')).toHaveCount(0);
  await entry.click();
  await expect(page).toHaveURL(/\/admin\/reports$/);
});

test('the count stays hidden without feedback.read', async ({ page }) => {
  await fixture(page, false);
  await page.route('**/admin/auth/status', (route) => route.fulfill({ json: { authenticated: true, enforced: true, user: { id: 2, username: 'viewer', roles: ['viewer'] }, capabilities: ['admin.read'] } }));
  await page.goto('/admin/dashboard');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByTestId(/^reports-nav-/)).toHaveCount(0);
});

test('a reader who cannot decide is not asked to (D-8)', async ({ page }) => {
  const context = await fixture(page);
  context.block();
  await page.route('**/admin/auth/status', (route) => route.fulfill({ json: { authenticated: true, enforced: true, user: { id: 2, username: 'viewer', roles: ['viewer'] }, capabilities: ['admin.read', 'feedback.read'] } }));
  await page.goto('/admin/reports');
  await expect(page.getByTestId('verdict')).toHaveText('1 waits for a decision');
  await expect(page.getByTestId('verdict')).toHaveAttribute('data-tone', 'ok');
  await expect(page.getByRole('link', { name: /needs a decision/ })).toHaveCount(0);
});

test('a blocked report asks for its decision in the sidebar, and the default list shows it', async ({ page }) => {
  const context = await fixture(page);
  context.block();
  await page.goto('/admin/dashboard');
  const entry = page.getByRole('navigation').getByRole('link', { name: /^Feedback/ });
  // The one report state that waits on the operator (D-15): the attention colour, and no second count for open ones.
  await expect(entry).toHaveAccessibleName(/1 report needs a decision/);
  await expect(entry.getByTestId('reports-nav-badge')).toHaveText('1');
  await expect(entry).not.toHaveAccessibleName(/reports? open/);
  await entry.click();
  // The default view lists open and blocked reports together, so a blocked one is never hidden.
  await expect(page.getByRole('list', { name: 'Reports' }).getByRole('listitem').filter({ hasText: 'Wrapper manifest parsing fails' })).toContainText('Needs a decision');
  await expect(page.getByTestId('verdict-lead')).toHaveText('1 report needs a decision');
  await expect(page.getByRole('button', { name: /^Open ?1$/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
  // An older link to the blocked ones still works.
  await page.goto('/admin/reports?status=blocked');
  await expect(page.getByRole('button', { name: /Wrapper manifest parsing fails/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Filter, 1 set' })).toBeVisible();
});
