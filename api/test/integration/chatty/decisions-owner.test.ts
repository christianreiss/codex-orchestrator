import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { runBootMigrations } from '../../../src/ops/boot-migrations.js';
import { ChattyCoordinator } from '../../../src/services/chatty/coordinator.js';
import { ChattyStore, type RunState } from '../../../src/services/chatty/store.js';
import { DEFAULT_SETTINGS } from '../../../src/services/chatty/contracts.js';
import { CLOSING_FALLBACK } from '../../../src/services/chatty/decisions.js';
import type { ChattyTool } from '../../../src/services/chatty/tools.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
/**
 * Owner-runtime parity for the phase A decision grammar: the same danger,
 * rejection and closing-step rules as the Drizzle path (decisions.test.ts),
 * with the sealed payload and run state read from their cold columns.
 */
describe.skipIf(!config)('Chatty decisions on the owner runtime (real MySQL)', () => {
  it('parks danger, enforces the typed name and answers a rejection in one closing step', { timeout: 120_000 }, async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = loadTestEnv(),
      keyring = testKeyring();
    const slug = `chatty-owner-decide-${randomUUID()}`;
    let userId: number | undefined, sessionId: number | undefined;
    let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    let saved: (typeof schema.versions.$inferSelect)[] = [];
    let co: ChattyCoordinator | undefined;
    try {
      await runBootMigrations(env, pool);
      saved = await db.select().from(schema.versions).where(eq(schema.versions.name, 'chatty_settings'));
      const stamp = new Date().toISOString();
      const [user] = await db.insert(schema.adminUsers).values({ name: slug, username: slug, email: `${slug}@example.test`, passwordHash: 'test-only', accessLevel: 'owner', active: 1, createdAt: stamp, updatedAt: stamp });
      userId = user.insertId;
      const [session] = await db.insert(schema.adminSessions).values({ userId, tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), createdAt: stamp, lastSeenAt: stamp, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
      sessionId = session.insertId;
      const settings = JSON.stringify({ ...DEFAULT_SETTINGS, enabled: true });
      await db.insert(schema.versions).values({ name: 'chatty_settings', version: settings, updatedAt: stamp }).onDuplicateKeyUpdate({ set: { version: settings, updatedAt: stamp } });
      owner = await createOwnedControlPlane({ pool, handle: db, env, keyring, error: () => {} });
      const actor = { userId, sessionId };
      const ran: string[] = [];
      // `host_` names have an owner projection (the host row); id 0 selects none.
      const tool = (name: string, confirm: boolean): ChattyTool => ({
        name,
        description: 'Change a test host',
        capability: 'hosts.manage',
        write: true,
        confirm,
        parameters: {},
        parse: (args) => args as Record<string, unknown>,
        snapshot: async () => null,
        run: async () => {
          ran.push(name);
          return null;
        },
      });
      const tools = [tool('host_test_delete', false), tool('host_test_update', true)];
      const responses: unknown[] = [];
      const inference = {
        availability: vi.fn().mockResolvedValue([{ engine: 'codex', ready: true, reason: null, models: [], default_model: 'test' }]),
        run: vi.fn(async () => ({ response: responses.shift() ?? { kind: 'answer', text: 'Fertig', sources: [] }, engine: 'codex', model: 'test', fallback: false })),
      };
      co = new ChattyCoordinator({ db, env, keyring }, { inference: inference as never, tools, knowledge: { version: 'test', sources: [] } });
      const store: ChattyStore = co.store;
      expect(store.owned).toBeDefined();
      const conversation = await store.session(userId);
      const status = (id: string) => owner!.runtime.state.snapshot().table('chattyRuns').get(id)?.status;
      const until = async (id: string, expected: string) => {
        await vi.waitFor(async () => { await co!.tick(); expect(status(id)).toBe(expected); }, { timeout: 10_000, interval: 50 });
      };
      const actionOf = (runId: string) => owner!.runtime.state.snapshot().table('chattyActions').all().find((a) => a.runId === runId)!;
      const submit = (text: string) => store.submit(actor, { client_message_id: randomUUID(), generation: conversation.generation, text });

      // A danger change from a direct tool still parks, and approval needs the exact typed text.
      responses.push({ kind: 'tool_call', name: 'host_test_delete', arguments: { id: 0 } });
      const first = await submit('Lösche den Testhost');
      await until(first.id, 'waiting_confirmation');
      const pending = actionOf(first.id);
      expect(pending.status).toBe('pending');
      expect(store.owned!.active(userId)).toMatchObject({ phase: 'waiting_confirmation', pending_action_id: pending.id });
      const card = (await store.events(userId, conversation.generation)).find((e) => e.kind === 'action')!.body as Record<string, unknown>;
      expect(card.preview).toMatchObject({ risk: 'danger', confirm_text: '0' });
      await expect(co.decide(actor, pending.id, true, conversation.generation)).rejects.toMatchObject({ status: 409, code: 'chatty_confirm_text' });
      await expect(co.decide(actor, pending.id, true, conversation.generation, { confirm_text: 'wrong' })).rejects.toMatchObject({ code: 'chatty_confirm_text' });
      expect(actionOf(first.id).status).toBe('pending');
      expect(ran).toEqual([]);

      // Declining is a turn: one closing step, which cannot run a tool.
      responses.push({ kind: 'tool_call', name: 'host_test_delete', arguments: { id: 0 } });
      const calls = inference.run.mock.calls.length;
      await co.decide(actor, pending.id, false, conversation.generation, { note: 'Lieber nicht' });
      expect(status(first.id)).toBe('queued');
      const [cold] = await db.select({ state: schema.chattyRuns.stateEnc }).from(schema.chattyRuns).where(eq(schema.chattyRuns.id, first.id));
      const sealed = store.open<RunState>(cold!.state);
      expect(sealed.closing).toBe(true);
      expect(JSON.stringify(sealed.messages.at(-1))).toContain('Lieber nicht');
      await until(first.id, 'succeeded');
      expect(inference.run.mock.calls.length).toBe(calls + 1);
      expect(ran).toEqual([]);
      expect(owner.runtime.state.snapshot().table('chattyActions').all().filter((a) => a.runId === first.id)).toHaveLength(1);
      const tail = (await store.events(userId, conversation.generation)).slice(-2).map((e) => e.body);
      expect(tail[0]).toMatchObject({ status: 'rejected', outcome: 'rejected', note: 'Lieber nicht' });
      expect(tail[1]).toMatchObject({ text: CLOSING_FALLBACK });

      // The typed name approves; an ordinary confirm change needs none.
      responses.push({ kind: 'tool_call', name: 'host_test_update', arguments: { id: 0 } });
      const second = await submit('Ändere den Testhost');
      await until(second.id, 'waiting_confirmation');
      const ordinary = actionOf(second.id);
      const ordinaryCard = (await store.events(userId, conversation.generation)).filter((e) => e.kind === 'action').at(-1)!.body as Record<string, unknown>;
      expect(ordinaryCard.preview).toMatchObject({ risk: 'confirm', confirm_text: null });
      await co.decide(actor, ordinary.id, true, conversation.generation);
      expect(status(second.id)).toBe('queued');
      await until(second.id, 'succeeded');
      expect(ran).toEqual(['host_test_update']);

      // The exact typed name approves a danger change, which then runs once.
      responses.push({ kind: 'tool_call', name: 'host_test_delete', arguments: { id: 0 } });
      const third = await submit('Lösche ihn doch');
      await until(third.id, 'waiting_confirmation');
      await co.decide(actor, actionOf(third.id).id, true, conversation.generation, { confirm_text: ' 0 ' });
      await until(third.id, 'succeeded');
      expect(ran).toEqual(['host_test_update', 'host_test_delete']);
      const receipts = (await store.events(userId, conversation.generation)).filter((e) => e.kind === 'result' && e.runId === third.id).map((e) => e.body);
      expect(receipts).toEqual([
        expect.objectContaining({ status: 'approved', outcome: 'approved' }),
        expect.objectContaining({ status: 'succeeded', outcome: 'applied' }),
      ]);
    } finally {
      co?.stop();
      const epoch = owner?.runtime.state.revision().epoch;
      await owner?.close();
      if (epoch) await db.delete(schema.controlPlaneCommandReceipts).where(eq(schema.controlPlaneCommandReceipts.ownerEpoch, epoch));
      if (userId) {
        await db.delete(schema.chattyActions).where(eq(schema.chattyActions.userId, userId));
        await db.delete(schema.chattyEvents).where(eq(schema.chattyEvents.userId, userId));
        await db.delete(schema.chattyRuns).where(eq(schema.chattyRuns.userId, userId));
        await db.delete(schema.chattySessions).where(eq(schema.chattySessions.userId, userId));
      }
      if (sessionId) await db.delete(schema.adminSessions).where(eq(schema.adminSessions.id, sessionId));
      if (userId) await db.delete(schema.adminUsers).where(eq(schema.adminUsers.id, userId));
      await db.delete(schema.versions).where(eq(schema.versions.name, 'chatty_settings'));
      if (saved.length) await db.insert(schema.versions).values(saved);
      await pool.end();
    }
  });
});
