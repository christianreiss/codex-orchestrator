import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { registerOwnedMessagingSession } from '../../../src/control-plane/state/session-registration.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { SchedulesService } from '../../../src/services/schedules.js';
import { retryClientMessageId } from '../../../src/services/schedules/recovery.js';
import { SERVER_ADDRESS_ID } from '../../../src/services/agent-messaging/groups.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sha256Hex } from '../../../src/security/hash.js';

const HOUR = 3_600_000;
const config = readDbConfig();
/**
 * Feedback d693ac89 on the real schema: every fresh wake of a persistent run
 * that the provider refused at a usage limit is a new bus message from the
 * server, and `uq_agent_bus_messages_sender_client` with a CHAR(36) client id
 * must take each attempt.
 */
describe.skipIf(!config)('capacity retry of a persistent wake on real MySQL (feedback d693ac89)', () => {
  it('stores each fresh wake of the run as its own message under its own client id', { timeout: 90_000 }, async () => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 3 }),
      db = drizzle(pool, { schema, mode: 'default' }),
      keyring = testKeyring();
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) },
      now = new Date().toISOString(),
      sessionId = randomUUID();
    const [flag] = await db.select().from(schema.versions).where(eq(schema.versions.name, 'agent_messaging_enabled'));
    await db
      .insert(schema.versions)
      .values({ name: 'agent_messaging_enabled', version: '1', updatedAt: now })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    const [created] = await db.insert(schema.hosts).values({
      fqdn: `capacity-retry-${randomUUID()}.test`,
      apiKey: 'fixture-key',
      apiKeyHash: sha256Hex('fixture-key'),
      secure: 1,
      status: 'active',
      engines: 'codex,claude,grok,kimi',
      createdAt: now,
      updatedAt: now,
    });
    const hostId = Number(created.insertId);
    await db.insert(schema.hostDaemons).values({
      hostId,
      settings: daemonSettingsSchema.parse({ enabled: true, resident_enabled: true, username: 'fixture' }),
      updatedAt: now,
    });
    const [host] = await db.select().from(schema.hosts).where(eq(schema.hosts.id, hostId));
    let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined,
      address: string | undefined,
      scheduleId: string | undefined;
    try {
      owner = await createOwnedControlPlane({
        pool,
        handle: db,
        env,
        keyring,
        error: (error) => {
          throw error;
        },
      });
      const runtime = owner.runtime;
      await registerOwnedMessagingSession(
        runtime,
        host!,
        {
          sessionId,
          bridgeToken: `fixture-${randomUUID()}-${randomUUID()}`,
          engine: 'claude',
          username: 'fixture',
          cwd: '/fixture',
          invocationKind: 'interactive',
          upstreamSessionId: randomUUID(),
          adapterCapabilities: { execution_contract_version: 2 },
        },
        env,
      );
      address = runtime.state.snapshot().sessions.get(sessionId)!.agentBusAddressId!;
      const service = new SchedulesService(db, keyring);
      const schedule = await service.create(
        {
          target: `agent:${address}`,
          name: 'Capacity retry fixture',
          prompt: 'Authorized fixture work',
          kind: 'interval',
          interval_minutes: 15,
          timezone: 'UTC',
          persistent: true,
          progress_timeout_seconds: 600,
        },
        'integration',
      );
      scheduleId = schedule.schedule.id;
      await mutateOwnerState(runtime, {
        kind: 'fixture.due',
        payload: {},
        prepare(context) {
          stageUpdate(context, 'agentSchedules', scheduleId!, { nextDueAt: now });
          return null;
        },
      });
      await service.tick();
      const run = runtime.state.snapshot().table('agentScheduleRuns').by('scheduleId', scheduleId)[0]!;
      expect(run).toMatchObject({ status: 'queued', persistent: 1 });
      const stored = async (id: string) =>
        (await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.id, id)))[0]!;
      expect(await stored(run.messageId!)).toMatchObject({ clientMessageId: run.id, senderAddressId: SERVER_ADDRESS_ID });

      let clock = Date.now();
      for (const attempt of [1, 2]) {
        const current = runtime.state.snapshot().table('agentScheduleRuns').get(run.id)!;
        const notBefore = new Date(clock + 2 * HOUR).toISOString();
        // The relay accepted the wake; the native turn hit the usage limit.
        await mutateOwnerState(runtime, {
          kind: 'fixture.refused',
          payload: { attempt },
          prepare(context) {
            stageUpdate(context, 'agentBusMessages', current.messageId!, {
              status: 'ambiguous',
              acceptedAt: new Date(clock).toISOString(),
              ambiguousAt: new Date(clock).toISOString(),
              lastErrorCode: 'schedule_capacity',
              lastErrorEnc: encrypt(`retry_not_before=${notBefore}`, keyring),
            });
            return null;
          },
        });
        await service.tick(new Date(clock));
        const waiting = runtime.state.snapshot().table('agentScheduleRuns').get(run.id)!;
        expect(waiting).toMatchObject({ status: 'capacity_wait', recoveryCount: attempt - 1 });
        // The provider's time comes from the stored error text.
        expect(Date.parse(waiting.nextAttemptAt)).toBeGreaterThanOrEqual(Date.parse(notBefore));
        clock += 3 * HOUR;
        await service.tick(new Date(clock));
        const retried = runtime.state.snapshot().table('agentScheduleRuns').get(run.id)!;
        expect(retried).toMatchObject({ status: 'queued', recoveryCount: attempt });
        expect(retried.messageId).not.toBe(current.messageId);
        expect(await stored(retried.messageId!)).toMatchObject({
          kind: 'schedule',
          status: 'queued',
          senderAddressId: SERVER_ADDRESS_ID,
          targetAddressId: address,
          clientMessageId: retryClientMessageId(run.id, attempt),
        });
        expect((await db.select().from(schema.agentScheduleRuns).where(eq(schema.agentScheduleRuns.id, run.id)))[0]).toMatchObject({
          status: 'queued',
          messageId: retried.messageId,
          recoveryCount: attempt,
        });
        // The refused delivery stays as it ended.
        expect(await stored(current.messageId!)).toMatchObject({ status: 'ambiguous', lastErrorCode: 'schedule_capacity' });
      }
      const wakes = await db
        .select({ clientMessageId: schema.agentBusMessages.clientMessageId, status: schema.agentBusMessages.status })
        .from(schema.agentBusMessages)
        .where(eq(schema.agentBusMessages.targetAddressId, address));
      expect(wakes.map((row) => `${row.clientMessageId}:${row.status}`).sort()).toEqual(
        [
          `${run.id}:ambiguous`,
          `${retryClientMessageId(run.id, 1)}:ambiguous`,
          `${retryClientMessageId(run.id, 2)}:queued`,
        ].sort(),
      );
    } finally {
      const epoch = owner?.runtime.state.revision().epoch;
      await owner?.close();
      if (epoch) await pool.execute('DELETE FROM control_plane_command_receipts WHERE owner_epoch = ?', [epoch]);
      if (scheduleId) {
        await db.delete(schema.agentScheduleRuns).where(eq(schema.agentScheduleRuns.scheduleId, scheduleId));
        await db.delete(schema.agentSchedules).where(eq(schema.agentSchedules.id, scheduleId));
      }
      if (address) {
        const messages = await db
          .select({ conversationId: schema.agentBusMessages.conversationId })
          .from(schema.agentBusMessages)
          .where(eq(schema.agentBusMessages.targetAddressId, address));
        await db.delete(schema.agentBusMessages).where(eq(schema.agentBusMessages.targetAddressId, address));
        if (messages.length)
          await db.delete(schema.agentBusConversations).where(
            inArray(
              schema.agentBusConversations.id,
              messages.map((row) => row.conversationId),
            ),
          );
      }
      await db.delete(schema.agentNameLeases).where(eq(schema.agentNameLeases.sessionId, sessionId));
      await db
        .update(schema.agentNamePool)
        .set({ currentSessionId: null })
        .where(eq(schema.agentNamePool.currentSessionId, sessionId));
      await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, sessionId));
      if (address) await db.delete(schema.agentBusAddresses).where(eq(schema.agentBusAddresses.id, address));
      await db.delete(schema.hosts).where(eq(schema.hosts.id, hostId));
      if (flag) await db.update(schema.versions).set({ version: flag.version }).where(eq(schema.versions.name, flag.name));
      else await db.delete(schema.versions).where(eq(schema.versions.name, 'agent_messaging_enabled'));
      await pool.end();
    }
  });
});
