/**
 * The two writers behind the admin audit trail. Both hand-shape the
 * `admin_events` row -- blank type -> 'event', empty payload -> null, absent
 * host -> null. `record` also broadcasts the raw payload on the WS bus and can be
 * silenced; the writer's `append` only writes. `latestEventId` is the `/admin/ws/info` resume
 * cursor, so its empty-table null matters to reconnecting clients.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminEvents } from '../../../src/db/schema.js';
import { createAdminEventsService } from '../../../src/services/admin-events.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';

const NOW = '2026-07-28T21:00:00Z';

type Row = Record<string, unknown>;

function makeDb(): DbFake {
  return createDbFake(new Map<unknown, Row[]>([[adminEvents, []]]));
}

function rows(db: DbFake): Row[] {
  return db.tables.get(adminEvents) ?? [];
}

function newest(db: DbFake): Row {
  return rows(db).at(-1)!;
}

const spyPublish = () => vi.spyOn(wsPublisher, 'publish').mockImplementation(() => {});
let publish: ReturnType<typeof spyPublish>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  publish = spyPublish();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('AdminEventsService.record', () => {
  it('writes the full audit row', async () => {
    const db = makeDb();
    await createAdminEventsService(db as never).record({
      type: 'host.updated',
      hostId: 4,
      payload: { host_id: 4, name: 'crane' },
    });
    expect(rows(db)).toHaveLength(1);
    expect(newest(db)).toEqual({
      id: 1,
      type: 'host.updated',
      hostId: 4,
      payload: { host_id: 4, name: 'crane' },
      createdAt: NOW,
    });
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])('falls back to type "event" for a %s type', async (_label, type) => {
    const db = makeDb();
    await createAdminEventsService(db as never).record({ type });
    expect(newest(db).type).toBe('event');
  });

  it.each([
    ['an omitted payload', undefined],
    ['an empty payload', {}],
  ])('stores %s as null', async (_label, payload) => {
    const db = makeDb();
    await createAdminEventsService(db as never).record({ type: 'host.updated', payload });
    expect(newest(db).payload).toBeNull();
  });

  it('defaults hostId to null', async () => {
    const db = makeDb();
    await createAdminEventsService(db as never).record({ type: 'host.updated' });
    expect(newest(db).hostId).toBeNull();
  });

  it('returns the createdAt it stored', async () => {
    const db = makeDb();
    const { createdAt } = await createAdminEventsService(db as never).record({ type: 'host.updated' });
    expect(createdAt).toBe(NOW);
    expect(newest(db).createdAt).toBe(createdAt);
  });

  it('publishes the type with the payload as given', async () => {
    const db = makeDb();
    await createAdminEventsService(db as never).record({
      type: 'host.updated',
      payload: { host_id: 4 },
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('host.updated', { host_id: 4 });
  });

  it('publishes an empty object where the row stores null', async () => {
    const db = makeDb();
    await createAdminEventsService(db as never).record({ type: 'host.updated' });
    expect(publish).toHaveBeenCalledWith('host.updated', {});
    expect(newest(db).payload).toBeNull();
  });

  it('publishes nothing when broadcast is false but still writes the row', async () => {
    const db = makeDb();
    await createAdminEventsService(db as never).record(
      { type: 'host.updated', payload: { host_id: 4 } },
      { broadcast: false },
    );
    expect(publish).not.toHaveBeenCalled();
    expect(rows(db)).toHaveLength(1);
  });
});

describe('makeAdminEventsWriter.append', () => {
  it('writes the full audit row and returns it', async () => {
    const db = makeDb();
    const record = await makeAdminEventsWriter(db as never).append('host.updated', { host_id: 4 }, 4);
    expect(record).toEqual({
      id: 1,
      type: 'host.updated',
      hostId: 4,
      payload: { host_id: 4 },
      createdAt: NOW,
    });
    expect(newest(db)).toEqual(record);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])('falls back to type "event" for a %s type', async (_label, type) => {
    const db = makeDb();
    const record = await makeAdminEventsWriter(db as never).append(type, {});
    expect(record.type).toBe('event');
    expect(newest(db).type).toBe('event');
  });

  it('stores an empty payload as null', async () => {
    const db = makeDb();
    const record = await makeAdminEventsWriter(db as never).append('host.updated', {});
    expect(record.payload).toBeNull();
    expect(newest(db).payload).toBeNull();
  });

  it('defaults hostId to null', async () => {
    const db = makeDb();
    const record = await makeAdminEventsWriter(db as never).append('host.updated', {});
    expect(record.hostId).toBeNull();
    expect(newest(db).hostId).toBeNull();
  });

  it('publishes nothing on its own', async () => {
    const db = makeDb();
    await makeAdminEventsWriter(db as never).append('host.updated', { host_id: 4 });
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('AdminEventsService.latestEventId', () => {
  it('returns null while the table is empty', async () => {
    const db = makeDb();
    expect(await createAdminEventsService(db as never).latestEventId()).toBeNull();
  });

  it('returns the highest id once rows exist', async () => {
    const db = makeDb();
    const service = createAdminEventsService(db as never);
    await service.record({ type: 'host.updated' });
    await service.record({ type: 'host.updated' });
    await service.record({ type: 'host.updated' });
    expect(await service.latestEventId()).toBe(3);
  });
});
