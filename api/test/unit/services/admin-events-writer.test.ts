/**
 * `makeAdminEventsWriter` writes one `admin_events` row per call and returns it
 * with the id the database gave it. These tests drive it over the db fake --
 * whose insert already returns mysql2's `[{ insertId, affectedRows }]` -- so the
 * row shaping (blank type -> 'event', empty payload -> SQL NULL) and the id are
 * pinned without a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminEvents } from '../../../src/db/schema.js';
import { createAdminEventsService } from '../../../src/services/admin-events.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';

const NOW = '2026-07-29T09:30:00Z';

type Row = Record<string, unknown>;

function makeDb(): DbFake {
  return createDbFake(new Map<unknown, Row[]>([[adminEvents, []]]));
}

function writerOver(db: DbFake) {
  return makeAdminEventsWriter(db as never);
}

function rows(db: DbFake): Row[] {
  return db.tables.get(adminEvents) ?? [];
}

/** The fake appends, so the row just written is the last one. */
function written(db: DbFake): Row {
  return rows(db).at(-1)!;
}

/** An insert whose result never carries a usable insertId. */
function stubInsertResult(db: DbFake, result: unknown): void {
  db.insert = () => ({ values: () => Promise.resolve(result) });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('makeAdminEventsWriter.append', () => {
  it('persists the audit row and returns it unchanged', async () => {
    const db = makeDb();
    const record = await writerOver(db).append('host.updated', { host_id: 7, name: 'crane' }, 7);
    expect(record).toEqual({
      id: 1,
      type: 'host.updated',
      hostId: 7,
      payload: { host_id: 7, name: 'crane' },
      createdAt: NOW,
    });
    expect(written(db)).toEqual(record);
  });

  it.each([
    ['an empty', ''],
    ['a whitespace-only', '   '],
  ])('stores and returns "event" for %s type', async (_label, type) => {
    const db = makeDb();
    const record = await writerOver(db).append(type, { host_id: 7 });
    expect(record.type).toBe('event');
    expect(written(db).type).toBe('event');
  });

  it('stores an empty payload as null', async () => {
    const db = makeDb();
    const record = await writerOver(db).append('host.updated', {});
    expect(record.payload).toBeNull();
    expect(written(db).payload).toBeNull();
  });

  it('round-trips a non-empty payload', async () => {
    const db = makeDb();
    const payload = { host_id: 7, engines: ['codex', 'claude'], nested: { on: true } };
    const record = await writerOver(db).append('host.updated', payload);
    expect(record.payload).toEqual(payload);
    expect(written(db).payload).toEqual(payload);
  });

  it('defaults hostId to null', async () => {
    const db = makeDb();
    const record = await writerOver(db).append('host.updated', { host_id: 7 });
    expect(record.hostId).toBeNull();
    expect(written(db).hostId).toBeNull();
  });

  it('returns the insertId the driver reported', async () => {
    const db = makeDb();
    const writer = writerOver(db);
    expect((await writer.append('host.updated', {})).id).toBe(1);
    expect((await writer.append('host.updated', {})).id).toBe(2);
    expect((await writer.append('host.updated', {})).id).toBe(3);
  });

  // The id is the event cursor of every connected console, so a row without one must not count as written.
  it.each([
    ['a bare result object', { affectedRows: 1 }],
    ['an array without an insertId', [{ affectedRows: 1 }]],
    ['a non-numeric insertId', [{ insertId: 'four' }]],
    ['an empty array', []],
  ])('refuses the event for %s', async (_label, result) => {
    const db = makeDb();
    const first = await writerOver(db).append('host.updated', { host_id: 7 });
    stubInsertResult(db, result);
    await expect(writerOver(db).append('host.updated', { host_id: 8 })).rejects.toThrow(
      'Admin audit insert returned no identity',
    );
    expect(await createAdminEventsService(db as never).latestEventId()).toBe(first.id);
  });

  it('returns the createdAt it wrote to the row', async () => {
    const db = makeDb();
    const record = await writerOver(db).append('host.updated', { host_id: 7 });
    expect(record.createdAt).toBe(NOW);
    expect(written(db).createdAt).toBe(record.createdAt);
  });
});
