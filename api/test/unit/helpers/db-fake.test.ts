import { and, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { sharedMemoryRevisions } from '../../../src/db/schema.js';
import { createBareDbFake, type DbFake } from '../../helpers/db-fake.js';

type Row = Record<string, unknown>;

interface InsertBuilder {
  values(vals: Row | Row[]): Promise<Array<{ insertId: number; affectedRows: number }>>;
}

interface DeleteBuilder {
  where(w: unknown): Promise<Array<{ affectedRows: number }>>;
}

function revisionRow(contentLength: number, revision = 1): Row {
  return {
    memoryId: 7,
    revision,
    op: 'replace',
    contentSha256: 'a'.repeat(64),
    contentLength,
    createdAt: '2026-07-29T00:00:00.000Z',
  };
}

function insertRevisions(db: DbFake, vals: Row | Row[]) {
  return (db.insert(sharedMemoryRevisions) as InsertBuilder).values(vals);
}

function revisionIds(db: DbFake): unknown[] {
  return (db.tables.get(sharedMemoryRevisions) ?? []).map((row) => row.id);
}

describe('createBareDbFake id allocation', () => {
  it('applies IN alongside equality without deleting other revisions', async () => {
    const db = createBareDbFake();
    await insertRevisions(db, [revisionRow(0), revisionRow(1), revisionRow(2), revisionRow(1, 2)]);
    await (db.delete(sharedMemoryRevisions) as DeleteBuilder).where(
      and(
        eq(sharedMemoryRevisions.memoryId, 7),
        eq(sharedMemoryRevisions.revision, 1),
        inArray(sharedMemoryRevisions.contentLength, [0, 1]),
      ),
    );
    expect(
      db.tables.get(sharedMemoryRevisions)?.map(({ contentLength, revision }) => ({ contentLength, revision })),
    ).toEqual([
      { contentLength: 2, revision: 1 },
      { contentLength: 1, revision: 2 },
    ]);
  });
  it('gives every row of a batch insert its own id', async () => {
    const db = createBareDbFake();

    await insertRevisions(db, [revisionRow(0), revisionRow(1), revisionRow(2)]);

    expect(revisionIds(db)).toEqual([1, 2, 3]);
  });

  it('resolves insertId to the first row of the batch', async () => {
    const db = createBareDbFake();

    const [first] = await insertRevisions(db, [revisionRow(0), revisionRow(1)]);
    const [second] = await insertRevisions(db, [revisionRow(2), revisionRow(3)]);

    expect(first).toEqual({ insertId: 1, affectedRows: 2 });
    expect(second).toEqual({ insertId: 3, affectedRows: 2 });
  });

  it('does not reissue ids freed by a delete', async () => {
    const db = createBareDbFake();

    await insertRevisions(db, [revisionRow(0), revisionRow(1)]);
    await (db.delete(sharedMemoryRevisions) as DeleteBuilder).where(eq(sharedMemoryRevisions.revision, 1));
    expect(revisionIds(db)).toEqual([]);

    const [result] = await insertRevisions(db, revisionRow(0, 2));

    expect(revisionIds(db)).toEqual([3]);
    expect(result?.insertId).toBe(3);
  });

  it('keeps an explicit id instead of allocating one', async () => {
    const db = createBareDbFake();

    const [explicit] = await insertRevisions(db, { id: 42, ...revisionRow(0) });
    await insertRevisions(db, revisionRow(1));

    expect(explicit?.insertId).toBe(42);
    expect(revisionIds(db)[0]).toBe(42);
    expect(revisionIds(db)[1]).not.toBe(42);
  });
});
