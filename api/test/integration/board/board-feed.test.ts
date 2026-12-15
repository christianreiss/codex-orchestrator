import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { BoardError } from '../../../src/services/board/errors.js';
import { encodeCursor } from '../../../src/services/board/feed.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageProjectEvent } from '../../../src/control-plane/state/projects.js';
import * as schema from '../../../src/db/schema.js';

const handle = await getTestDb();

interface Page {
  events: { seq: number; type: string; card_id: string | null; actor_id: string | null; card_number: number | null }[];
  next_cursor: string;
  head_cursor: string;
  has_more: boolean;
}

/** The change feed: gap-free in commit order, initial sync, 1.0 events and cursor checks (D12). */
describe.skipIf(!handle)('board change feed', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  const agent = () => agentActor(owner, { attach: true }).actor;
  const feed = async (input: Record<string, unknown>) =>
    (await owner.service.read('board_changes_since', managerActor, { slug: project.slug, ...input })) as unknown as Page;
  const refusal = async (input: Record<string, unknown>) => {
    try {
      await feed(input);
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    // Two events of the 1.0 board, written before the new board existed.
    await handle!.db.insert(schema.coordProjectEvents).values([
      { projectId: project.id, seq: 1, eventType: 'card', action: 'create', entityType: 'card', entityId: '11111111-1111-4111-8111-111111111111', payloadJson: { number: 1 }, sourceHostId: 7, createdAt: '2026-12-01T00:00:00.000Z', cardId: '11111111-1111-4111-8111-111111111111' },
      { projectId: project.id, seq: 2, eventType: 'card', action: 'move', entityType: 'card', entityId: '11111111-1111-4111-8111-111111111111', payloadJson: { to: 'done' }, sourceHostId: 7, createdAt: '2026-12-01T00:00:01.000Z', cardId: '11111111-1111-4111-8111-111111111111' },
    ]);
    await handle!.db.update(schema.coordProjects).set({ latestEventSeq: 2 }).where(eq(schema.coordProjects.id, project.id));
    owner = await boardOwner(handle!.db);
    await owner.service.write('board_create', managerActor, { request_id: rid(), slug: project.slug });
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('starts a sync at the head without events, and maps the 1.0 card events', async () => {
    const start = await feed({});
    expect(start.events).toEqual([]);
    expect(start.next_cursor).toBe(start.head_cursor);
    const all = await feed({ from_beginning: true });
    expect(all.events.slice(0, 2).map((event) => [event.seq, event.type, event.actor_id])).toEqual([
      [1, 'card.created', 'legacy:host:7'],
      [2, 'card.moved', 'legacy:host:7'],
    ]);
    expect(all.events[2]?.type).toBe('board.created');
  });

  it('loses nothing across 1,000 interleaved writes', async () => {
    const start = (await feed({})).next_cursor;
    const actors = [agent(), agent()];
    const cards = await Promise.all(
      actors.map(async (actor, i) => (await owner.service.write('board_card_create', actor, { request_id: rid(), slug: project.slug, title: `Feed ${i}` })).result as { number: number }),
    );
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 1000; i++) {
      if (i % 5 === 4)
        // A project event that is not a board event takes a seq in between.
        writes.push(
          mutateOwnerState(owner.runtime, {
            kind: 'test.note',
            payload: { i },
            prepare(ctx) {
              stageProjectEvent(ctx, project.id, 'note', 'upsert', 'note', i, null, null);
              return null;
            },
          }),
        );
      else
        writes.push(
          owner.service.write('board_comment_add', actors[i % 2]!, { request_id: rid(), slug: project.slug, card: cards[i % 2]!.number, body: `comment ${i}` }),
        );
    }
    await Promise.all(writes);
    const seen: Page['events'] = [];
    let cursor = start;
    for (let page = 0; page < 20; page++) {
      const result = await feed({ cursor, limit: 100 });
      seen.push(...result.events);
      cursor = result.next_cursor;
      if (!result.has_more) break;
    }
    expect(seen.filter((event) => event.type === 'comment.added')).toHaveLength(800);
    expect(seen.filter((event) => event.type === 'card.created')).toHaveLength(2);
    const seqs = seen.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    const head = owner.runtime.state.snapshot().table('coordProjects').get(project.id)!.latestEventSeq;
    // Board events plus the 200 note events fill every seq from the start to the head.
    const startSeq = seqs[0]! - 1;
    expect(seqs.length + 200).toBe(head - startSeq);
    expect(cursor).toBe((await feed({})).head_cursor);
    expect((await feed({ cursor })).events).toEqual([]);
  }, 180_000);

  it('filters by card and names the card number', async () => {
    const created = (await owner.service.write('board_card_create', agent(), { request_id: rid(), slug: project.slug, title: 'Filtered' })).result as { id: string; number: number };
    const page = await feed({ from_beginning: true, card: created.number, limit: 500 });
    expect(page.events.map((event) => [event.type, event.card_number])).toEqual([['card.created', created.number]]);
  });

  it('refuses a cursor of another data set, another project, from the future or garbled', async () => {
    const state = owner.runtime.state.snapshot();
    const head = state.table('coordProjects').get(project.id)!.latestEventSeq;
    const epoch = state.setting('board_feed_epoch')!;
    expect((await refusal({ cursor: encodeCursor(project.id, 1, 'another-epoch') })).boardCode).toBe('cursor_expired');
    expect((await refusal({ cursor: encodeCursor(project.id, head + 5, epoch) })).boardCode).toBe('cursor_expired');
    expect((await refusal({ cursor: encodeCursor(project.id + 1, 1, epoch) })).boardCode).toBe('cursor_invalid');
    const garbled = await refusal({ cursor: 'not a cursor' });
    expect(garbled.boardCode).toBe('cursor_invalid');
    expect(garbled.status).toBe(400);
    expect((await refusal({ cursor: encodeCursor(project.id, 1, 'x') })).status).toBe(410);
  });
});
