import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/mysql2';
import type { RowDataPacket } from 'mysql2/promise';
import { getTestDb } from '../../helpers/test-db.js';
import { agentRoomDeliveries } from '../../../src/db/schema.js';
import { workingSetPredicate } from '../../../src/control-plane/state/catalog.js';

const handle = await getTestDb();
const system = '00000000-0000-4000-8000-000000000001';

/**
 * Which room deliveries owner start keeps: those of a live or result-uncertain message, and
 * the server's unsettled deliveries into a conference that is not adjourned. The id columns of
 * installations differ in collation, so each pairing is checked. Recorded before the predicate
 * was rewritten (N-82); the expected set must not change.
 */
describe.skipIf(!handle)('room delivery working set across legacy collations', () => {
  afterAll(async () => {
    await handle?.pool.end();
  });
  it.each([
    ['utf8mb4_unicode_ci', 'utf8mb4_0900_ai_ci'],
    ['utf8mb4_0900_ai_ci', 'utf8mb4_unicode_ci'],
  ])('keeps exactly the deliveries live work needs with %s / %s', async (first, second) => {
    const connection = await handle!.pool.getConnection();
    const database = 'room_delivery_set_' + randomUUID().replaceAll('-', '');
    const [current] = await connection.query<RowDataPacket[]>('SELECT DATABASE() AS name');
    const original = String(current[0]!.name);
    try {
      await connection.query(`CREATE DATABASE \`${database}\``);
      await connection.query(`USE \`${database}\``);
      for (const [name, columns, collation] of [
        [
          'agent_bus_messages',
          'id VARCHAR(36) PRIMARY KEY,status VARCHAR(40),task_result_status VARCHAR(40),sender_address_id VARCHAR(36)',
          first,
        ],
        [
          'agent_room_deliveries',
          'event_id VARCHAR(36) NOT NULL,address_id VARCHAR(36) NOT NULL,message_id VARCHAR(36),reason VARCHAR(80),UNIQUE KEY uq_room_delivery (event_id,address_id),KEY idx_room_delivery_message (message_id)',
          second,
        ],
        ['agent_room_events', 'id VARCHAR(36) PRIMARY KEY,room_id VARCHAR(36)', first],
        ['agent_bus_conferences', 'id VARCHAR(36) PRIMARY KEY,status VARCHAR(40)', second],
      ])
        await connection.query(`CREATE TABLE ${name} (${columns}) CHARACTER SET utf8mb4 COLLATE ${collation}`);
      const ids = new Map<string, string>();
      const id = (name: string) => {
        if (!ids.has(name)) ids.set(name, randomUUID());
        return ids.get(name)!;
      };
      const names = new Map<string, string>();
      const message = (name: string, status: string | null, values: { task?: string; sender?: string } = {}) =>
        connection.query('INSERT INTO agent_bus_messages VALUES (?,?,?,?)', [
          id(name),
          status,
          values.task ?? null,
          values.sender ?? id(`sender-${name}`),
        ]);
      const deliver = async (name: string, event: string, messageName: string | null) => {
        const address = id(`address-${name}`);
        names.set(address, name);
        await connection.query('INSERT INTO agent_room_deliveries VALUES (?,?,?,NULL)', [
          id(event),
          address,
          messageName === null ? null : id(messageName),
        ]);
      };
      await connection.query('INSERT INTO agent_bus_conferences VALUES (?,?),(?,?),(?,NULL)', [
        id('open'),
        'active',
        id('adjourned'),
        'adjourned',
        id('null-status'),
      ]);
      // A group room has events but no conference row.
      for (const room of ['open', 'adjourned', 'null-status', 'group'])
        await connection.query('INSERT INTO agent_room_events VALUES (?,?)', [id(`event-${room}`), id(room)]);

      // Branch one: the message is live, or its result is uncertain, wherever it was sent.
      for (const status of ['queued', 'leased', 'accepted', 'reboot_hold', 'batched', 'ambiguous', 'completed', 'delivered', 'dead', null]) {
        await message(`m-${status}`, status);
        await deliver(`group-${status}`, 'event-group', `m-${status}`);
      }
      await message('m-uncertain', 'completed', { task: 'unknown' });
      await deliver('group-uncertain', 'event-group', 'm-uncertain');
      await message('m-settled-result', 'completed', { task: 'succeeded' });
      await deliver('group-settled-result', 'event-group', 'm-settled-result');
      await deliver('group-null-message', 'event-group', null);
      await deliver('group-missing-message', 'event-group', 'm-never-written');
      await deliver('unknown-event-live-message', 'event-missing', 'm-queued');

      // Branch two: the server's own unsettled deliveries into a conference not adjourned.
      for (const room of ['open', 'adjourned', 'null-status', 'group'])
        for (const status of ['delivered', 'superseded', 'digested', 'completed', 'dead', 'expired', 'canceled', 'ambiguous', null]) {
          await message(`s-${room}-${status}`, status, { sender: system });
          await deliver(`server-${room}-${status}`, `event-${room}`, `s-${room}-${status}`);
        }
      await message('agent-open-delivered', 'delivered');
      await deliver('agent-open-delivered', 'event-open', 'agent-open-delivered');
      await deliver('server-open-null-message', 'event-open', null);
      await deliver('server-missing-event', 'event-missing', 's-open-delivered');

      const query = drizzle(connection)
        .select({ addressId: agentRoomDeliveries.addressId })
        .from(agentRoomDeliveries)
        .where(workingSetPredicate('agentRoomDeliveries'));
      const kept = (await query).map((row) => names.get(row.addressId)).sort();
      expect(kept).toEqual(
        [
          'group-queued',
          'group-leased',
          'group-accepted',
          'group-reboot_hold',
          'group-batched',
          'group-ambiguous',
          'group-uncertain',
          'unknown-event-live-message',
          'server-open-delivered',
          'server-open-superseded',
          'server-open-digested',
          // Live by branch one, wherever they were sent.
          ...['open', 'adjourned', 'null-status', 'group'].map((room) => `server-${room}-ambiguous`),
        ].sort(),
      );
    } finally {
      await connection.query(`USE \`${original.replaceAll('`', '``')}\``);
      await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
      connection.release();
    }
  });
});
