import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { ownerPresence } from '../../../src/control-plane/presence.js';
import { runBootMigrations } from '../../../src/ops/boot-migrations.js';
import { ChattyCoordinator } from '../../../src/services/chatty/coordinator.js';
import { DEFAULT_SETTINGS } from '../../../src/services/chatty/contracts.js';
import { administrationTools } from '../../../src/services/chatty/tools.js';
import type { Database } from '../../../src/db/client.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();

/**
 * "Stop agent session" (operator decision 2026-11-29): a danger change through the
 * native stop service, approved only with the typed session name, in both the
 * Drizzle path and the owner runtime (where it must compose as one domain command).
 */
describe.skipIf(!config)('Chatty stops an agent session only with the typed name (real MySQL)', () => {
  for (const mode of ['drizzle', 'owner'] as const)
    it(`${mode}: parks a danger card, refuses a wrong name, then requests the stop once`, { timeout: 120_000 }, async () => {
      const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
      const db = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
      const env = loadTestEnv(), keyring = testKeyring();
      const slug = `chatty-stop-${mode}-${randomUUID().slice(0, 8)}`;
      const sessionId = randomUUID(), instanceId = randomUUID();
      let userId: number | undefined, adminSessionId: number | undefined, hostId: number | undefined;
      let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
      let co: ChattyCoordinator | undefined;
      const saved = { settings: [] as (typeof schema.versions.$inferSelect)[], portal: [] as (typeof schema.versions.$inferSelect)[] };
      try {
        await runBootMigrations(env, pool);
        saved.settings = await db.select().from(schema.versions).where(eq(schema.versions.name, 'chatty_settings'));
        saved.portal = await db.select().from(schema.versions).where(eq(schema.versions.name, 'agent_portal_enabled'));
        const stamp = new Date().toISOString();
        const [user] = await db.insert(schema.adminUsers).values({ name: slug, username: slug, email: `${slug}@example.test`, passwordHash: 'test-only', accessLevel: 'owner', active: 1, createdAt: stamp, updatedAt: stamp });
        userId = user.insertId;
        const [admin] = await db.insert(schema.adminSessions).values({ userId, tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), createdAt: stamp, lastSeenAt: stamp, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
        adminSessionId = admin.insertId;
        const settings = JSON.stringify({ ...DEFAULT_SETTINGS, enabled: true });
        await db.insert(schema.versions).values({ name: 'chatty_settings', version: settings, updatedAt: stamp }).onDuplicateKeyUpdate({ set: { version: settings, updatedAt: stamp } });
        await db.insert(schema.versions).values({ name: 'agent_portal_enabled', version: '1', updatedAt: stamp }).onDuplicateKeyUpdate({ set: { version: '1', updatedAt: stamp } });
        const [host] = await db.insert(schema.hosts).values({ fqdn: `${slug}.example.test`, apiKey: randomUUID(), secure: 1, status: 'active', engines: 'claude', createdAt: stamp, updatedAt: stamp });
        hostId = host.insertId;
        await db.insert(schema.agentSessions).values({
          id: sessionId, hostId, launchName: 'Stopptest', engine: 'claude', username: 'root', cwd: '/test', invocationKind: 'native', status: 'active',
          bindingGeneration: 2, hostAuthFingerprint: '0'.repeat(64), bridgeTokenHash: '0'.repeat(64), bridgeExpiresAt: stamp,
          startedAt: stamp, heartbeatAt: stamp, expiresAt: new Date(Date.now() + 3600_000).toISOString(), createdAt: stamp, updatedAt: stamp,
        });
        await db.insert(schema.agentNativeControls).values({ sessionId, instanceId, bindingGeneration: 2, status: 'ready', updatedAt: new Date().toISOString() });
        if (mode === 'owner') {
          owner = await createOwnedControlPlane({ pool, handle: db, env, keyring, error: () => {} });
          // Owner availability is a live session attachment of that native instance.
          ownerPresence(owner.runtime).attach({
            connectionId: randomUUID(), hostId, username: 'root',
            scope: { topic: 'session', session_id: sessionId, binding_generation: 2, native_instance_id: instanceId } as never,
          });
        }
        const responses: unknown[] = [{ kind: 'tool_call', name: 'agent_session_stop', arguments: { id: sessionId } }];
        const inference = {
          availability: vi.fn().mockResolvedValue([{ engine: 'codex', ready: true, reason: null, models: [], default_model: 'test' }]),
          run: vi.fn(async () => ({ response: responses.shift() ?? { kind: 'answer', text: 'Stop angefragt', sources: [] }, engine: 'codex', model: 'test', fallback: false })),
        };
        co = new ChattyCoordinator({ db, env, keyring }, { inference: inference as never, tools: administrationTools(), knowledge: { version: 'test', sources: [] } });
        const store = co.store;
        expect(!!store.owned).toBe(mode === 'owner');
        const actor = { userId, sessionId: adminSessionId };
        const conversation = await store.session(userId);
        const status = async (id: string) =>
          owner ? owner.runtime.state.snapshot().table('chattyRuns').get(id)?.status : (await db.select().from(schema.chattyRuns).where(eq(schema.chattyRuns.id, id)))[0]?.status;
        const until = async (id: string, expected: string) => {
          await vi.waitFor(async () => { await co!.tick(); expect(await status(id)).toBe(expected); }, { timeout: 15_000, interval: 50 });
        };
        const run = await store.submit(actor, { client_message_id: randomUUID(), generation: conversation.generation, text: 'Stoppe Stopptest' });
        await until(run.id, 'waiting_confirmation');
        const events = await store.events(userId, conversation.generation);
        const card = events.find((e) => e.kind === 'action')!.body as Record<string, unknown>;
        expect(card.preview).toMatchObject({ risk: 'danger', confirm_text: 'Stopptest', title: `Stop agent session Stopptest on ${slug}.example.test` });
        const actionId = String(card.id);
        await expect(co.decide(actor, actionId, true, conversation.generation, { confirm_text: 'stopptest-falsch' })).rejects.toMatchObject({ code: 'chatty_confirm_text' });
        const control = async () =>
          owner ? owner.runtime.state.snapshot().table('agentNativeControls').get(sessionId) : (await db.select().from(schema.agentNativeControls).where(eq(schema.agentNativeControls.sessionId, sessionId)))[0];
        expect((await control())?.requestId).toBeNull();
        await co.decide(actor, actionId, true, conversation.generation, { confirm_text: 'Stopptest' });
        await until(run.id, 'succeeded');
        const after = await control();
        expect(after).toMatchObject({ status: 'requested', actorId: userId });
        expect(after?.requestId).toMatch(/^[0-9a-f-]{36}$/);
        const receipt = (await store.events(userId, conversation.generation)).filter((e) => e.kind === 'result').at(-1)!.body;
        expect(receipt).toMatchObject({ outcome: 'applied', summary: [`Stop requested for Stopptest on ${slug}.example.test; it ends when its wrapper confirms`] });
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
        await db.delete(schema.agentNativeControls).where(eq(schema.agentNativeControls.sessionId, sessionId));
        await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, sessionId));
        if (hostId) await db.delete(schema.hosts).where(eq(schema.hosts.id, hostId));
        if (adminSessionId) await db.delete(schema.adminSessions).where(eq(schema.adminSessions.id, adminSessionId));
        if (userId) await db.delete(schema.adminUsers).where(eq(schema.adminUsers.id, userId));
        for (const name of ['chatty_settings', 'agent_portal_enabled']) await db.delete(schema.versions).where(eq(schema.versions.name, name));
        for (const rows of [saved.settings, saved.portal]) if (rows.length) await db.insert(schema.versions).values(rows);
        await pool.end();
      }
    });
});
