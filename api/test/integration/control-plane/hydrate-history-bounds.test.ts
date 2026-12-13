import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/mysql2';
import { inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { getTestDb, testDatabaseName } from '../../helpers/test-db.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import type { ProjectEventMetadata } from '../../../src/control-plane/state/project-history.js';

const handle = await getTestDb();

/**
 * Which history rows owner start keeps: the newest 20 events per project, and every open merge
 * request plus the newest 25 completed or not per clone, ordered by request time and id. Ties
 * in request time are deliberate. Recorded before the bounding queries were rewritten.
 */
describe.skipIf(!handle)('history bounds at owner start', () => {
  afterAll(async () => {
    await handle?.pool.end();
  });

  it('keeps the newest project events and merge requests, ties included', async () => {
    await runMigrations(handle!.pool, { appliedBy: 'owner-history-bounds-test' });
    const db = handle!.db,
      at = '2026-12-01T00:00:00.000Z';
    const projects: number[] = [];
    for (const [i, count] of [45, 20, 5].entries()) {
      const [created] = await db.insert(schema.coordProjects).values({ slug: `bounds-${randomUUID()}`, createdAt: at, updatedAt: at });
      const projectId = Number(created.insertId);
      projects.push(projectId);
      // Gaps in seq, inserted out of order.
      const seqs = Array.from({ length: count }, (_, n) => 3 * n + i).reverse();
      await db.insert(schema.coordProjectEvents).values(
        seqs.map((seq) => ({ projectId, seq, eventType: 'card', action: 'update', createdAt: at })),
      );
    }
    const clones = [randomUUID(), randomUUID()];
    const requests: Array<typeof schema.gitMergeRequests.$inferInsert> = [];
    for (const [c, clone] of clones.entries())
      for (let n = 0; n < (c ? 12 : 60); n++) {
        // Three requests share each timestamp, so the id decides between them.
        const requestedAt = `2026-11-${String(1 + Math.floor(n / 3)).padStart(2, '0')}T00:00:00.000Z`;
        requests.push({
          id: randomUUID(),
          cloneId: clone,
          worktreeId: randomUUID(),
          clientRequestId: `r${n}`,
          targetBranch: 'main',
          verdict: 'allow',
          decidedBy: 'policy',
          requestedAt,
          decidedAt: requestedAt,
          // A few old ones are still open.
          completedAt: n % 17 === 0 ? null : requestedAt,
          createdAt: requestedAt,
          updatedAt: requestedAt,
        });
      }
    await db.insert(schema.gitMergeRequests).values(requests);

    const owner = new ControlPlaneOwnership(handle!.pool, testDatabaseName());
    try {
      await owner.acquire();
      const { store } = await owner.hydrate((connection, epoch) =>
        hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), { epoch, sequence: 0n }),
      );
      const snapshot = store.snapshot();
      for (const projectId of projects) {
        const expected = (
          await db
            .select({ seq: schema.coordProjectEvents.seq })
            .from(schema.coordProjectEvents)
            .where(inArray(schema.coordProjectEvents.projectId, [projectId]))
        )
          .map((row) => row.seq)
          .sort((a, b) => b - a)
          .slice(0, 20);
        const recent = snapshot.table('coordProjects').get(projectId)!.recentEvents as ProjectEventMetadata[];
        expect(recent.map((event) => event.seq)).toEqual(expected);
      }
      for (const clone of clones) {
        // MySQL orders the ids, in the table's own collation.
        const [newest] = (await handle!.pool.query(
          'SELECT id FROM git_merge_requests WHERE clone_id = ? ORDER BY requested_at DESC, id DESC LIMIT 25',
          [clone],
        )) as unknown as [Array<{ id: string }>];
        const expected = new Set([
          ...newest.map((row) => row.id),
          ...requests.filter((row) => row.cloneId === clone && row.completedAt === null).map((row) => row.id),
        ]);
        const kept = snapshot.table('gitMergeRequests').all().filter((row) => row.cloneId === clone).map((row) => row.id);
        expect(new Set(kept)).toEqual(expected);
        expect(kept.length).toBe(expected.size);
      }
    } finally {
      await owner.close();
      await db.delete(schema.gitMergeRequests).where(inArray(schema.gitMergeRequests.cloneId, clones));
      await db.delete(schema.coordProjectEvents).where(inArray(schema.coordProjectEvents.projectId, projects));
      await db.delete(schema.coordProjects).where(inArray(schema.coordProjects.id, projects));
    }
  });
});
