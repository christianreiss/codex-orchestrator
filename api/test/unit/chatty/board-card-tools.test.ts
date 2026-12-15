/**
 * Chatty's card tools over the board (card #3 P5): the change cards they ask
 * the operator to confirm bind the board rows they change, and a confirmed
 * change runs on the board as the signed-in operator on channel `chatty`.
 */
import { describe, expect, it } from 'vitest';
import { ownerToolProjection } from '../../../src/services/chatty/owner-actions.js';
import { administrationTools, type ToolContext } from '../../../src/services/chatty/tools.js';
import { signature } from '../../../src/services/chatty/contracts.js';
import type { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import { adminUsers, coordProjects } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { createDbFake } from '../../helpers/db-fake.js';

function snapshot(rows: Record<string, Record<string, unknown>[]>) {
  return {
    table: (name: string) => ({
      all: () => rows[name] ?? [],
      get: (id: string | number) => rows[name]?.find((row) => row.id === id),
      by: (field: string, value: unknown) => (rows[name] ?? []).filter((row) => row[field] === value),
    }),
  } as unknown as OwnerStateSnapshot;
}

describe('Chatty card tools on the board', () => {
  const rows = {
    coordProjects: [{ id: 7, slug: 'site' }, { id: 8, slug: 'other' }],
    boardBoards: [{ id: 'b7', projectId: 7 }, { id: 'b8', projectId: 8 }],
    boardColumns: [{ id: 'c7', boardId: 'b7', title: 'Backlog' }],
    boardCards: [{ id: 'k7', projectId: 7, revision: 1 }, { id: 'k8', projectId: 8, revision: 1 }],
    boardLeases: [],
  };
  const proof = (name: string, changed: Record<string, Record<string, unknown>[]>) =>
    signature(ownerToolProjection(name, { slug: 'site', card: 1 }, snapshot({ ...rows, ...changed })));

  it.each(['project_card_create', 'project_card_update', 'project_card_move', 'project_card_archive'])(
    '%s binds the cards, lanes and leases of its own board only',
    (name) => {
      const before = proof(name, {});
      expect(proof(name, { boardCards: [{ id: 'k7', projectId: 7, revision: 2 }, rows.boardCards[1]!] })).not.toBe(before);
      expect(proof(name, { boardColumns: [{ id: 'c7', boardId: 'b7', title: 'Inbox' }] })).not.toBe(before);
      expect(proof(name, { boardLeases: [{ id: 'l', boardId: 'b7', cardId: 'k7' }] })).not.toBe(before);
      expect(proof(name, { boardCards: [rows.boardCards[0]!, { id: 'k8', projectId: 8, revision: 9 }] })).toBe(before);
    },
  );

  it('creates, moves and archives cards on the board as the operator, confirming the archive', async () => {
    const fake = createDbFake();
    const now = new Date().toISOString();
    fake.tables.set(adminUsers, [{ id: 41, name: 'Chris', username: 'chris', email: 'c@x', passwordHash: 'h', accessLevel: 'owner', active: 1, lastLoginAt: null, createdAt: now, updatedAt: now }]);
    fake.tables.set(coordProjects, [{ id: 7, slug: 'site', aboutJson: null, rosterMarkdown: '', latestEventSeq: 0, archivedAt: null, createdAt: now, updatedAt: now }]);
    fake.syncOwner();
    const context = { db: fake as unknown as Database, env: {}, keyring: {}, actor: { userId: 41, sessionId: 1 } } as unknown as ToolContext;
    const tool = (name: string) => administrationTools().find((entry) => entry.name === name)!;
    expect(tool('project_card_archive')).toMatchObject({ write: true, confirm: true });
    expect(tool('project_board_read')).toMatchObject({ write: false });
    const created = (await tool('project_card_create').run(context, { slug: 'site', title: 'From Chatty' })) as { card: { number: number; column: { key: string } } };
    expect(created.card).toMatchObject({ number: 1, column: { key: 'backlog' } });
    const moved = (await tool('project_card_move').run(context, { slug: 'site', card: '1', column: 'coding' })) as { to_column: { key: string } };
    expect(moved.to_column.key).toBe('coding');
    const card = (fake.tables.get((await import('../../../src/db/schema.js')).boardCards) ?? [])[0] as Record<string, unknown>;
    expect(card).toMatchObject({ createdById: 'admin:41', updatedById: 'admin:41' });
    expect(await tool('project_card_archive').run(context, { slug: 'site', card: '1' })).toEqual({ project: 'site', deleted: 1 });
    const board = (await tool('project_board_read').run(context, { slug: 'site' })) as { columns: { cards: unknown[] }[] };
    expect(board.columns.flatMap((column) => column.cards)).toEqual([]);
  });
});
