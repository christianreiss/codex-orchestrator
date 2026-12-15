import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();

describe.skipIf(!handle)('owned todo SQL transaction', () => {
  it.each([false, true])('keeps card and audit atomic with audit failure=%s', async (failAudit) => {
    const raw = handle!.db, now = new Date().toISOString();
    const slug = 'audit-owner-' + randomUUID();
    const [insertedHost] = await raw.insert(schema.hosts).values({
      fqdn: slug + '.example', apiKey: randomUUID(), status: 'active', createdAt: now, updatedAt: now,
    });
    const hostId = Number(insertedHost.insertId);
    const [inserted] = await raw.insert(schema.coordProjects).values({
      slug, aboutJson: {}, rosterMarkdown: '', latestEventSeq: 0, createdAt: now, updatedAt: now,
    });
    const projectId = Number(inserted.insertId);
    const [host] = await raw.select().from(schema.hosts).where(eq(schema.hosts.id, hostId));
    const trigger = 'todo_audit_' + randomUUID().replaceAll('-', '');
    const owner = await sqlOwner(raw);
    try {
      if (failAudit) await handle!.pool.query(`CREATE TRIGGER \`${trigger}\` BEFORE INSERT ON logs FOR EACH ROW
        BEGIN IF NEW.host_id = ${hostId} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected audit failure'; END IF; END`);
      const operation = new HostProjectsService(owner.db).createTodo(slug, { title: 'atomic probe' }, host!);
      if (failAudit) await expect(operation).rejects.toMatchObject({ cause: { sqlMessage: 'injected audit failure' } });
      else await expect(operation).resolves.toMatchObject({ project: slug, todo: { title: 'atomic probe' } });
      const cards = await raw.select().from(schema.boardCards).where(eq(schema.boardCards.projectId, projectId));
      const audits = await raw.select().from(schema.logs).where(eq(schema.logs.hostId, hostId));
      const events = await raw.select().from(schema.coordProjectEvents).where(eq(schema.coordProjectEvents.projectId, projectId));
      expect(cards).toHaveLength(failAudit ? 0 : 1);
      expect(audits).toHaveLength(failAudit ? 0 : 1);
      // The project's board is created in the same command: board.created, then card.created.
      expect(events.map((event) => event.action)).toEqual(failAudit ? [] : ['board.created', 'card.created']);
      expect(owner.runtime.state.snapshot().table('boardCards').by('projectId', projectId)).toHaveLength(failAudit ? 0 : 1);
    } finally {
      owner.close();
      await handle!.pool.query(`DROP TRIGGER IF EXISTS \`${trigger}\``);
      await raw.delete(schema.coordProjectEvents).where(eq(schema.coordProjectEvents.projectId, projectId));
      await raw.delete(schema.boardCards).where(eq(schema.boardCards.projectId, projectId));
      await raw.delete(schema.boardColumns).where(eq(schema.boardColumns.projectId, projectId));
      await raw.delete(schema.boardBoards).where(eq(schema.boardBoards.projectId, projectId));
      await raw.delete(schema.coordProjectCards).where(eq(schema.coordProjectCards.projectId, projectId));
      await raw.delete(schema.coordProjectBoardColumns).where(eq(schema.coordProjectBoardColumns.projectId, projectId));
      await raw.delete(schema.coordProjectBoards).where(eq(schema.coordProjectBoards.projectId, projectId));
      await raw.delete(schema.coordProjects).where(eq(schema.coordProjects.id, projectId));
      await raw.delete(schema.logs).where(eq(schema.logs.hostId, hostId));
      await raw.delete(schema.hosts).where(eq(schema.hosts.id, hostId));
    }
  });
});
