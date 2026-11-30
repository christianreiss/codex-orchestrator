import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { runBootMigrations } from '../../../src/ops/boot-migrations.js';
import { ChattyStore } from '../../../src/services/chatty/store.js';
import { CHATTY_HISTORY_LIMIT, CHATTY_HISTORY_MS } from '../../../src/services/chatty/contracts.js';
import { ServerRetentionService } from '../../../src/services/server-retention/index.js';
import { runOwnerHistoryRetention } from '../../../src/services/server-retention/owner.js';
import type { Database } from '../../../src/db/client.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
type Fixture = { db: Database; userId: number; sessionId: number };

async function fixture(db: Database, stamp = new Date().toISOString()): Promise<Fixture> {
  const name = `chatty-history-${randomUUID()}`;
  const [u] = await db.insert(schema.adminUsers).values({
    name, username: name, email: `${name}@test.example`, passwordHash: 'test', accessLevel: 'owner', active: 1, createdAt: stamp, updatedAt: stamp,
  });
  const [s] = await db.insert(schema.adminSessions).values({
    userId: u.insertId, tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), createdAt: stamp, lastSeenAt: stamp,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  return { db, userId: u.insertId, sessionId: s.insertId };
}
async function cleanup(f: Fixture) {
  await f.db.delete(schema.adminSessions).where(eq(schema.adminSessions.userId, f.userId));
  await f.db.delete(schema.adminUsers).where(eq(schema.adminUsers.id, f.userId));
}

/**
 * One scenario, run against the Drizzle store and the owner-runtime store: both
 * must give the same observable history (parity).
 */
async function scenario(store: ChattyStore, f: Fixture) {
  const actor = { userId: f.userId, sessionId: f.sessionId };
  const transcript: unknown[] = [];
  const g = (await store.session(f.userId)).generation;
  // An empty conversation is not archived and burns no generation.
  expect(await store.archive(f.userId)).toEqual({ generation: g, archived: false, cancelled: null });
  const first = await store.submit(actor, { client_message_id: randomUUID(), generation: g, text: '  Warum   ist web01 offline und was kann ich tun, bevor ich den Host neu starte? Bitte kurz.  ' });
  const archived = await store.archive(f.userId);
  expect(archived).toEqual({ generation: g + 1, archived: true, cancelled: first.id });
  const [run] = await f.db.select().from(schema.chattyRuns).where(eq(schema.chattyRuns.id, first.id));
  expect(run!.status).toBe('cancelled');
  expect(store.open(run!.inputEnc)).toBeNull();
  const old = await store.conversation(f.userId, g);
  expect(old).toMatchObject({ generation: g, read_only: true, current: false });
  expect(old.title).toHaveLength(80);
  expect(old.title).toBe('Warum ist web01 offline und was kann ich tun, bevor ich den Host neu starte? Bi…');
  expect(old.events.map((e) => e.kind)).toEqual(['user', 'status']);
  expect(old.events[1]!.body).toMatchObject({ status: 'cancelled' });
  const [row] = await f.db.select().from(schema.chattyConversations).where(eq(schema.chattyConversations.userId, f.userId));
  expect(row!.titleEnc).toMatch(/^sbox:v1/);
  expect(row!.titleEnc).not.toContain('web01');
  // The old generation is fenced: an old tab cannot send into it.
  await expect(store.submit(actor, { client_message_id: randomUUID(), generation: g, text: 'old tab' })).rejects.toThrow('cleared');
  await store.submit(actor, { client_message_id: randomUUID(), generation: g + 1, text: 'Second question' });
  const list = await store.conversations(f.userId);
  transcript.push(list.conversations.map(({ title, current, generation }) => ({ title, current, generation: generation - g })));
  expect(list.conversations.map((c) => [c.generation, c.current])).toEqual([[g + 1, true], [g, false]]);
  // Delete one archived conversation.
  expect(await store.deleteConversation(f.userId, g)).toEqual({ generation: g + 1, deleted: true, cancelled: null });
  await expect(store.conversation(f.userId, g)).rejects.toThrow('not found');
  await expect(store.deleteConversation(f.userId, g)).rejects.toThrow('not found');
  expect(await f.db.select().from(schema.chattyEvents).where(and(eq(schema.chattyEvents.userId, f.userId), eq(schema.chattyEvents.generation, g)))).toEqual([]);
  // Deleting the current conversation starts a new one and cancels its request.
  const current = await store.active(f.userId);
  expect(await store.deleteConversation(f.userId, g + 1)).toEqual({ generation: g + 2, deleted: true, cancelled: current!.id });
  expect((await store.conversations(f.userId)).conversations).toEqual([]);
  // The newest 50 archived conversations survive.
  let generation = g + 2;
  for (let i = 0; i < CHATTY_HISTORY_LIMIT + 2; i++) {
    const sent = await store.submit(actor, { client_message_id: randomUUID(), generation, text: `Question ${i}` });
    await store.cancel(f.userId, sent.id);
    generation = (await store.archive(f.userId)).generation;
  }
  const capped = await store.conversations(f.userId);
  expect(capped.conversations).toHaveLength(CHATTY_HISTORY_LIMIT);
  expect(capped.conversations[0]!.title).toBe(`Question ${CHATTY_HISTORY_LIMIT + 1}`);
  expect(capped.conversations.at(-1)!.title).toBe('Question 2');
  const rows = await f.db.select().from(schema.chattyConversations).where(eq(schema.chattyConversations.userId, f.userId));
  expect(rows).toHaveLength(CHATTY_HISTORY_LIMIT);
  transcript.push(capped.conversations.length);
  // Clear deletes the current and every archived conversation.
  await store.clear(f.userId);
  expect(await f.db.select().from(schema.chattyConversations).where(eq(schema.chattyConversations.userId, f.userId))).toEqual([]);
  expect(await f.db.select().from(schema.chattyEvents).where(eq(schema.chattyEvents.userId, f.userId))).toEqual([]);
  return transcript;
}

describe.skipIf(!config)('Chatty history on real MySQL (Drizzle and owner parity)', () => {
  it('archives, lists, reads, deletes, caps and clears identically in both stores', { timeout: 180_000 }, async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const env = loadTestEnv(), keyring = testKeyring();
    const plain = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
    const fixtures: Fixture[] = [];
    let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    try {
      await runBootMigrations(env, pool);
      const a = await fixture(plain);
      fixtures.push(a);
      const drizzleTranscript = await scenario(new ChattyStore(plain, keyring), a);
      // Owner users must exist before hydration: the owner authorizes from its own state.
      const b = await fixture(plain);
      fixtures.push(b);
      const ownedHandle = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
      owner = await createOwnedControlPlane({ pool, handle: ownedHandle, env, keyring, error: (e) => { throw e; } });
      const ownedStore = new ChattyStore(ownedHandle, keyring);
      expect(ownedStore.owned).toBeDefined();
      const ownerTranscript = await scenario(ownedStore, { ...b, db: plain });
      expect(ownerTranscript).toEqual(drizzleTranscript);
    } finally {
      await owner?.close();
      for (const f of fixtures) await cleanup(f);
      await pool.end();
    }
  });

  it('purges archived conversations 90 days after their last activity in both retention paths', { timeout: 120_000 }, async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring = testKeyring();
    const db = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
    const fixtures: Fixture[] = [];
    let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    const aged = new Date(Date.now() - CHATTY_HISTORY_MS - 60_000).toISOString();
    const young = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const seed = async (f: Fixture) => {
      await db.insert(schema.chattySessions).values({ userId: f.userId, generation: 3, selection: { engine: null, model: null }, updatedAt: young });
      for (const [generation, at] of [[1, aged], [2, young], [3, young]] as const) {
        await db.insert(schema.chattyEvents).values({ userId: f.userId, generation, runId: null, kind: 'user', bodyEnc: 'sealed', createdAt: at });
        if (generation < 3) await db.insert(schema.chattyConversations).values({ userId: f.userId, generation, titleEnc: 'sealed', createdAt: at, updatedAt: at });
      }
    };
    const generations = async (f: Fixture) => ({
      rows: (await db.select().from(schema.chattyConversations).where(eq(schema.chattyConversations.userId, f.userId))).map((r) => r.generation).sort(),
      events: (await db.select().from(schema.chattyEvents).where(eq(schema.chattyEvents.userId, f.userId))).map((r) => r.generation).sort(),
    });
    try {
      await runBootMigrations(env, pool);
      const a = await fixture(db, young);
      fixtures.push(a);
      await seed(a);
      // A one-day history_hours policy no longer empties Chatty history (it only reconciles stale runs).
      await new ServerRetentionService(db).purgeFamily('chatty');
      expect(await generations(a)).toEqual({ rows: [2], events: [2, 3] });
      const b = await fixture(db, young);
      fixtures.push(b);
      await seed(b);
      const ownedHandle = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
      owner = await createOwnedControlPlane({ pool, handle: ownedHandle, env, keyring, error: (e) => { throw e; } });
      await runOwnerHistoryRetention(ownedHandle, owner.runtime, 'chatty', env);
      expect(await generations(b)).toEqual({ rows: [2], events: [2, 3] });
      expect(owner.runtime.state.snapshot().table('chattyConversations').by('userId', b.userId).map((r) => r.generation)).toEqual([2]);
    } finally {
      await owner?.close();
      for (const f of fixtures) {
        await db.delete(schema.chattyEvents).where(eq(schema.chattyEvents.userId, f.userId));
        await db.delete(schema.chattyConversations).where(eq(schema.chattyConversations.userId, f.userId));
        await db.delete(schema.chattySessions).where(eq(schema.chattySessions.userId, f.userId));
        await cleanup(f);
      }
      await pool.end();
    }
  });
});
