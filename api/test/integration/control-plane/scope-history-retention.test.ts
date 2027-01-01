import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import mysql, { type RowDataPacket, type ResultSetHeader } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import { SCOPE_DISPATCH_PAGE } from '../../../src/control-plane/state/scope-history.js';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { AgentRoomChat } from '../../../src/services/agent-room-chat/index.js';
import type { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { runOwnerHistoryRetention } from '../../../src/services/server-retention/owner.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
describe.skipIf(!config)('cold scope history on MySQL', () => {
  it('hydrates past the history budget, pages pending deliveries, and prunes the guarded SQL history', async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const keyring = testKeyring(),
      env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    const history = randomUUID(),
      pending = randomUUID(),
      sessionId = randomUUID(),
      member = randomUUID();
    const flags = ['agent_coordination_enabled', 'agent_messaging_enabled'];
    const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, flags));
    const old = '2000-01-01T00:00:00.000Z',
      now = new Date().toISOString();
    const body = encrypt(JSON.stringify({ reason: 'cold history' }), keyring);
    const scale = process.env.TEST_SCOPE_HISTORY_SCALE === '1';
    const boundaries = scale ? [99999, 100000, 100001, 1000000] : [1001];
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined,
      hostId = 0;
    async function seed(scope: string, start: number, end: number, dispatched: 0 | 1) {
      // Ten thousand different primary keys in one insert, sharing a timestamp.
      for (let base = start; base < end; base += 10000) {
        const [result] = await pool.query<ResultSetHeader>(
          `INSERT INTO agent_scope_events (id,scope_id,sequence,kind,actor,request_id,body_enc,dispatched,created_at)
          WITH digits AS (SELECT n FROM JSON_TABLE('[0,1,2,3,4,5,6,7,8,9]', '$[*]' COLUMNS(n INT PATH '$')) j),
            numbers AS (SELECT ?+1+a.n+10*b.n+100*c.n+1000*d.n AS seq FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d),
            events AS (SELECT seq, CONCAT(?,LPAD(HEX(seq),12,'0')) AS id FROM numbers WHERE seq<=?)
          SELECT id,?,seq,?,'scale',id,?,?,? FROM events`,
          [base, scope.slice(0, 24), end, scope, dispatched ? 'presence' : 'chat', body, dispatched, old],
        );
        expect(result.affectedRows).toBe(Math.min(10000, end - base));
      }
    }
    try {
      const [host] = await db
        .insert(schema.hosts)
        .values({
          fqdn: history + '.test',
          apiKey: randomUUID(),
          secure: 1,
          status: 'active',
          engines: 'codex',
          createdAt: now,
          updatedAt: now,
        })
        .$returningId();
      hostId = host!.id;
      await db.insert(schema.agentSessions).values({
        id: sessionId,
        hostId,
        engine: 'codex',
        username: 'test',
        cwd: '/fixture',
        invocationKind: 'native',
        status: 'ended',
        hostAuthFingerprint: '0'.repeat(64),
        bridgeTokenHash: '0'.repeat(64),
        bridgeExpiresAt: now,
        startedAt: old,
        heartbeatAt: old,
        endedAt: old,
        expiresAt: now,
        createdAt: old,
        updatedAt: old,
      });
      await db.insert(schema.agentScopes).values(
        [history, pending].map((id) => ({
          id,
          scopeKey: id,
          kind: 'project',
          title: 'scope history',
          sequence: boundaries.at(-1)!,
          createdAt: old,
        })),
      );
      await db.insert(schema.agentScopeMembers).values({
        id: member,
        sessionId,
        scopeId: history,
        generation: 1,
        state: 'left',
        joinedAt: old,
        updatedAt: old,
      });
      await db.insert(schema.agentMessages).values({
        sessionId,
        messageId: randomUUID(),
        clientMessageId: randomUUID(),
        contentEnc: body,
        // Held by a reboot handoff: the only operator message that keeps a
        // session that ended for good (a queued one no longer does).
        status: 'reboot_hold',
        nextAttemptAt: now,
        createdAt: old,
        updatedAt: old,
      });
      for (const name of flags)
        await db
          .insert(schema.versions)
          .values({ name, version: '1', updatedAt: now })
          .onDuplicateKeyUpdate({ set: { version: '1', updatedAt: now } });
      let before = 0;
      for (const count of boundaries) {
        await seed(history, before, count, 1);
        before = count;
        const { store, stats } = await hydrateOwnerState(db, { epoch: randomUUID(), sequence: 0n });
        expect(store.snapshot().table('agentScopes').get(history)?.oldestDispatchedAt).toBe(old);
        expect(stats.tables.agentScopeEvents).toBe(0);
      }
      const pendingCount = scale ? 100001 : SCOPE_DISPATCH_PAGE + 3;
      await seed(pending, 0, pendingCount, 0);
      const [plans] = await pool.query<RowDataPacket[]>(
        'EXPLAIN SELECT id,created_at FROM agent_scope_events WHERE scope_id=? AND dispatched=1 ORDER BY created_at,id LIMIT 101',
        [history],
      );
      expect(plans[0]?.key).toBe('idx_scope_event_history');
      expect(plans[0]?.Extra).not.toContain('filesort');
      plane = await createOwnedControlPlane({
        pool,
        handle: db,
        env,
        keyring,
        error(error) {
          throw error;
        },
      });
      const owner = plane.runtime;
      const worker = new AgentCoordination(db, env, keyring, {} as AgentMessagingService);
      const firstPage = owner.state.snapshot().table('agentScopeEvents').all();
      expect(firstPage).toHaveLength(SCOPE_DISPATCH_PAGE);
      const forward = await worker.read(null, null, { scope_id: history, after: 3, limit: 2 });
      const backward = await worker.read(null, null, { scope_id: history, before: 6, limit: 2 });
      expect(forward.events.map((event) => event.sequence)).toEqual([4, 5]);
      expect(backward.events.map((event) => event.sequence)).toEqual([4, 5]);
      // The former member still owns unfinished work. Its whole room parks
      // while the oldest pending page of the other room remains durable.
      expect(await runOwnerHistoryRetention(db, owner, 'rooms', env)).toBe(0);
      await worker.tick();
      const next = owner.state.snapshot().table('agentScopeEvents');
      expect(next.size).toBe(Math.min(pendingCount - SCOPE_DISPATCH_PAGE, SCOPE_DISPATCH_PAGE));
      expect(firstPage.some((row) => next.has(row.id))).toBe(false);
      expect(owner.state.snapshot().table('agentScopes').get(pending)?.oldestDispatchedAt).toBe(old);
      // The newly dispatched SQL records immediately become retention candidates.
      expect(await runOwnerHistoryRetention(db, owner, 'rooms', env)).toBe(100);
      const [[retained]] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS n FROM agent_scope_events WHERE scope_id=?',
        [history],
      );
      expect(Number(retained?.n)).toBe(before);
      const [[outstanding]] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS n FROM agent_scope_events WHERE scope_id=? AND dispatched=0',
        [pending],
      );
      expect(Number(outstanding?.n)).toBe(pendingCount - SCOPE_DISPATCH_PAGE);
      await mutateOwnerState(owner, {
        kind: 'fixture.release',
        payload: {},
        prepare(ctx) {
          for (const msg of ctx.snapshot.table('agentMessages').by('sessionId', sessionId))
            ctx.draft.remove('agentMessages', msg.id);
          ctx.write((tx) =>
            tx.delete(schema.agentMessages).where(eq(schema.agentMessages.sessionId, sessionId)),
          );
          return null;
        },
      });
      // Drain the at most four remaining delivered pages of the other room
      // regardless of database return order, then observe this scope's new head.
      for (let step = 0; step < 5; step++) await runOwnerHistoryRetention(db, owner, 'rooms', env);
      const [[released]] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS n FROM agent_scope_events WHERE scope_id=?',
        [history],
      );
      expect(Number(released?.n)).toBeLessThan(before);
      // Reconnect after locking a real SQL history page. The command must
      // roll back its deletes and keep the committed scope head intact.
      type Lookup = (query: string | { sql: string }, params?: unknown[]) => Promise<unknown>;
      const connection = plane.ownership.heldConnection() as unknown as Record<'query' | 'execute', Lookup>;
      let live: { detach(): void } | undefined;
      const session = owner.state.snapshot().sessions.get(sessionId)!;
      const presence = plane.presence;
      const intercept = (method: 'query' | 'execute') => {
        const run = connection[method].bind(connection);
        return vi.spyOn(connection, method).mockImplementation(async (query, params) => {
          const result = await run(query, params);
          const statement = typeof query === 'string' ? query : query.sql;
          if (
            !live &&
            params?.includes(history) &&
            /FROM agent_scope_events WHERE scope_id=/i.test(statement)
          ) {
            live = presence.attach({
              connectionId: randomUUID(),
              hostId,
              username: 'test',
              scope: {
                topic: 'session',
                session_id: sessionId,
                binding_generation: session.bindingGeneration,
              },
            });
          }
          return result;
        });
      };
      const query = intercept('query'),
        execute = intercept('execute');
      try {
        const attempt = async () => {
          for (let step = 0; step < 5; step++) await runOwnerHistoryRetention(db, owner, 'rooms', env);
        };
        await expect(attempt()).rejects.toThrow('Scope acquired retention protection');
        expect(live).toBeDefined();
        const [[guarded]] = await pool.query<RowDataPacket[]>(
          'SELECT COUNT(*) AS n FROM agent_scope_events WHERE scope_id=?',
          [history],
        );
        expect(guarded?.n).toBe(released?.n);
      } finally {
        query.mockRestore();
        execute.mockRestore();
        live?.detach();
      }

      const rooms = new AgentRoomChat(db, env, keyring, {} as AgentMessagingService);
      const actor = { adminId: 987654, name: 'Scope history operator' };
      // Membership and claims are no conversation; historic chat among them stays readable, page by page.
      expect((await rooms.read(actor, { room_id: history, limit: 3 })).events).toEqual([]);
      await pool.query("UPDATE agent_scope_events SET kind='chat',body_enc=? WHERE scope_id=? ORDER BY sequence DESC LIMIT 6", [
        encrypt(JSON.stringify({ name: 'Ada', content: 'cold history' }), keyring),
        history,
      ]);
      const recent = await rooms.read(actor, { room_id: history, limit: 3 });
      expect(recent.events).toHaveLength(3);
      const older = await rooms.read(actor, { room_id: history, limit: 3, before: recent.next_before! });
      expect(older.events).toHaveLength(3);
      const legacy = older.events[0]!.id;
      expect(owner.state.snapshot().table('agentScopeEvents').has(legacy)).toBe(false);
      const reply = await rooms.send(actor, {
        room_id: history,
        client_request_id: randomUUID(),
        content: 'reply',
        reply_to: legacy,
      });
      expect(reply.reply_to).toBe(legacy);
    } finally {
      await plane?.close();
      for (const scope of [history, pending]) {
        let deleted: number;
        do {
          const [result] = await pool.query<ResultSetHeader>(
            'DELETE FROM agent_scope_events WHERE scope_id=? LIMIT 20000',
            [scope],
          );
          deleted = result.affectedRows;
        } while (deleted === 20000);
      }
      await db.delete(schema.agentMessages).where(eq(schema.agentMessages.sessionId, sessionId));
      await db.delete(schema.agentRoomEvents).where(eq(schema.agentRoomEvents.roomId, history));
      await db.delete(schema.agentRoomChanges).where(eq(schema.agentRoomChanges.roomId, history));
      await db.delete(schema.agentScopeMembers).where(eq(schema.agentScopeMembers.id, member));
      await db.delete(schema.agentScopes).where(inArray(schema.agentScopes.id, [history, pending]));
      await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, sessionId));
      if (hostId) await db.delete(schema.hosts).where(eq(schema.hosts.id, hostId));
      await db.delete(schema.versions).where(inArray(schema.versions.name, flags));
      if (previous.length) await db.insert(schema.versions).values(previous);
      await pool.end();
    }
  }, 600000);
});
