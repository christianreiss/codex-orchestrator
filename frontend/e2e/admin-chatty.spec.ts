import { test, expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Selection } from '../src/lib/api/chatty';
import { CHATTY_RICH_EVENTS, installFixtures } from './admin-fixtures';
import { ANSWER, HOST, PREVIEWS, READY_STATUS, SWITCH_REQUEST, chattyFixtures, engineChange } from './chatty-fixtures';

const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Chatty' });
const phonePanelOf = (page: Page) => page.getByRole('dialog', { name: 'Chatty' });
/** Raw plumbing the conversation must never show outside "Technical details": tool names and JSON. */
async function plumbing(log: Locator) {
  return log.evaluate((element) => {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('details').forEach((d) => d.remove());
    const text = clone.innerText;
    return [...text.matchAll(/\b[a-z]+_[a-z_]+\b|\{"|"id":/g)].map((m) => m[0]);
  });
}

test('Chatty docks beside the page, overlays it below 1440 px and becomes a modal sheet on phones', async ({ page }) => {
  await chattyFixtures(page, () => ({ events: ANSWER }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  const launcher = page.getByRole('button', { name: 'Open Chatty' });
  await launcher.click();
  const panel = panelOf(page);
  await expect(panel).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message to Chatty' })).toBeFocused();
  // Docked: a column beside main, which shrinks but keeps at least 784 px.
  const main = (await page.locator('main').boundingBox())!;
  const dock = (await panel.boundingBox())!;
  expect(dock.x).toBeGreaterThanOrEqual(main.x + main.width - 1);
  expect(main.width).toBeGreaterThanOrEqual(784 - 48);
  expect(await page.getByRole('dialog').count()).toBe(0);
  // Non-modal: the keyboard still reaches the page while Chatty is open.
  await page.getByRole('link', { name: 'Hosts', exact: true }).first().focus();
  await expect(page.getByRole('link', { name: 'Hosts', exact: true }).first()).toBeFocused();
  await expect(panel).toBeVisible();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);

  // Escape minimizes and returns focus to the launcher; C (outside a field) toggles.
  await page.getByRole('textbox', { name: 'Message to Chatty' }).focus();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(launcher).toBeFocused();
  await page.locator('main').focus();
  await page.keyboard.press('c');
  await expect(panel).toBeVisible();
  await page.getByRole('textbox', { name: 'Message to Chatty' }).fill('c');
  await expect(panel).toBeVisible();
  await page.getByRole('textbox', { name: 'Message to Chatty' }).fill('');

  // 1024 px: a floating, non-modal overlay.
  await page.setViewportSize({ width: 1024, height: 768 });
  const overlay = (await panel.boundingBox())!;
  expect(overlay.x + overlay.width).toBeLessThanOrEqual(1024);
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('aside[aria-label="Chatty"]')!).position)).toBe('fixed');
  await page.getByRole('link', { name: 'Hosts', exact: true }).first().focus();
  await expect(page.getByRole('link', { name: 'Hosts', exact: true }).first()).toBeFocused();

  // Phone: a modal sheet; the shell behind it is inert.
  await page.setViewportSize({ width: 390, height: 844 });
  const sheet = phonePanelOf(page);
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('aria-modal', 'true');
  expect(await page.evaluate(() => !!document.querySelector('main')?.closest('[inert]'))).toBe(true);
  // The sheet slides in (≤200 ms); measure once it has settled.
  await expect.poll(async () => { const b = (await sheet.boundingBox())!; return [Math.round(b.x), Math.round(b.width)]; }).toEqual([0, 390]);
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Minimize Chatty' }).click();
  expect(await page.evaluate(() => !!document.querySelector('main')?.closest('[inert]'))).toBe(false);
  // Reopened on a phone, the sheet's heading takes focus instead of raising the keyboard.
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  await expect(sheet.getByRole('heading', { name: 'Chatty' })).toBeFocused();
});

test('Chatty shows activity and answers without raw plumbing, with copy, retry and details', async ({ page }) => {
  const sent: Array<Record<string, unknown>> = [];
  let events: unknown[] = [...ANSWER];
  await chattyFixtures(page, () => ({
    events,
    handle: (path, body) => {
      if (path !== '/admin/chatty/messages') return undefined;
      sent.push(body as Record<string, unknown>);
      events = [...events, { id: 99, kind: 'user', runId: 'r2', createdAt: '2026-11-29T15:00:00Z', body: { text: (body as { text: string }).text } }];
      return { id: 'r2', status: 'queued' };
    },
  }));
  await page.goto('/admin/dashboard');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const log = panelOf(page).getByRole('log');
  await expect(log.getByText('Mostly calm.', { exact: false })).toBeVisible();
  await expect(log.getByRole('button', { name: /Looked up 2 things · 1 step failed/ })).toHaveAttribute('aria-expanded', 'false');
  await log.getByRole('button', { name: /Looked up 2 things/ }).click();
  await expect(log.getByText("Couldn't read account 12: not found")).toBeVisible();
  expect(await plumbing(log)).toEqual([]);
  // Who answered is an engine label with a fallback hint; the model ID only shows under Details.
  await expect(log.getByText('Claude · fallback')).toBeVisible();
  await expect(log.getByText('claude-test-20261101')).toBeHidden();
  await log.getByText('Details', { exact: true }).click();
  await expect(log.getByText('claude-test-20261101')).toBeVisible();
  await expect(log.locator('time').first()).toHaveAttribute('datetime', '2026-11-29T14:00:00Z');
  await expect(log.getByRole('button', { name: 'Copy answer' })).toBeVisible();
  // Retry sends the answered request again, as a new message.
  await log.getByRole('button', { name: 'Retry' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ text: 'Is anything wrong with the fleet?', generation: 1, context: { page: 'dashboard' } });
  expect(sent[0]!.client_message_id).toMatch(/^[a-f0-9-]{36}$/);
});

test('a dangerous change card names the change, needs the typed name and shows a refused decision inline', async ({ page }) => {
  const example = PREVIEWS.host_engines_remove!;
  const decisions: unknown[] = [];
  let refuse = true;
  let events: unknown[] = [...SWITCH_REQUEST, engineChange()];
  let active: Record<string, unknown> | null = { id: 'run', status: 'waiting_confirmation', generation: 1, steps: 3, phase: 'waiting_confirmation', started_at: '2026-11-29T14:02:00Z', pending_action_id: 'act-engines' };
  await chattyFixtures(page, () => ({ events, active }));
  await page.route('**/admin/chatty/actions/act-engines/decision', async (route) => {
    decisions.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: 409, json: { status: 'error', error: { message: 'Type the exact name to confirm', code: 'chatty_confirm_text' } } });
    events = [...events, { id: 5, kind: 'result', runId: 'run', createdAt: '2026-11-29T14:03:00Z', body: { id: 'act-engines', status: 'succeeded', outcome: 'applied', summary: example.done } }];
    active = null;
    return route.fulfill({ json: { status: 'ok', data: { accepted: true } } });
  });
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const panel = panelOf(page);
  const card = panel.getByRole('region', { name: example.preview.title });
  await expect(card).toBeVisible();
  await expect(card.getByText('Dangerous change · needs your OK')).toBeVisible();
  // Opening the panel on a waiting danger card focuses its safe choice, not the composer.
  await expect(card.getByRole('button', { name: 'Not now' })).toBeFocused();
  await expect(card.getByText('Engines', { exact: true })).toBeVisible();
  await expect(card.getByText('Codex, Claude', { exact: false })).toBeVisible();
  // The API's target path is relative to /admin.
  await expect(card.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/admin/hosts/8');
  // No second dialog inside the panel; raw request data only under Technical details.
  expect(await page.getByRole('dialog').count()).toBe(0);
  expect(await plumbing(panel.getByRole('log'))).toEqual([]);
  // "Needs your OK" shows only while the card's buttons are out of view; it brings them back and focuses the safe choice.
  await expect(panel.getByRole('button', { name: /Needs your OK/ })).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 480 });
  await panel.getByRole('log').evaluate((log) => { log.scrollTop = 0; });
  await panel.getByRole('button', { name: /Needs your OK/ }).click();
  await expect(card.getByRole('button', { name: 'Not now' })).toBeFocused();
  await expect(panel.getByRole('button', { name: /Needs your OK/ })).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  const confirm = card.getByRole('button', { name: example.preview.confirm_label as string });
  await expect(confirm).toBeDisabled();
  await card.getByRole('textbox', { name: /to confirm/ }).fill('web01');
  await expect(confirm).toBeDisabled();
  // What was typed survives minimizing the panel.
  await card.getByRole('textbox', { name: /to confirm/ }).press('Escape');
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  await expect(card.getByRole('textbox', { name: /to confirm/ })).toHaveValue('web01');
  await card.getByRole('textbox', { name: /to confirm/ }).fill(HOST);
  await expect(confirm).toBeEnabled();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
  await confirm.click();
  await expect(card.getByRole('alert')).toContainText('server did not accept the name');
  expect(decisions.at(-1)).toEqual({ generation: 1, approve: true, confirm_text: HOST });
  refuse = false;
  await confirm.click();
  await expect(card.getByText(example.done[0]!)).toBeVisible();
  await expect(card.getByText('Change · done')).toBeVisible();
  // A settled card folds to its receipt; the change stays one click away.
  await expect(card.getByText('Engines', { exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: 'Show the change' }).click();
  await expect(card.getByText('Engines', { exact: true })).toBeVisible();
  // On a phone the buttons stack and nothing scrolls sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('Not now sends an optional note, and Stop is the send button while Chatty works', async ({ page }) => {
  const decisions: unknown[] = [];
  let cancelled = 0;
  let active: Record<string, unknown> | null = { id: 'run', status: 'waiting_confirmation', generation: 1, steps: 3, phase: 'waiting_confirmation', pending_action_id: 'act-engines' };
  let events: unknown[] = [...SWITCH_REQUEST, engineChange()];
  await chattyFixtures(page, () => ({
    events, active,
    handle: (path, body) => {
      if (path === '/admin/chatty/actions/act-engines/decision') {
        decisions.push(body);
        events = [...events, { id: 5, kind: 'result', runId: 'run', createdAt: '2026-11-29T14:03:00Z', body: { id: 'act-engines', status: 'rejected', outcome: 'rejected', note: 'only web02' } }];
        active = { id: 'run', status: 'running', generation: 1, steps: 4, phase: 'thinking' };
        return { accepted: true };
      }
      if (path === '/admin/chatty/runs/run/cancel') { cancelled++; active = null; return { cancelled: true }; }
      return undefined;
    },
  }));
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const panel = panelOf(page);
  await panel.getByRole('button', { name: 'Not now' }).click();
  await expect(panel.getByRole('textbox', { name: /Anything Chatty should do instead/ })).toBeFocused();
  await panel.getByRole('textbox', { name: /Anything Chatty should do instead/ }).fill('only web02');
  await panel.getByRole('button', { name: 'Leave it unchanged' }).click();
  await expect.poll(() => decisions).toEqual([{ generation: 1, approve: false, note: 'only web02' }]);
  await expect(panel.getByText('You said not now:')).toBeVisible();
  await expect(panel.getByRole('log').getByText('Thinking…')).toBeVisible();
  // The send button is now a labelled Stop.
  await expect(panel.getByRole('button', { name: 'Send message' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Stop request' }).click();
  await expect.poll(() => cancelled).toBe(1);
  await expect(panel.getByRole('button', { name: 'Send message' })).toBeVisible();
});

test('local slash commands stay in the panel; templates send ordinary text; the model chip chooses who answers', async ({ page }) => {
  let generation = 1;
  let selection: Selection = { engine: null, model: null };
  const messages: Array<{ text: string; context: unknown }> = [];
  let cleared = 0;
  await chattyFixtures(page, () => ({
    events: [], selection,
    handle: (path, body) => {
      if (path === '/admin/chatty/selection') { selection = body as Selection; return selection; }
      if (path === '/admin/chatty/messages') { messages.push(body as { text: string; context: unknown }); return { id: 'r', status: 'queued' }; }
      if (path === '/admin/chatty/session' && body === undefined && cleared < 0) return undefined;
      return undefined;
    },
  }));
  await page.route('**/admin/chatty/session', async (route) => {
    if (route.request().method() === 'DELETE') { cleared++; generation++; return route.fulfill({ json: { status: 'ok', data: { generation } } }); }
    return route.fallback();
  });
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const panel = panelOf(page);
  await expect(panel.getByText("Hi, I'm Chatty.")).toBeVisible();
  const field = panel.getByRole('textbox', { name: 'Message to Chatty' });
  await field.fill('/');
  await expect(panel.getByRole('list', { name: 'Chatty commands' }).getByRole('button')).toHaveCount(10);
  // Escape closes the innermost layer (the command menu) and keeps the panel open.
  await field.press('Escape');
  await expect(panel.getByRole('list', { name: 'Chatty commands' })).toHaveCount(0);
  await expect(panel).toBeVisible();
  await field.fill('/help');
  await field.press('Enter');
  await expect(panel.getByRole('heading', { name: 'Commands' })).toBeVisible();
  await field.fill('/new');
  await field.press('Enter');
  await expect.poll(() => cleared).toBe(1);
  await field.fill('/model claude');
  await field.press('Enter');
  await expect.poll(() => selection).toEqual({ engine: 'claude', model: null });
  expect(messages).toEqual([]);
  await field.fill('/status');
  await field.press('Enter');
  await expect.poll(() => messages.map((m) => m.text)).toEqual(['What needs my attention right now?']);
  expect(messages[0]!.context).toEqual({ page: 'hosts' });

  // The context chip is removable: the next message carries no page context.
  await panel.getByRole('button', { name: /Don't send the page context/ }).click();
  await field.fill('Anything else?');
  await field.press('Enter');
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[1]!.context).toBeNull();

  // The model chip lists engines with their state and the chosen engine's models.
  await panel.getByRole('button', { name: /Who answers: Claude/ }).click();
  const engines = page.getByRole('group', { name: 'Chatty engine' });
  await expect(engines.getByRole('button', { name: 'Grok · unavailable: no verified account' })).toBeVisible();
  await page.getByRole('group', { name: 'Chatty model' }).getByRole('button', { name: 'Claude Test' }).click();
  await expect.poll(() => selection).toEqual({ engine: 'claude', model: 'claude-test' });
  await panel.getByRole('button', { name: /Who answers/ }).click();
  await engines.getByRole('button', { name: /^Automatic/ }).click();
  await expect.poll(() => selection).toEqual({ engine: null, model: null });
});

test('Chatty keeps older action events readable and gates availability', async ({ page }) => {
  let ready = true;
  // An action an older API stored: description, raw arguments, no preview.
  const legacy = [{ id: 1, kind: 'user', runId: 'old', createdAt: '2026-11-01T08:00:00Z', body: { text: 'VIP an' } },
    { id: 2, kind: 'status', runId: 'old', createdAt: '2026-11-01T08:00:01Z', body: { text: 'tool_describe' } },
    { id: 3, kind: 'action', runId: 'old', createdAt: '2026-11-01T08:00:02Z', body: { id: 'old-a', tool: 'host_vip', description: 'Set vip for one host.', arguments: { id: 8, enabled: true }, before: { id: 8 }, status: 'approved' } },
    { id: 4, kind: 'result', runId: 'old', createdAt: '2026-11-01T08:00:03Z', body: { id: 'old-a', tool: 'host_vip', status: 'succeeded', result: { id: 8 } } }];
  await chattyFixtures(page, () => ({ events: legacy, status: ready ? READY_STATUS : { ...READY_STATUS, ready: false, engines: READY_STATUS.engines.map((e) => ({ ...e, ready: false, reason: 'runner_unavailable' })) } }));
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const log = panelOf(page).getByRole('log');
  await expect(log.getByRole('region', { name: 'Set vip for one host.' })).toBeVisible();
  await expect(log.getByText('Change · done')).toBeVisible();
  await log.getByRole('button', { name: 'Looked up 1 thing' }).click();
  await expect(log.getByText('Working…')).toBeVisible();
  expect(await plumbing(log)).toEqual([]);
  ready = false;
  await page.reload();
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  await expect(panelOf(page).getByText("Chatty can't reach an AI right now", { exact: false })).toBeVisible();
  await expect(panelOf(page).getByRole('button', { name: 'Send message' })).toBeDisabled();
});

test('Chatty answers carry verified console links and follow-up suggestions', async ({ page }) => {
  let events: unknown[] = [...CHATTY_RICH_EVENTS];
  const sent: string[] = [];
  await installFixtures(page, (path, body) => {
    if (path === '/admin/chatty/status') return { visible: true, ready: true, enabled: true, knowledge_version: 'test', engines: [{ engine: 'codex', ready: true, reason: null, default_model: 'test', models: [{ id: 'test', display_name: 'Test' }] }] };
    if (path === '/admin/chatty/session') return { generation: 1, selection: { engine: null, model: null }, events, active: null, has_older: false };
    if (path === '/admin/chatty/messages') {
      const text = (body as { text: string }).text; sent.push(text);
      events = [...events, { id: 5, kind: 'user', runId: 'run-next', createdAt: '2026-10-28T08:02:00Z', body: { text } }];
      return { id: 'run-next', status: 'queued' };
    }
    return undefined;
  });
  await page.route('**/admin/chatty/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }));
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const panel = panelOf(page);
  const links = panel.getByRole('group', { name: "Links from Chatty's answer" });
  await expect(links.getByRole('link')).toHaveCount(2);
  const host = links.getByRole('link', { name: 'Open host console.example.test' });
  await expect(host).toHaveAttribute('href', '/admin/hosts/1');
  await expect(links.getByRole('link', { name: /^Help: Hosts/ })).toHaveAttribute('href', '/admin/manual/hosts');
  for (const label of ['Externer Link', 'Doppelte Basis', 'Skript', 'Alte Rückfrage']) await expect(panel.getByText(label)).toHaveCount(0);
  await expect(panel.getByText('One link could not be verified and was left out.')).toBeVisible();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);

  // Keyboard activation navigates in place; the desktop panel and its conversation stay open.
  await host.focus();
  await host.press('Enter');
  await expect(page).toHaveURL(/\/admin\/hosts\/1$/);
  await expect(panel).toBeVisible();
  await expect(host).toBeVisible();

  // A suggestion sends exactly its visible text as the next message.
  await panel.getByRole('group', { name: 'Suggested follow-up questions' }).getByRole('button', { name: 'Ist console.example.test aktuell?' }).click();
  await expect.poll(() => sent).toEqual(['Ist console.example.test aktuell?']);
  await expect(panel.getByRole('group', { name: 'Suggested follow-up questions' })).toHaveCount(0);

  // On a phone the full-screen sheet minimizes after navigation and reopens with the same conversation.
  await page.setViewportSize({ width: 390, height: 844 });
  const sheet = phonePanelOf(page);
  const manual = sheet.getByRole('link', { name: /^Help: Hosts/ });
  const bounds = await manual.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await manual.click();
  await expect(page).toHaveURL(/\/admin\/manual\/hosts$/);
  await expect(sheet).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  await expect(phonePanelOf(page).getByRole('link', { name: 'Open host console.example.test' })).toBeVisible();
});

test('Chatty action buttons navigate directly or expand an inline change card for the existing admin endpoints', async ({ page }) => {
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  const token = (name: string) => `v1.bGVnYWN5.${name}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
  const host = 'console.example.test';
  const action = (name: string, a: string, risk: string, label: string, params: Record<string, unknown>, expires = future) =>
    ({ type: 'action', action: a, risk, label, params, proposal: token(name), expires_at: expires });
  const events = [
    { id: 1, kind: 'user', runId: 'run', createdAt: '2026-10-29T08:00:00Z', body: { text: `Was kann ich mit ${host} tun?` } },
    {
      id: 2, kind: 'answer', runId: 'run', createdAt: '2026-10-29T08:00:05Z',
      body: {
        text: `${host} nutzt nur Codex.`, engine: 'codex', model: 'test', sources: [],
        elements: [
          action('enable', 'host.engine.enable', 'confirm', `Enable Claude on ${host}`, { host: 1, engine: 'claude' }),
          action('disable', 'host.engine.disable', 'danger', `Disable Codex on ${host}`, { host: 1, engine: 'codex' }),
          action('filter', 'hosts.filter', 'safe', 'Show hosts: offline', { status: 'offline' }),
          action('old', 'account.verify', 'confirm', 'Verify account Alt', { account: 3 }, '2026-10-01T00:00:00Z'),
          // Tampered: a mutation that claims to be safe must not render as a direct click.
          action('tampered', 'host.engine.disable', 'safe', 'Disable now', { host: 1, engine: 'codex' }),
          { type: 'action', action: 'host.delete', risk: 'danger', label: 'Delete host', params: { host: 1 }, proposal: token('x'), expires_at: future },
        ],
      },
    },
  ];
  const verifications: string[] = [];
  const posts: Array<{ path: string; body: unknown }> = [];
  let disableChecks = 0;
  const check = (title: string, confirm: string, plan: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    available: true, risk: 'confirm', title, confirm_label: confirm, confirm_text: null, summary: [`${title} Summary.`],
    target: { kind: 'host', id: 1, name: host }, plan, params: {}, expires_at: future, ...extra,
  });
  await installFixtures(page, (path, body) => {
    if (path === '/admin/chatty/status') return { visible: true, ready: true, enabled: true, knowledge_version: 'test', engines: [{ engine: 'codex', ready: true, reason: null, default_model: 'test', models: [{ id: 'test', display_name: 'Test' }] }] };
    if (path === '/admin/chatty/session') return { generation: 1, selection: { engine: null, model: null }, events, active: null, has_older: false };
    if (path === '/admin/chatty/proposals/verify') {
      const proposal = (body as { proposal: string }).proposal;
      verifications.push(proposal);
      if (proposal === token('enable'))
        return { ...check(`Enable Claude on ${host}?`, 'Enable Claude', { host_id: 1, engine: 'claude', engines_before: ['codex'], engines_after: ['codex', 'claude'] }), action: 'host.engine.enable', label: `Enable Claude on ${host}` };
      if (proposal === token('disable')) {
        // The host changed between opening the card and confirming: the second check returns a new plan.
        const before = ++disableChecks === 1 ? ['codex', 'claude'] : ['codex', 'claude', 'grok', 'kimi'];
        return { ...check(`Disable Codex on ${host}?`, 'Disable Codex', { host_id: 1, engine: 'codex', engines_before: before, engines_after: before.filter(e => e !== 'codex') }, { risk: 'danger', confirm_text: host }), action: 'host.engine.disable', label: `Disable Codex on ${host}` };
      }
      return { available: false, reason: 'expired', detail: 'This suggestion has expired.' };
    }
    if (path === '/admin/hosts/1/engines') { posts.push({ path, body }); return { host: { id: 1, fqdn: host } }; }
    return undefined;
  });
  await page.route('**/admin/chatty/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }));
  await page.goto('/admin/dashboard');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const panel = panelOf(page);
  const group = panel.getByRole('group', { name: "Actions from Chatty's answer" });
  await expect(group.getByRole('button')).toHaveCount(3);
  await expect(group.getByRole('link')).toHaveCount(1);
  for (const label of ['Disable now', 'Delete host']) await expect(panel.getByText(label)).toHaveCount(0);
  await expect(group.getByRole('button', { name: /Verify account Alt/ })).toBeDisabled();
  await expect(panel.getByText('Suggested actions stay valid for 15 minutes', { exact: false })).toBeVisible();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);

  // Confirm: an inline card (never a dialog) names the target and the change; the click goes to the existing engines endpoint.
  await group.getByRole('button', { name: /Enable Claude on console\.example\.test/ }).click();
  const card = panel.getByRole('region', { name: `Enable Claude on ${host}` });
  await expect(card.getByText(host, { exact: true })).toBeVisible();
  await expect(card.getByText('Codex, Claude')).toBeVisible();
  expect(await page.getByRole('dialog').count()).toBe(0);
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
  // Not now collapses the card; nothing ran.
  await card.getByRole('button', { name: 'Not now' }).click();
  await expect(card).toHaveCount(0);
  expect(posts).toEqual([]);
  await group.getByRole('button', { name: /Enable Claude on console\.example\.test/ }).click();
  await card.getByRole('button', { name: 'Enable Claude' }).click();
  await expect.poll(() => posts).toEqual([{ path: '/admin/hosts/1/engines', body: { engines: ['codex', 'claude'] } }]);
  await expect(card.getByText(`Enable Claude on ${host}: done.`)).toBeVisible();
  expect(verifications.filter(v => v === token('enable'))).toHaveLength(3);

  // Danger: typing the host name is required, and a changed target needs a new confirmation.
  await group.getByRole('button', { name: /Disable Codex on console\.example\.test/ }).click();
  const danger = panel.getByRole('region', { name: `Disable Codex on ${host}` });
  const go = danger.getByRole('button', { name: 'Disable Codex' });
  await expect(go).toBeDisabled();
  await danger.getByRole('textbox').fill('console.example');
  await expect(go).toBeDisabled();
  await danger.getByRole('textbox').fill(host);
  await expect(go).toBeEnabled();
  await go.click();
  await expect(danger.getByText('The state has changed', { exact: false })).toBeVisible();
  expect(posts).toHaveLength(1);
  await go.click();
  await expect.poll(() => posts.at(-1)).toEqual({ path: '/admin/hosts/1/engines', body: { engines: ['claude', 'grok', 'kimi'] } });
  await expect(danger.getByText(`Disable Codex on ${host}: done.`)).toBeVisible();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);

  // Safe navigation runs directly, without a verification round trip.
  const before = verifications.length;
  await group.getByRole('link', { name: 'Show hosts: offline' }).click();
  await expect(page).toHaveURL(/\/admin\/hosts\?status=offline$/);
  expect(verifications.length).toBe(before);
});

test('Chatty passes Axe in dark mode', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await chattyFixtures(page, () => ({ events: [...ANSWER, ...SWITCH_REQUEST, engineChange()], active: { id: 'run', status: 'waiting_confirmation', generation: 1, steps: 3, phase: 'waiting_confirmation', pending_action_id: 'act-engines' } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  await panelOf(page).getByRole('button', { name: /Looked up 2 things · 1 step failed/ }).click();
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
});

test('the Chatty launcher never covers the last row or the phone tab bar', async ({ page }) => {
  await installFixtures(page, (path) => path === '/admin/chatty/status'
    ? { visible: true, ready: true, enabled: true, knowledge_version: 'test', engines: [{ engine: 'codex', ready: true, reason: null, default_model: 'test', models: [{ id: 'test', display_name: 'Test' }] }] }
    : undefined);
  type Box = { x: number; y: number; width: number; height: number };
  const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  // Scroll main to its end and return where its content stops.
  const contentBottom = () => page.evaluate(() => {
    const main = document.querySelector('main')!;
    main.scrollTop = main.scrollHeight;
    return (main.firstElementChild as HTMLElement).getBoundingClientRect().bottom;
  });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/admin/accounts');
    await expect(page.getByRole('heading', { name: 'Accounts', level: 1 })).toBeVisible();
    const launcher = (await page.getByRole('button', { name: 'Open Chatty' }).boundingBox())!;
    const bottom = await contentBottom();
    if (width >= 768) {
      expect(bottom, `content clears the launcher at ${width}px`).toBeLessThanOrEqual(launcher.y);
      continue;
    }
    // Below 768 px the launcher docks into the tab bar, next to the Menu button.
    const bar = (await page.getByRole('navigation', { name: 'Mobile primary navigation' }).boundingBox())!;
    const menu = (await page.getByRole('button', { name: /Open navigation menu/ }).boundingBox())!;
    expect(overlaps(launcher, menu), `launcher and Menu at ${width}px`).toBe(false);
    expect(launcher.y, `launcher inside the tab bar at ${width}px`).toBeGreaterThanOrEqual(bar.y);
    expect(launcher.y + launcher.height).toBeLessThanOrEqual(bar.y + bar.height);
    expect(bottom, `content clears the tab bar at ${width}px`).toBeLessThanOrEqual(bar.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

for (const role of ['owner', 'viewer']) {
test(`Chatty is absent for ${role} without eligible access`, async ({ page }) => {
  await page.route('**/admin/**', route => {
    const req = route.request(); if (!req.headers().accept?.includes('application/json')) return route.continue();
    const path = new URL(req.url()).pathname;
    const data = path === '/admin/auth/status' ? { authenticated: true, user: { id: 2, username: role, roles: [role] }, capabilities: role === 'owner' ? ['admin.read', 'chatty.use', 'chatty.manage'] : ['admin.read'] }
      : path === '/admin/setup/status' ? { setup_complete: true, critical_complete: true, wizard: { completed_at: '2026-10-09' }, next_actions: [], checks: [] }
      : path === '/admin/hosts' ? { hosts: [] } : path === '/admin/chatty/status' ? { visible: false, ready: false, engines: [] } : {};
    return route.fulfill({ json: { status: 'ok', data } });
  });
  await page.goto('/admin/hosts');
  await expect(page.locator('main')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open Chatty' })).toHaveCount(0);
});

}

test('declining a danger change hides the typed name until Back, which restores it', async ({ page }) => {
  const example = PREVIEWS.host_engines_remove!;
  await chattyFixtures(page, () => ({ events: [...SWITCH_REQUEST, engineChange()], active: { id: 'run', status: 'waiting_confirmation', generation: 1, steps: 2, phase: 'waiting_confirmation', pending_action_id: 'act-engines' } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  const card = panelOf(page).getByRole('region', { name: example.preview.title });
  const name = card.getByRole('textbox', { name: /to confirm/ });
  await name.fill('web01');
  await card.getByRole('button', { name: 'Not now' }).click();
  await expect(name).toHaveCount(0);
  await expect(card.getByText('The button unlocks when the name matches.')).toHaveCount(0);
  await card.getByRole('button', { name: 'Back' }).click();
  await expect(card.getByRole('textbox', { name: /to confirm/ })).toHaveValue('web01');
  await expect(card.getByRole('button', { name: 'Not now' })).toBeFocused();
});

test('the minimized launcher follows an active run until it needs the operator', async ({ page }) => {
  let phase: 'thinking' | 'waiting_confirmation' = 'thinking';
  let sessions = 0;
  await chattyFixtures(page, () => phase === 'thinking'
    ? { events: SWITCH_REQUEST, active: { id: 'run', status: 'running', generation: 1, steps: 2, phase: 'thinking', pending_action_id: null } }
    : { events: [...SWITCH_REQUEST, engineChange()], active: { id: 'run', status: 'waiting_confirmation', generation: 1, steps: 3, phase: 'waiting_confirmation', pending_action_id: 'act-engines' } });
  page.on('request', (r) => { if (r.url().endsWith('/admin/chatty/session')) sessions++; });
  // A short-lived stream that reconnects quickly and reports a change each time.
  await page.route('**/admin/chatty/events', (route) => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 200\nevent: changed\ndata: {}\n\n' }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await page.getByRole('button', { name: 'Open Chatty' }).click();
  await expect(panelOf(page).getByText('Thinking…').first()).toBeVisible();
  await page.getByRole('button', { name: 'Minimize Chatty' }).click();
  const launcher = page.getByRole('button', { name: /^Open Chatty/ });
  await expect(launcher).toHaveAccessibleName('Open Chatty, working');
  const before = sessions;
  phase = 'waiting_confirmation';
  await expect(launcher).toHaveAccessibleName('Open Chatty, a change needs your OK');
  expect(sessions).toBeGreaterThan(before);
  await expect(launcher.getByText('!')).toBeVisible();
});
