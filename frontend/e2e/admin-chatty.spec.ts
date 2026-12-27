import { test, expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Selection } from '../src/lib/api/chatty';
import { CHATTY_RICH_EVENTS, installFixtures } from './admin-fixtures';
import { AGENT, AGENT_ANSWER, ANSWER, BUSY_STARTERS, HOST, PREVIEWS, READY_STATUS, STOP_ACTIVE, STOP_REQUEST, SWITCH_REQUEST, archivedConversation, chattyFixtures, chattyRow, engineChange, historyList, openChatty, stopChange } from './chatty-fixtures';

const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Chatty' });
const phonePanelOf = (page: Page) => page.getByRole('dialog', { name: 'Chatty' });
/** Raw plumbing the conversation must never show outside "Details": tool names and JSON. */
async function plumbing(log: Locator) {
  return log.evaluate((element) => {
    const text = (element as HTMLElement).innerText;
    return [...text.matchAll(/\b[a-z]+_[a-z_]+\b|\{"|"id":/g)].map((m) => m[0]);
  });
}

test('Chatty docks beside the page, overlays it below 1440 px and becomes a modal sheet on phones', async ({ page }) => {
  await chattyFixtures(page, () => ({ events: ANSWER }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  const launcher = chattyRow(page);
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

  // Escape closes and returns focus to the launcher; C (outside a field) toggles.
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
  await page.getByRole('button', { name: 'Close Chatty' }).click();
  expect(await page.evaluate(() => !!document.querySelector('main')?.closest('[inert]'))).toBe(false);
  // Reopened on a phone, the sheet's heading takes focus instead of raising the keyboard.
  await openChatty(page);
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
  await openChatty(page);
  const log = panelOf(page).getByRole('log');
  await expect(log.getByText('Mostly calm.', { exact: false })).toBeVisible();
  await expect(log.getByRole('button', { name: /Looked up 2 things · 1 step failed/ })).toHaveAttribute('aria-expanded', 'false');
  await log.getByRole('button', { name: /Looked up 2 things/ }).click();
  await expect(log.getByText("Couldn't read account 12: not found")).toBeVisible();
  expect(await plumbing(log)).toEqual([]);
  // Who answered is an engine label with a fallback hint; the model ID only shows behind the info mark.
  await expect(log.getByText('Claude · fallback')).toBeVisible();
  await expect(page.getByText('claude-test-20261101')).toHaveCount(0);
  await log.getByRole('button', { name: 'About this answer' }).focus();
  await expect(page.getByText('claude-test-20261101').first()).toBeVisible();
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
  await openChatty(page);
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
  // No second dialog inside the panel; raw request data only under Details.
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
  // What was typed survives closing the panel.
  await card.getByRole('textbox', { name: /to confirm/ }).press('Escape');
  await expect(panel).toHaveCount(0);
  await openChatty(page);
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
  await expect(card.getByText('Done', { exact: true })).toBeVisible();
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
  await openChatty(page);
  const panel = panelOf(page);
  await panel.getByRole('button', { name: 'Not now' }).click();
  await expect(panel.getByRole('textbox', { name: /Anything Chatty should do instead/ })).toBeFocused();
  await panel.getByRole('textbox', { name: /Anything Chatty should do instead/ }).fill('only web02');
  await panel.getByRole('button', { name: 'Leave it unchanged' }).click();
  await expect.poll(() => decisions).toEqual([{ generation: 1, approve: false, note: 'only web02' }]);
  await expect(panel.getByText('You said not now:')).toBeVisible();
  await expect(panel.getByRole('log').getByText('Thinking…')).toBeVisible();
  // The send button is now Stop.
  await expect(panel.getByRole('button', { name: 'Send message' })).toHaveCount(0);
  await panel.getByRole('button', { name: "Stop Chatty's request" }).click();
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
  let archived = 0;
  await page.route('**/admin/chatty/conversations', async (route) => {
    if (route.request().method() === 'POST') { archived++; return route.fulfill({ json: { status: 'ok', data: { generation, archived: false } } }); }
    return route.fallback();
  });
  await page.goto('/admin/hosts');
  await openChatty(page);
  const panel = panelOf(page);
  await expect(panel.getByText('Your Needs-you list is clear.')).toBeVisible();
  const field = panel.getByRole('textbox', { name: 'Message to Chatty' });
  await field.fill('/');
  const commands = panel.getByRole('listbox', { name: 'Chatty commands' });
  await expect(commands.getByRole('option')).toHaveCount(10);
  // "N more below" counts the rows under the list's fold, not all of them.
  const hidden = await commands.evaluate((list) => {
    const bottom = list.getBoundingClientRect().bottom;
    return [...list.querySelectorAll('[role=option]')].filter((row) => { const r = row.getBoundingClientRect(); return r.top + r.height / 2 > bottom; }).length;
  });
  if (hidden) await expect(panel.getByText(`${hidden} more below`)).toBeVisible();
  else await expect(panel.getByText(/more below/)).toHaveCount(0);
  // A textbox with a suggestion list: focus stays in the field, arrows move the active option.
  await expect(field).toHaveAttribute('aria-controls', (await commands.getAttribute('id'))!);
  await field.press('ArrowDown');
  const second = commands.getByRole('option').nth(1);
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await expect(field).toHaveAttribute('aria-activedescendant', (await second.getAttribute('id'))!);
  await expect(field).toBeFocused();
  // The nearest command comes first once a prefix is typed.
  await field.fill('/he');
  await expect(commands.getByRole('option').first()).toContainText('/help');
  // Escape closes the innermost layer (the command menu) and keeps the panel open.
  await field.press('Escape');
  await expect(commands).toHaveCount(0);
  await expect(panel).toBeVisible();
  await field.fill('/help');
  await field.press('Enter');
  await expect(panel.getByRole('heading', { name: 'Commands' })).toBeVisible();
  // Escape from the panel closes the command list before it closes anything else.
  await panel.getByRole('heading', { name: 'Chatty' }).focus();
  await page.keyboard.press('Escape');
  await expect(panel.getByRole('heading', { name: 'Commands' })).toHaveCount(0);
  await expect(panel).toBeVisible();
  // An empty conversation has nothing to keep: /new and /clear stay local and send nothing.
  await field.fill('/new');
  await field.press('Enter');
  await expect(field).toHaveValue('');
  await field.fill('/clear');
  await field.press('Enter');
  expect([archived, cleared]).toEqual([0, 0]);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await field.fill('/model claude');
  await field.press('Enter');
  await expect.poll(() => selection).toEqual({ engine: 'claude', model: null });
  expect(messages).toEqual([]);
  // The selection request has settled (the chip unlocks) before the next message.
  await expect(panel.getByRole('button', { name: /Who answers: Claude/ })).toBeEnabled();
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
  await openChatty(page);
  const log = panelOf(page).getByRole('log');
  await expect(log.getByRole('region', { name: 'Set vip for one host.' })).toBeVisible();
  await expect(log.getByText('Done', { exact: true })).toBeVisible();
  await log.getByRole('button', { name: 'Looked up 1 thing' }).click();
  await expect(log.getByText('Working…')).toBeVisible();
  expect(await plumbing(log)).toEqual([]);
  ready = false;
  await page.reload();
  await openChatty(page);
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
  await openChatty(page);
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

  // On a phone the full-screen sheet closes after navigation and reopens with the same conversation.
  await page.setViewportSize({ width: 390, height: 844 });
  const sheet = phonePanelOf(page);
  const manual = sheet.getByRole('link', { name: /^Help: Hosts/ });
  const bounds = await manual.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await manual.click();
  await expect(page).toHaveURL(/\/admin\/manual\/hosts$/);
  await expect(sheet).toHaveCount(0);
  await openChatty(page);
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
  await openChatty(page);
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
  // Not now collapses the card and returns focus to its button; nothing ran.
  await card.getByRole('button', { name: 'Not now' }).click();
  await expect(card).toHaveCount(0);
  await expect(group.getByRole('button', { name: /Enable Claude on console\.example\.test/ })).toBeFocused();
  expect(posts).toEqual([]);
  await group.getByRole('button', { name: /Enable Claude on console\.example\.test/ }).click();
  await card.getByRole('button', { name: 'Enable Claude' }).click();
  await expect.poll(() => posts).toEqual([{ path: '/admin/hosts/1/engines', body: { engines: ['codex', 'claude'] } }]);
  await expect(card.getByText('Done', { exact: true })).toBeVisible();
  expect(verifications.filter(v => v === token('enable'))).toHaveLength(3);
  // Closing keeps the receipt: the panel owns each card's state, keyed by its proposal.
  await panel.getByRole('button', { name: 'Close Chatty' }).click();
  await openChatty(page);
  await expect(card.getByText('Done', { exact: true })).toBeVisible();
  expect(verifications.filter(v => v === token('enable'))).toHaveLength(3);

  // Danger: typing the host name is required, and a changed target needs a new confirmation.
  await group.getByRole('button', { name: /Disable Codex on console\.example\.test/ }).click();
  const danger = panel.getByRole('region', { name: `Disable Codex on ${host}` });
  const go = danger.getByRole('button', { name: 'Disable Codex' });
  await expect(go).toBeDisabled();
  await danger.getByRole('textbox').fill('console.example');
  await expect(go).toBeDisabled();
  // A half-typed name survives closing, too.
  await panel.getByRole('button', { name: 'Close Chatty' }).click();
  await openChatty(page);
  await expect(danger.getByRole('textbox')).toHaveValue('console.example');
  await expect(danger.getByRole('textbox')).toHaveAttribute('autocapitalize', 'none');
  await danger.getByRole('textbox').fill(host);
  await expect(go).toBeEnabled();
  await go.click();
  await expect(danger.getByText('The state has changed', { exact: false })).toBeVisible();
  expect(posts).toHaveLength(1);
  await go.click();
  await expect.poll(() => posts.at(-1)).toEqual({ path: '/admin/hosts/1/engines', body: { engines: ['claude', 'grok', 'kimi'] } });
  await expect(danger.getByText('Done', { exact: true })).toBeVisible();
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
  await openChatty(page);
  await panelOf(page).getByRole('button', { name: /Looked up 2 things · 1 step failed/ }).click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState !== 'running'));
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
});

test('Chatty opens from the navigation, never over the content or the phone tab bar', async ({ page }) => {
  await chattyFixtures(page, () => ({ events: [] }));
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/admin/accounts');
    await expect(page.getByRole('heading', { name: 'Accounts', level: 1 })).toBeVisible();
    // Nothing of Chatty floats over the page: the last row of the content can be reached and clears the tab bar.
    await expect(page.locator('main .chatty-launcher')).toHaveCount(0);
    if (width >= 768) {
      const row = (await chattyRow(page).boundingBox())!;
      const main = (await page.locator('main').boundingBox())!;
      expect(row.x + row.width, `the row stands beside the content at ${width}px`).toBeLessThanOrEqual(main.x);
      continue;
    }
    const bottom = await page.evaluate(() => {
      const main = document.querySelector('main')!;
      main.scrollTop = main.scrollHeight;
      return (main.firstElementChild as HTMLElement).getBoundingClientRect().bottom;
    });
    const bar = (await page.getByRole('navigation', { name: 'Mobile primary navigation' }).boundingBox())!;
    expect(bottom, `content clears the tab bar at ${width}px`).toBeLessThanOrEqual(bar.y);
    await expect(chattyRow(page)).toHaveCount(0);
    await openChatty(page);
    await expect(phonePanelOf(page)).toBeVisible();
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
  await expect(chattyRow(page)).toHaveCount(0);
});

}

test('declining a danger change hides the typed name until Back, which restores it', async ({ page }) => {
  const example = PREVIEWS.host_engines_remove!;
  await chattyFixtures(page, () => ({ events: [...SWITCH_REQUEST, engineChange()], active: { id: 'run', status: 'waiting_confirmation', generation: 1, steps: 2, phase: 'waiting_confirmation', pending_action_id: 'act-engines' } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await openChatty(page);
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

test('the row that opens Chatty follows an active run until it needs the operator', async ({ page }) => {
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
  await openChatty(page);
  await expect(panelOf(page).getByText('Thinking…').first()).toBeVisible();
  await page.getByRole('button', { name: 'Close Chatty' }).click();
  const launcher = chattyRow(page);
  await expect(launcher).toHaveAccessibleName(/, working$/);
  const before = sessions;
  phase = 'waiting_confirmation';
  await expect(launcher).toHaveAccessibleName(/, a change needs your OK$/);
  expect(sessions).toBeGreaterThan(before);
  await expect(launcher.getByText('!')).toBeVisible();
});

test('starters mirror the Overview: non-zero rows only, one-click questions, and a note for what could not be read', async ({ page }) => {
  const messages: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  await chattyFixtures(page, () => ({
    events: [], starters: BUSY_STARTERS,
    handle: (path, body) => {
      if (path === '/admin/chatty/messages') { messages.push(body as Record<string, unknown>); return { id: 'r', status: 'queued' }; }
      return undefined;
    },
  }));
  page.on('request', (r) => { if (r.url().includes('/admin/chatty/starters')) asked.push(new URL(r.url()).search); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await openChatty(page);
  const panel = panelOf(page);
  await expect(panel.getByText('3 things need you.')).toBeVisible();
  const rows = panel.getByRole('list', { name: 'Needs you' }).getByRole('button');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('2 hosts are asking for access');
  await expect(panel.getByText("Not read: stopped sessions, so this may not be everything.")).toBeVisible();
  // One Needs-you read for every page: the page questions are the panel's own, so a navigation re-reads nothing.
  expect(asked).toEqual(['?page=dashboard']);
  await expect(panel.getByRole('group', { name: 'Questions to start with' }).getByRole('button')).toHaveText(['Which hosts need attention?', 'Which hosts have not checked in lately?']);
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
  // Command pills are set in the console's monospace face, like every other command.
  expect(await panel.getByRole('button', { name: '/status' }).evaluate((element) => getComputedStyle(element).fontFamily)).toMatch(/^"?JetBrains Mono/);
  // A command pill goes into an empty draft; with something typed it runs and the draft stays.
  const field = panel.getByRole('textbox', { name: 'Message to Chatty' });
  await panel.getByRole('button', { name: '/status' }).click();
  await expect(field).toHaveValue('/status');
  await field.fill('About web01:');
  await panel.getByRole('button', { name: '/status' }).click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toMatchObject({ text: 'What needs my attention right now?', context: { page: 'hosts' } });
  await expect(field).toHaveValue('About web01:');
  await field.fill('');
  await rows.nth(1).click();
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[1]).toMatchObject({ text: BUSY_STARTERS.needs_you[1]!.prompt, context: { page: 'hosts' } });
  expect(messages[1]!.mentions).toBeUndefined();
  // After a starter the composer has focus, ready for the follow-up.
  await expect(field).toBeFocused();
});

test('@ mentions: a keyboard suggestion list, removable chips, and only the chosen objects are sent', async ({ page }) => {
  const messages: Array<Record<string, unknown>> = [];
  await chattyFixtures(page, () => ({
    events: [],
    handle: (path, body) => {
      if (path === '/admin/hosts') return { hosts: [{ id: 8, fqdn: HOST, status: 'online' }, { id: 9, fqdn: 'web012.example.org', status: 'online' }, { id: 3, fqdn: 'build-web01', status: 'offline' }] };
      if (path === '/admin/chatty/messages') { messages.push(body as Record<string, unknown>); return { id: 'r', status: 'queued' }; }
      return undefined;
    },
  }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/dashboard');
  await openChatty(page);
  const panel = panelOf(page);
  const field = panel.getByRole('textbox', { name: 'Message to Chatty' });
  await field.pressSequentially('Is @web01');
  const list = panel.getByRole('listbox', { name: 'Things to mention' });
  await expect(list.getByRole('option').first()).toContainText(HOST);
  await expect(list.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await expect(field).toBeFocused();
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
  await field.press('Enter');
  await expect(field).toHaveValue(`Is @${HOST} `);
  await expect(list).toHaveCount(0);
  const chip = panel.getByRole('button', { name: `Remove the mention of ${HOST}` });
  await expect(chip).toBeVisible();
  // A second mention, then removed again with its chip.
  await field.pressSequentially('or @build');
  await field.press('Tab');
  await panel.getByRole('button', { name: 'Remove the mention of build-web01' }).click();
  await expect(field).toHaveValue(`Is @${HOST} or `);
  await expect(field).toBeFocused();
  await field.pressSequentially('down?');
  await field.press('Enter');
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toMatchObject({ text: `Is @${HOST} or down?`, mentions: [{ kind: 'host', id: '8' }] });
  await expect(chip).toHaveCount(0);
});

test('entity cards show live fields with meters and times, link into the console and refuse tampered payloads', async ({ page }) => {
  const card = (extra: Record<string, unknown> = {}) => ({
    type: 'card', kind: 'account', kicker: 'Account · Claude', title: 'Claude Max (ops)', status: { label: 'Signed in', tone: 'success' },
    updated: { label: 'Usage read', at: '2026-11-29T13:58:00Z' },
    fields: [{ label: 'Login', value: 'Signed in' }, { label: 'Hosts', value: '3 leased' }],
    meters: [{ label: '5-hour', percent: 62, resets_at: '2026-11-29T16:00:00Z' }, { label: 'Weekly', percent: 91, resets_at: null }],
    path: '/accounts', link_label: 'Open accounts', ...extra,
  });
  const events = [
    { id: 1, kind: 'user', runId: 'r', createdAt: '2026-11-29T14:00:00Z', body: { text: 'How is the Claude account doing?' } },
    { id: 2, kind: 'answer', runId: 'r', createdAt: '2026-11-29T14:00:05Z', body: {
      text: 'It is busy this week.', engine: 'claude', model: 'claude-test', sources: [],
      elements: [
        card(),
        { type: 'card', kind: 'host', kicker: 'Host', title: HOST, status: null, updated: { label: 'Last contact', at: '2026-11-29T13:59:00Z' }, fields: [{ label: 'Engines', value: 'Codex, Claude' }, { label: 'Access', value: 'Needs temporary access', tone: 'warning' }], meters: [], path: '/hosts/8', link_label: 'Open host' },
        card({ title: 'Tampered', path: 'https://evil.example' }),
        card({ title: 'Too full', meters: [{ label: '5-hour', percent: 400, resets_at: null }] }),
      ],
    } },
  ];
  await chattyFixtures(page, () => ({ events }));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/admin/dashboard');
    await openChatty(page);
    const log = (width < 768 ? phonePanelOf(page) : panelOf(page)).getByRole('log');
    const account = log.getByRole('article', { name: 'Account · Claude: Claude Max (ops)' });
    await expect(account).toBeVisible();
    await expect(log.locator('.chatty-entity')).toHaveCount(2);
    await expect(log.getByText('Tampered')).toHaveCount(0);
    await expect(account.getByRole('meter', { name: '5-hour' })).toHaveAttribute('aria-valuenow', '62');
    await expect(account.locator('time').first()).toHaveAttribute('datetime', /2026-11-29T1[36]/);
    // Measured once the panel's slide-in has settled.
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const host = log.getByRole('article', { name: `Host: ${HOST}` });
    await expect(host.getByText('Needs temporary access')).toBeVisible();
    expect((await new AxeBuilder({ page }).include('.chatty-dock').analyze()).violations).toEqual([]);
    await host.getByRole('link', { name: 'Open host' }).click();
    await expect(page).toHaveURL(/\/admin\/hosts\/8$/);
  }
});

test('an action card whose check fails offers Check again instead of closing, and nothing sends before the conversation loads', async ({ page }) => {
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  const proposal = 'v1.bGVnYWN5.enable.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  let failCheck = true;
  const events = [
    { id: 1, kind: 'user', runId: 'run', createdAt: '2026-11-29T14:00:00Z', body: { text: 'Enable Claude there' } },
    { id: 2, kind: 'answer', runId: 'run', createdAt: '2026-11-29T14:00:05Z', body: { text: 'Here you go.', engine: 'codex', model: 'test', sources: [],
      elements: [{ type: 'action', action: 'host.engine.enable', risk: 'confirm', label: 'Enable Claude on console.example.test', params: { host: 1, engine: 'claude' }, proposal, expires_at: future }] } },
  ];
  await chattyFixtures(page, () => ({ events }));
  await page.route('**/admin/chatty/proposals/verify', (route) => failCheck
    ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ status: 'error', error: { code: 'unavailable', message: 'Service unavailable' } }) })
    : route.fulfill({ json: { status: 'ok', data: {
      available: true, action: 'host.engine.enable', risk: 'confirm', label: 'Enable Claude on console.example.test', title: 'Enable Claude on console.example.test?', summary: ['Claude becomes available.'],
      confirm_label: 'Enable Claude', confirm_text: null, target: { kind: 'host', id: 1, name: 'console.example.test' },
      plan: { host_id: 1, engine: 'claude', engines_before: ['codex'], engines_after: ['codex', 'claude'] }, params: {}, expires_at: future } } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/dashboard');
  await openChatty(page);
  const panel = panelOf(page);
  await panel.getByRole('button', { name: /Enable Claude on console\.example\.test/ }).click();
  const card = panel.getByRole('region', { name: 'Enable Claude on console.example.test' });
  await expect(card.getByText("Chatty couldn't check this one", { exact: false })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Show the change' })).toHaveCount(0);
  failCheck = false;
  await card.getByRole('button', { name: 'Check again' }).click();
  await expect(panel.getByRole('button', { name: 'Enable Claude', exact: true })).toBeVisible();
});

test('the composer says why a message cannot be sent while the conversation has not loaded', async ({ page }) => {
  let messages = 0;
  await chattyFixtures(page, () => ({ events: [], handle: (path) => { if (path === '/admin/chatty/messages') messages++; return undefined; } }));
  await page.route('**/admin/chatty/session', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ status: 'error', error: { code: 'boom', message: 'Database unavailable' } }) }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/dashboard');
  await openChatty(page);
  const panel = panelOf(page);
  const field = panel.getByRole('textbox', { name: 'Message to Chatty' });
  await field.fill('/status');
  await field.press('Escape');
  await field.press('Enter');
  await expect(panel.getByText("The conversation hasn't loaded yet. Your draft stays here.")).toBeVisible();
  await expect(field).toHaveValue('/status');
  expect(messages).toBe(0);
});

test('the closed launcher shows a request started in another tab from the status, without opening the conversation', async ({ page }) => {
  let sessions = 0;
  await chattyFixtures(page, () => ({ events: [], status: { ...READY_STATUS, active: { id: 'run-elsewhere', phase: 'thinking' } }, active: { id: 'run-elsewhere', status: 'running', generation: 1, steps: 1, phase: 'thinking' } }));
  page.on('request', (r) => { if (r.url().endsWith('/admin/chatty/session')) sessions++; });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  const launcher = chattyRow(page);
  await expect(launcher).toHaveAccessibleName(/, working$/);
  await expect(launcher.locator('svg')).toHaveAttribute('data-pose', 'thinking');
  expect(sessions).toBeGreaterThan(0);
});

test('an agent-session answer explains the wait, and stopping the session is a danger change with the typed name', async ({ page }) => {
  const example = PREVIEWS.agent_session_stop!;
  const decisions: Array<Record<string, unknown>> = [];
  await chattyFixtures(page, () => ({ events: [...STOP_REQUEST, stopChange()], active: STOP_ACTIVE, generation: 7 }));
  await page.route('**/admin/chatty/actions/act-stop/decision', async (route) => {
    decisions.push(route.request().postDataJSON());
    return route.fulfill({ json: { status: 'ok', data: { status: 'approved' } } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/agents');
  await openChatty(page);
  const log = panelOf(page).getByRole('log');
  // Metadata only: the answer says it waits for an answer; the activity names the session, never a tool.
  await expect(log.getByText('waiting for your answer', { exact: false })).toBeVisible();
  await expect(log.getByRole('link', { name: 'Open Agents' })).toHaveAttribute('href', '/admin/agents');
  expect(await plumbing(log)).toEqual([]);
  const card = log.getByRole('region', { name: example.preview.title });
  await expect(card.getByText('Stop requested')).toBeVisible();
  await expect(card.getByText(example.preview.consequences[1]!)).toBeVisible();
  const confirm = card.getByRole('button', { name: `Stop ${AGENT}` });
  await expect(confirm).toBeDisabled();
  await card.getByRole('textbox', { name: /to confirm/ }).fill('carolina');
  await expect(confirm).toBeDisabled();
  await card.getByRole('textbox', { name: /to confirm/ }).fill(AGENT);
  await confirm.click();
  await expect.poll(() => decisions).toEqual([{ generation: 7, approve: true, confirm_text: AGENT }]);
  expect((await new AxeBuilder({ page }).include('aside[aria-label="Chatty"]').analyze()).violations).toEqual([]);
});

test('New chat archives the conversation, the full page lists it read-only, and one or all can be deleted', async ({ page }) => {
  let generation = 7;
  let events: unknown[] = [...AGENT_ANSWER];
  let list = historyList();
  const calls: string[] = [];
  let streams = 0;
  await chattyFixtures(page, () => ({
    events, generation,
    handle: (path) => {
      if (path === '/admin/chatty/conversations') return list;
      if (path === '/admin/chatty/conversations/6') return archivedConversation();
      return undefined;
    },
  }));
  await page.route('**/admin/chatty/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    calls.push('archive');
    generation = 8; events = [];
    list = { ...list, generation: 8, conversations: list.conversations.map((c) => ({ ...c, current: false })) };
    return route.fulfill({ json: { status: 'ok', data: { generation: 8, archived: true } } });
  });
  await page.route('**/admin/chatty/conversations/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const g = Number(new URL(route.request().url()).pathname.split('/').at(-1));
    calls.push(`delete ${g}`);
    list = { ...list, conversations: list.conversations.filter((c) => c.generation !== g) };
    return route.fulfill({ json: { status: 'ok', data: { generation, deleted: true } } });
  });
  await page.route('**/admin/chatty/session', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    calls.push('delete all');
    list = { ...list, conversations: [] };
    return route.fulfill({ json: { status: 'ok', data: { generation: 9 } } });
  });
  await page.route('**/admin/chatty/events', (route) => { streams++; return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await openChatty(page);
  const panel = panelOf(page);
  await expect(panel.getByText('waiting for your answer', { exact: false })).toBeVisible();
  const field = panel.getByRole('textbox', { name: 'Message to Chatty' });
  await field.fill('Draft for later');

  // More → New chat archives (it does not delete) and keeps the draft.
  await panel.getByRole('button', { name: 'More Chatty actions' }).click();
  await page.getByRole('menuitem', { name: 'New chat' }).click();
  await expect.poll(() => calls).toEqual(['archive']);
  await expect(panel.getByText('waiting for your answer', { exact: false })).toHaveCount(0);
  await expect(field).toHaveValue('Draft for later');
  await expect(field).toBeFocused();

  // More → Open full page: the same panel moves into the page; no second conversation stream.
  const before = streams;
  await panel.getByRole('button', { name: 'More Chatty actions' }).click();
  await page.getByRole('menuitem', { name: 'Open full page' }).click();
  await expect(page).toHaveURL(/\/admin\/assistant$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Chatty' })).toBeVisible();
  const main = page.locator('main');
  await expect(main.getByRole('complementary', { name: 'Chatty' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Chatty' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Close Chatty' })).toHaveCount(0);
  await expect(chattyRow(page)).toHaveCount(0);
  await expect(main.getByRole('textbox', { name: 'Message to Chatty' })).toHaveValue('Draft for later');
  expect(streams).toBe(before);
  const directory = page.getByRole('region', { name: 'Conversations' });
  await expect(directory.getByRole('link')).toHaveCount(3);
  await expect(directory.getByRole('heading', { name: 'Today' })).toBeVisible();
  await expect(directory.getByRole('heading', { name: 'Earlier' })).toBeVisible();
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);

  // An archived conversation is read-only: it says so, links still work, nothing can be sent or approved.
  await directory.getByRole('link', { name: new RegExp(`Switch ${HOST.replace(/\./g, '\\.')} to Claude only`) }).click();
  await expect(page).toHaveURL(/\?c=6$/);
  const archived = page.getByRole('region', { name: 'Archived conversation' });
  // A static archive is not a live region.
  await expect(page.locator('main [role=log]')).toHaveCount(0);
  await expect(page.getByRole('note')).toContainText('Read-only archive');
  // The change's target link and the answer's link both open the host.
  await archived.getByRole('button', { name: 'Show the change' }).click();
  await expect(archived.getByRole('link', { name: `Open host ${HOST}` })).toHaveCount(2);
  await expect(archived.getByText('Also pause Codex fleet-wide?')).toHaveCount(0);
  await expect(archived.getByRole('button', { name: /Retry|Not now|Remove Codex/ })).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: 'Chatty' })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);

  // Delete one: a named confirmation, then it leaves the list.
  await page.getByRole('button', { name: 'Delete conversation…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this conversation?' });
  await dialog.getByRole('button', { name: 'Delete conversation' }).click();
  await expect.poll(() => calls).toEqual(['archive', 'delete 6']);
  await expect(page).toHaveURL(/\/admin\/assistant$/);
  await expect(directory.getByRole('link')).toHaveCount(2);

  // Delete all: one confirmation for the whole history.
  await directory.getByRole('button', { name: 'Delete all conversations…' }).click();
  await page.getByRole('dialog', { name: 'Delete all conversations?' }).getByRole('button', { name: 'Delete all conversations' }).click();
  await expect.poll(() => calls).toEqual(['archive', 'delete 6', 'delete all']);
  await expect(directory.getByText('No conversations yet.', { exact: false })).toBeVisible();

  // Leaving the page puts the panel back beside the next page.
  await page.goto('/admin/hosts');
  await expect(chattyRow(page).or(panelOf(page)).first()).toBeVisible();
});

for (const width of [390, 320]) {
  test(`the Chatty page shows the directory or one conversation at ${width} px, never both`, async ({ page }) => {
    await chattyFixtures(page, () => ({
      events: AGENT_ANSWER, generation: 7,
      handle: (path) => path === '/admin/chatty/conversations' ? historyList() : path === '/admin/chatty/conversations/6' ? archivedConversation() : undefined,
    }));
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/admin/assistant');
    const directory = page.getByRole('region', { name: 'Conversations' });
    await expect(directory.getByRole('link')).toHaveCount(3);
    // No modal sheet on this page: the shell stays operable.
    expect(await page.evaluate(() => !!document.querySelector('main')?.closest('[inert]'))).toBe(false);
    await directory.getByRole('link', { name: /Switch/ }).click();
    await expect(directory).toBeHidden();
    await expect(page.getByRole('note')).toContainText('Read-only archive');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
    // The conversation's name has the focus; the way back returns it to the list.
    await expect(page.getByRole('heading', { name: /^Switch/ })).toBeFocused();
    await page.getByRole('button', { name: 'Back to conversations' }).click();
    await expect(page.getByRole('heading', { name: 'Conversations' })).toBeFocused();
    await directory.getByRole('link', { name: new RegExp(`Why is ${AGENT} stuck`) }).click();
    const current = page.locator('main').getByRole('complementary', { name: 'Chatty' });
    await expect(current.getByText('waiting for your answer', { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
  });
}

test('without any conversation a phone opens the start screen, with nothing to go back to', async ({ page }) => {
  await chattyFixtures(page, () => ({ events: [], handle: (path) => path === '/admin/chatty/conversations' ? { generation: 1, limit: 50, conversations: [] } : undefined }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/assistant');
  await expect(page).toHaveURL(/\/admin\/assistant\?c=current$/);
  await expect(page.locator('main').getByRole('textbox', { name: 'Message to Chatty' })).toBeVisible();
  await expect(page.getByText('No conversations yet.')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Back to conversations' })).toHaveCount(0);
});

test('a question from the search goes under the unsent draft, never over it', async ({ page }) => {
  await chattyFixtures(page, () => ({ events: ANSWER }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/hosts');
  await expect(chattyRow(page)).toBeVisible();
  // Kept from an earlier visit: the panel has not been opened since, so nothing has read it yet.
  await page.evaluate(() => localStorage.setItem('chatty:draft:1:1', 'Half a question'));
  const ask = async (question: string) => {
    await page.keyboard.press('Control+k');
    await page.getByPlaceholder('Search fleet or run a command…').fill(question);
    await page.getByRole('option', { name: `Ask Chatty: ${question}` }).click();
  };
  const field = panelOf(page).getByRole('textbox', { name: 'Message to Chatty' });
  await ask('why is the build slow');
  await expect(field).toHaveValue('Half a question\nwhy is the build slow');
  await ask('who uses it');
  await expect(field).toHaveValue('Half a question\nwhy is the build slow\nwho uses it');
  // The kept copy says the same.
  await page.reload();
  await openChatty(page);
  await expect(field).toHaveValue('Half a question\nwhy is the build slow\nwho uses it');
});

test('older messages still loading for one conversation never land in another', async ({ page }) => {
  const three = { ...archivedConversation(), generation: 3, title: 'How much quota is left?', has_older: false,
    events: [{ id: 50, kind: 'user', runId: 'q', createdAt: '2026-11-02T10:00:00Z', body: { text: 'Quota question in three' } }] };
  await chattyFixtures(page, () => ({
    events: AGENT_ANSWER, generation: 7,
    handle: (path) => path === '/admin/chatty/conversations' ? historyList()
      : path === '/admin/chatty/conversations/6' ? { ...archivedConversation(), has_older: true }
      : path === '/admin/chatty/conversations/3' ? three : undefined,
  }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === '/admin/chatty/conversations/6' && url.searchParams.has('before'), async (route) => {
    await gate;
    await route.fulfill({ json: { ...archivedConversation(), has_older: false, events: [{ id: 0, kind: 'user', runId: 'old', createdAt: '2026-11-01T10:00:00Z', body: { text: 'An older question in six' } }] } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/assistant?c=6');
  await page.getByRole('button', { name: 'Load older messages' }).click();
  await expect(page.getByRole('button', { name: 'Loading older messages…' })).toBeVisible();
  await page.getByRole('region', { name: 'Conversations' }).getByRole('link', { name: /How much quota/ }).click();
  await expect(page).toHaveURL(/\?c=3$/);
  await expect(page.getByText('Quota question in three')).toBeVisible();
  release();
  await page.waitForTimeout(500);
  await expect(page.getByText('An older question in six')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Load older messages|Loading older messages…/ })).toHaveCount(0);
  await expect(page.getByText('Older messages did not load', { exact: false })).toHaveCount(0);
});

test('the Current row, the header and the launcher say the same about a proposal and a question', async ({ page }) => {
  const past = new Date(Date.now() - 60_000).toISOString();
  let scenario: 'expired' | 'live' | 'question' = 'expired';
  const run = (phase: string) => ({ id: 'run', status: phase, generation: 1, steps: 3, phase, started_at: past, pending_action_id: phase === 'waiting_confirmation' ? 'act-engines' : null });
  const history = (path: string) => path === '/admin/chatty/conversations' ? historyList() : undefined;
  await chattyFixtures(page, () => scenario === 'question'
    ? { generation: 7, handle: history, status: { ...READY_STATUS, active: { id: 'run', phase: 'waiting_input' } }, events: [...SWITCH_REQUEST, { id: 9, kind: 'question', runId: 'run', createdAt: past, body: { text: 'Both build hosts?', engine: 'claude', model: 'claude-test' } }], active: run('waiting_input') }
    : { generation: 7, handle: history, status: { ...READY_STATUS, active: { id: 'run', phase: 'waiting_confirmation' } }, events: [...SWITCH_REQUEST, engineChange('act-engines', 'pending', scenario === 'expired' ? past : new Date(Date.now() + 25 * 60_000).toISOString())], active: run('waiting_confirmation') });
  await page.setViewportSize({ width: 1440, height: 900 });
  const directory = page.getByRole('region', { name: 'Conversations' });
  const launcherMark = page.locator('.chatty-launcher .needs-you');
  // An expired proposal needs nobody: no "Needs your OK" in the row, no mark on the launcher.
  await page.goto('/admin/assistant');
  await expect(directory.getByText('The proposal expired')).toBeVisible();
  await expect(directory.getByText('Needs your OK')).toHaveCount(0);
  // A live one does, in the row and on the launcher.
  scenario = 'live';
  await page.goto('/admin/assistant');
  await expect(directory.getByText('Needs your OK')).toBeVisible();
  // On its own page Chatty is the marked entry of the sidebar, like every other page.
  await expect(page.getByRole('link', { name: /^Ask Chatty/ })).toHaveAttribute('aria-current', 'page');
  await page.goto('/admin/hosts');
  await expect(chattyRow(page)).toHaveAccessibleName(/, a change needs your OK$/);
  await expect(launcherMark).toBeVisible();
  // A question is a call to action too: row and launcher both mark it.
  scenario = 'question';
  await page.goto('/admin/assistant');
  await expect(directory.getByText('Waiting for your answer')).toBeVisible();
  await page.goto('/admin/hosts');
  await expect(chattyRow(page)).toHaveAccessibleName(/, Chatty asked you something$/);
  await expect(launcherMark).toBeVisible();
});
