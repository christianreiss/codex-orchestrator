import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { runBootMigrations } from '../../../src/ops/boot-migrations.js';
import { ChattyCoordinator } from '../../../src/services/chatty/coordinator.js';
import { DEFAULT_SETTINGS } from '../../../src/services/chatty/contracts.js';
import type { ChattyTool } from '../../../src/services/chatty/tools.js';
import type { Database } from '../../../src/db/client.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();

/**
 * `@` mentions in the owner runtime (the Drizzle path is covered in chatty.test.ts):
 * the user event keeps the mentions, each is read with the operator's capability,
 * and unreadable ones are dropped and counted, exactly as in the Drizzle store.
 */
describe.skipIf(!config)('Chatty mentions in the owner runtime (real MySQL)', () => {
  it('stores the mentions with the message, reads the readable one and counts the rest', { timeout: 120_000 }, async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const db = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
    const env = loadTestEnv(), keyring = testKeyring();
    const slug = `chatty-owner-mentions-${randomUUID().slice(0, 8)}`;
    let userId: number | undefined, adminSessionId: number | undefined;
    let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    let co: ChattyCoordinator | undefined;
    let saved: (typeof schema.versions.$inferSelect)[] = [];
    try {
      await runBootMigrations(env, pool);
      saved = await db.select().from(schema.versions).where(eq(schema.versions.name, 'chatty_settings'));
      const stamp = new Date().toISOString();
      const [user] = await db.insert(schema.adminUsers).values({ name: slug, username: slug, email: `${slug}@example.test`, passwordHash: 'test-only', accessLevel: 'admin', active: 1, createdAt: stamp, updatedAt: stamp });
      userId = user.insertId;
      const [admin] = await db.insert(schema.adminSessions).values({ userId, tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), createdAt: stamp, lastSeenAt: stamp, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
      adminSessionId = admin.insertId;
      const settings = JSON.stringify({ ...DEFAULT_SETTINGS, enabled: true });
      await db.insert(schema.versions).values({ name: 'chatty_settings', version: settings, updatedAt: stamp }).onDuplicateKeyUpdate({ set: { version: settings, updatedAt: stamp } });
      // Owner users must exist before hydration: the owner authorizes from its own state.
      owner = await createOwnedControlPlane({ pool, handle: db, env, keyring, error: () => {} });

      const read = (name: string, capability: ChattyTool['capability'], run: ChattyTool['run']): ChattyTool => ({
        name, description: name, capability, write: false, confirm: false, parameters: {}, parse: (args) => args as Record<string, unknown>, run,
      });
      const hostRead = vi.fn(async () => ({ fqdn: 'secret.example' }));
      const tools = [
        // Not held by the run's role below: the host mention is dropped, never read.
        read('host_read', 'hosts.manage', hostRead),
        read('account_read', 'auth.read_metadata', async (_c, a) => ({ id: a.id, label: 'Claude Max', api_key: 'sk-hidden' })),
        read('project_read', 'projects.read', async () => { throw new Error('Project not found'); }),
      ];
      const inference = {
        availability: vi.fn().mockResolvedValue([{ engine: 'codex', ready: true, reason: null, models: [], default_model: 'test' }]),
        run: vi.fn(async () => ({ response: { kind: 'answer', text: 'Claude Max has headroom.', sources: [] }, engine: 'codex', model: 'test', fallback: false })),
      };
      co = new ChattyCoordinator({ db, env, keyring }, { inference: inference as never, tools, knowledge: { version: 'test', sources: [] } });
      const store = co.store;
      expect(store.owned).toBeDefined();
      const actor = { userId, sessionId: adminSessionId };
      const conversation = await store.session(userId);
      const mentions = [{ kind: 'account', id: '3' }, { kind: 'host', id: '8' }, { kind: 'project', id: 'apollo' }];
      const run = await store.submit(actor, { client_message_id: randomUUID(), generation: conversation.generation, text: 'How is @Claude Max, @web01 and @apollo?', mentions });
      const authorized = await store.authorize(actor);
      const spy = vi.spyOn(co.store, 'authorize').mockResolvedValue({ ...authorized, accessLevel: 'viewer' });
      await vi.waitFor(async () => {
        await co!.tick();
        expect(owner!.runtime.state.snapshot().table('chattyRuns').get(run.id)?.status).toBe('succeeded');
      }, { timeout: 15_000, interval: 50 });
      spy.mockRestore();

      expect(hostRead).not.toHaveBeenCalled();
      const prompt = (inference.run.mock.calls[0] as unknown[])[0] as string;
      expect(prompt).toContain('"role":"mentions"');
      expect(prompt).toContain('Claude Max');
      expect(prompt).toContain('"dropped":2');
      expect(prompt).not.toContain('secret.example');
      expect(prompt).not.toContain('sk-hidden');
      const events = await store.events(userId, conversation.generation);
      expect(events.find((e) => e.runId === run.id && e.kind === 'user')!.body).toMatchObject({ mentions });
      expect(events.find((e) => e.runId === run.id && e.kind === 'status')!.body).toMatchObject({
        activity: { kind: 'check', label: 'Left out 2 mentions: not found, or not readable with your permissions. Read the other one.' },
      });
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
      if (adminSessionId) await db.delete(schema.adminSessions).where(eq(schema.adminSessions.id, adminSessionId));
      if (userId) await db.delete(schema.adminUsers).where(eq(schema.adminUsers.id, userId));
      await db.delete(schema.versions).where(eq(schema.versions.name, 'chatty_settings'));
      if (saved.length) await db.insert(schema.versions).values(saved);
      await pool.end();
    }
  });
});
