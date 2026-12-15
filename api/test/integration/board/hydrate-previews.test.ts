import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { loadMigrations } from '../../../src/db/migrator.js';

/**
 * The owner keeps board metadata in memory and leaves bodies in SQL: evidence,
 * comment and question-message bodies hydrate as a preview and a length, and
 * released leases stay out of the working set.
 */
const handle = await getTestDb();
const now = '2026-12-15T10:00:00.000Z';

describe.skipIf(!handle)('board tables in owner hydration', () => {
  let db: TestDb;
  const boardId = randomUUID(),
    cardId = randomUUID();
  const ids = { evidence: randomUUID(), comment: randomUUID(), message: randomUUID(), live: randomUUID(), released: randomUUID() };
  const longBody = 'ä'.repeat(300) + ' tail';
  beforeAll(async () => {
    db = handle!.db;
    await db.insert(schema.boardEvidence).values({
      id: ids.evidence, boardId, cardId, cycle: 1, kind: 'verification', result: 'passed', body: longBody,
      createdById: 'system', channel: 'mcp', createdAt: now,
    });
    await db.insert(schema.boardComments).values({
      id: ids.comment, boardId, cardId, authorId: 'system', body: 'short comment', channel: 'console', createdAt: now,
    });
    await db.insert(schema.boardQuestionMessages).values({
      id: ids.message, questionId: randomUUID(), authorId: 'system', kind: 'question', body: longBody, channel: 'mcp', createdAt: now,
    });
    const lease = { boardId, cardId, holderId: 'agent:x', channel: 'mcp', acquiredAt: now, expiresAt: now };
    await db.insert(schema.boardLeases).values([
      { ...lease, id: ids.live, generation: 2 },
      { ...lease, id: ids.released, generation: 1, releasedAt: now, releaseReason: 'released' },
    ]);
  });
  afterAll(async () => {
    await db.delete(schema.boardEvidence).where(eq(schema.boardEvidence.id, ids.evidence));
    await db.delete(schema.boardComments).where(eq(schema.boardComments.id, ids.comment));
    await db.delete(schema.boardQuestionMessages).where(eq(schema.boardQuestionMessages.id, ids.message));
    await db.delete(schema.boardLeases).where(inArray(schema.boardLeases.id, [ids.live, ids.released]));
  });

  it('keeps bodies cold, previews hot, and only unreleased leases', async () => {
    const { store } = await hydrateOwnerState(db, { epoch: randomUUID(), sequence: 0n }, { keyring: testKeyring() });
    const state = store.snapshot();
    const evidence = state.table('boardEvidence').get(ids.evidence)!;
    expect(evidence).not.toHaveProperty('body');
    expect(evidence.bodyPreview).toBe(longBody.slice(0, 280));
    expect(evidence.bodyLength).toBe(longBody.length);
    expect(state.content('boardEvidence', ids.evidence, 'body')).toBeUndefined();
    const comment = state.table('boardComments').get(ids.comment)!;
    expect(comment).not.toHaveProperty('body');
    expect([comment.bodyPreview, comment.bodyLength]).toEqual(['short comment', 13]);
    const message = state.table('boardQuestionMessages').get(ids.message)!;
    expect([message.bodyPreview.length, message.bodyLength]).toEqual([280, longBody.length]);
    expect(state.table('boardLeases').get(ids.live)?.generation).toBe(2);
    expect(state.table('boardLeases').has(ids.released)).toBe(false);
    // The feed epoch is seeded once by migration 0200.
    expect(state.setting('board_feed_epoch')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe.skipIf(!handle)('migration 0201 on coord_project_events', () => {
  it('backfills card ids of the 1.0 card events and is idempotent', async () => {
    const db = handle!.db;
    const projectId = 900_000 + Math.floor(Math.random() * 90_000);
    const card = randomUUID();
    const connection = await handle!.pool.getConnection();
    try {
      await connection.query('SET FOREIGN_KEY_CHECKS = 0');
      await connection.query(
        `INSERT INTO coord_project_events (project_id, seq, event_type, action, entity_type, entity_id, created_at)
         VALUES (?, 1, 'card', 'move', 'card', ?, ?), (?, 2, 'card', 'create', 'card', '17', ?), (?, 3, 'note', 'upsert', 'note', ?, ?)`,
        [projectId, card, now, projectId, now, projectId, randomUUID(), now],
      );
      const [migration] = (await loadMigrations()).filter((file) => file.version === '0201');
      expect(migration).toBeDefined();
      for (let run = 0; run < 2; run++)
        for (const statement of migration!.statements) await connection.query(statement);
      const rows = await db
        .select({ seq: schema.coordProjectEvents.seq, cardId: schema.coordProjectEvents.cardId })
        .from(schema.coordProjectEvents)
        .where(eq(schema.coordProjectEvents.projectId, projectId));
      expect(rows.sort((a, b) => a.seq - b.seq)).toEqual([
        { seq: 1, cardId: card },
        { seq: 2, cardId: null },
        { seq: 3, cardId: null },
      ]);
      await connection.query('DELETE FROM coord_project_events WHERE project_id = ?', [projectId]);
    } finally {
      await connection.query('SET FOREIGN_KEY_CHECKS = 1');
      connection.release();
    }
  });
});
