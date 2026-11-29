import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { adminSessions, adminUsers, chattyActions, chattyEvents, chattyRuns, versions } from '../../../src/db/schema.js';
import { ChattyStore, now, later, type RunState } from '../../../src/services/chatty/store.js';
import { ChattyCoordinator } from '../../../src/services/chatty/coordinator.js';
import { CLOSING_FALLBACK } from '../../../src/services/chatty/decisions.js';
import type { ChattyTool } from '../../../src/services/chatty/tools.js';
import type { ChattyActor } from '../../../src/services/chatty/contracts.js';

/**
 * Chatty phase A decision grammar on the Drizzle path: server-enforced danger
 * confirmation, danger forcing a pending card, a declined change answered in
 * one closing step, and activity lines instead of tool names.
 */
const handle = await getTestDb();
describe.skipIf(!handle)('Chatty decisions (isolated MySQL)', () => {
  const db = handle ? handle.db : (undefined as never);
  const store = new ChattyStore(db, testKeyring());
  const prefix = `chatty-decide-${randomUUID().slice(0, 8)}`;
  let actor: ChattyActor;
  beforeAll(async () => {
    const [u] = await db
      .insert(adminUsers)
      .values({ username: prefix, email: `${prefix}@example.invalid`, name: prefix, passwordHash: 'unused', accessLevel: 'admin', active: 1, createdAt: now(), updatedAt: now() })
      .$returningId();
    const [s] = await db
      .insert(adminSessions)
      .values({ userId: u!.id, tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), createdAt: now(), lastSeenAt: now(), expiresAt: later(3600000) })
      .$returningId();
    actor = { userId: u!.id, sessionId: s!.id };
    await store.session(actor.userId);
  });
  beforeEach(async () => {
    await db.delete(chattyEvents).where(eq(chattyEvents.userId, actor.userId));
    await db.delete(chattyActions).where(eq(chattyActions.userId, actor.userId));
    await db.delete(chattyRuns).where(eq(chattyRuns.userId, actor.userId));
    await db.delete(versions).where(eq(versions.name, prefix));
  });
  afterAll(async () => {
    await db.delete(chattyEvents).where(eq(chattyEvents.userId, actor.userId));
    await db.delete(chattyActions).where(eq(chattyActions.userId, actor.userId));
    await db.delete(chattyRuns).where(eq(chattyRuns.userId, actor.userId));
    await db.delete(adminSessions).where(eq(adminSessions.userId, actor.userId));
    await db.delete(adminUsers).where(eq(adminUsers.id, actor.userId));
    await db.delete(versions).where(eq(versions.name, prefix));
    await handle!.pool.end();
  });
  const input = (text: string) => ({ client_message_id: randomUUID(), generation: 1, text });
  const writeTool = (name: string, confirm: boolean): ChattyTool => ({
    name,
    description: 'Change a test setting',
    capability: 'settings.manage',
    write: true,
    confirm,
    parameters: {},
    parse: (args) => args as Record<string, unknown>,
    snapshot: async (c) =>
      (await c.db.select().from(versions).where(eq(versions.name, prefix)).for('update'))[0]?.version ?? null,
    run: async (c) => {
      await c.db.insert(versions).values({ name: prefix, version: 'after', updatedAt: now() }).onDuplicateKeyUpdate({ set: { version: 'after' } });
      return { value: 'after' };
    },
  });
  const readTool: ChattyTool = {
    name: 'host_read',
    title: 'Read host',
    description: 'Read a host',
    capability: 'hosts.read',
    write: false,
    confirm: false,
    parameters: {},
    parse: (args) => args as Record<string, unknown>,
    run: async () => ({ id: 8, fqdn: 'web01.example.org' }),
  };
  function coordinator(tools: ChattyTool[], responses: unknown[], run?: (signal: AbortSignal) => Promise<unknown>) {
    const inference = {
      availability: vi.fn().mockResolvedValue([{ engine: 'codex', ready: true, reason: null, models: [{ id: 'test', display_name: 'Test' }], default_model: 'test' }]),
      run: vi.fn(async (_prompt: string, _selection: unknown, _settings: unknown, signal: AbortSignal) => {
        const next = responses.shift();
        if (next === 'hang' && run) return run(signal);
        return { response: next ?? { kind: 'answer', text: 'Fertig', sources: [] }, engine: 'codex', model: 'test', fallback: false };
      }),
    };
    return new ChattyCoordinator({ db, keyring: testKeyring(), env: loadTestEnv() }, { inference: inference as never, tools, knowledge: { version: 'test', sources: [] } });
  }
  const status = async (id: string) => (await db.select().from(chattyRuns).where(eq(chattyRuns.id, id)))[0]!.status;
  async function waitFor(id: string, expected: string) {
    await vi.waitFor(async () => expect(await status(id)).toBe(expected), { timeout: 5000, interval: 20 });
  }
  const action = async (runId: string) => (await db.select().from(chattyActions).where(eq(chattyActions.runId, runId)))[0]!;
  const value = async () => (await db.select().from(versions).where(eq(versions.name, prefix)))[0]?.version;
  const events = () => store.events(actor.userId, 1);

  it('parks a danger change from a direct tool and refuses approval without the exact typed name', async () => {
    const tool = writeTool('test_delete', false);
    const co = coordinator([tool], [{ kind: 'tool_call', name: tool.name, arguments: {} }]);
    const request = await store.submit(actor, input('Lösche den Test'));
    await co.tick();
    await waitFor(request.id, 'waiting_confirmation');
    const pending = await action(request.id);
    expect(pending.status).toBe('pending');
    const card = (await events()).find((e) => e.kind === 'action')!.body as Record<string, unknown>;
    expect(card.preview).toMatchObject({ risk: 'danger', confirm_text: 'Delete test', title: 'Delete test' });
    expect(await store.active(actor.userId)).toMatchObject({ phase: 'waiting_confirmation', pending_action_id: pending.id, started_at: expect.any(String) });
    await expect(co.decide(actor, pending.id, true, 1)).rejects.toMatchObject({ status: 409, code: 'chatty_confirm_text' });
    await expect(co.decide(actor, pending.id, true, 1, { confirm_text: 'Delete' })).rejects.toMatchObject({ code: 'chatty_confirm_text' });
    expect((await action(request.id)).status).toBe('pending');
    expect(await status(request.id)).toBe('waiting_confirmation');
    await co.tick();
    expect(await value()).toBeUndefined();
    await co.decide(actor, pending.id, true, 1, { confirm_text: 'Delete test' });
    await co.tick();
    await waitFor(request.id, 'succeeded');
    expect(await value()).toBe('after');
    const receipt = (await events()).filter((e) => e.kind === 'result').map((e) => e.body);
    expect(receipt).toEqual([
      expect.objectContaining({ status: 'approved', outcome: 'approved' }),
      expect.objectContaining({ status: 'succeeded', outcome: 'applied', summary: ['Done: Delete test'] }),
    ]);
  });

  it('answers a declined change in exactly one closing step, with the note', async () => {
    const tool = writeTool('test_update', true);
    const co = coordinator([tool], [
      { kind: 'tool_call', name: tool.name, arguments: { value: 'x' } },
      { kind: 'answer', text: 'Alles klar, dann lasse ich es.', sources: [] },
    ]);
    const request = await store.submit(actor, input('Ändern'));
    await co.tick();
    await waitFor(request.id, 'waiting_confirmation');
    const calls = vi.mocked(co.inference.run).mock.calls.length;
    await co.decide(actor, (await action(request.id)).id, false, 1, { note: 'Nicht heute' });
    expect(await status(request.id)).toBe('queued');
    await co.tick();
    await waitFor(request.id, 'succeeded');
    expect(vi.mocked(co.inference.run).mock.calls.length).toBe(calls + 1);
    const prompt = vi.mocked(co.inference.run).mock.calls.at(-1)![0] as string;
    expect(prompt).toContain('"rejected":true');
    expect(prompt).toContain('Nicht heute');
    expect(await value()).toBeUndefined();
    expect((await action(request.id)).status).toBe('rejected');
    const tail = (await events()).slice(-2).map((e) => [e.kind, e.body]);
    expect(tail[0]).toEqual(['result', expect.objectContaining({ status: 'rejected', outcome: 'rejected', note: 'Nicht heute' })]);
    expect(tail[1]).toEqual(['answer', expect.objectContaining({ text: 'Alles klar, dann lasse ich es.' })]);
  });

  it('never runs a tool in the closing step', async () => {
    const tool = writeTool('test_update', true);
    const co = coordinator([tool], [
      { kind: 'tool_call', name: tool.name, arguments: {} },
      { kind: 'tool_call', name: tool.name, arguments: {} },
    ]);
    const request = await store.submit(actor, input('Ändern'));
    await co.tick();
    await waitFor(request.id, 'waiting_confirmation');
    await co.decide(actor, (await action(request.id)).id, false, 1);
    await co.tick();
    await waitFor(request.id, 'succeeded');
    expect(await db.select().from(chattyActions).where(eq(chattyActions.runId, request.id))).toHaveLength(1);
    expect((await events()).at(-1)!.body).toMatchObject({ text: CLOSING_FALLBACK });
    const state = store.open<RunState>((await db.select().from(chattyRuns).where(eq(chattyRuns.id, request.id)))[0]!.stateEnc);
    expect(state.closing).toBe(false);
  });

  it('lets Stop cancel the closing step', async () => {
    const tool = writeTool('test_update', true);
    let started = false;
    const co = coordinator([tool], [{ kind: 'tool_call', name: tool.name, arguments: {} }, 'hang'], (signal) => {
      started = true;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const request = await store.submit(actor, input('Ändern'));
    await co.tick();
    await waitFor(request.id, 'waiting_confirmation');
    await co.decide(actor, (await action(request.id)).id, false, 1, { note: 'Nein' });
    await co.tick();
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 5000, interval: 20 });
    expect(await store.active(actor.userId)).toMatchObject({ phase: 'thinking' });
    await store.cancel(actor.userId, request.id);
    co.stop(request.id);
    await waitFor(request.id, 'cancelled');
    expect(await value()).toBeUndefined();
  });

  it('records reads as human activity lines, never as tool names', async () => {
    const co = coordinator([readTool], [
      { kind: 'tool_call', name: 'tool_search', arguments: { query: 'host' } },
      { kind: 'tool_call', name: 'host_read', arguments: { id: 8 } },
      { kind: 'tool_call', name: 'missing_tool', arguments: {} },
    ]);
    const request = await store.submit(actor, input('Wie geht es web01?'));
    await co.tick();
    await waitFor(request.id, 'succeeded');
    const statuses = (await events()).filter((e) => e.kind === 'status').map((e) => e.body);
    expect(statuses).toEqual([
      expect.objectContaining({ text: 'Looked for the right tool', activity: { kind: 'discover', label: 'Looked for the right tool' } }),
      expect.objectContaining({ text: 'Read host web01.example.org', activity: expect.objectContaining({ kind: 'read', target: { kind: 'host', id: 8, name: 'web01.example.org' } }) }),
      expect.objectContaining({ error: true, activity: expect.objectContaining({ kind: 'error', label: "Couldn't run that step: Unknown or unavailable Chatty tool" }) }),
    ]);
    for (const body of statuses) expect(String(body.text)).not.toMatch(/\b(tool_search|host_read|missing_tool)\b/);
  });
});
