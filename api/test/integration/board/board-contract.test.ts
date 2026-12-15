import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { BoardError } from '../../../src/services/board/errors.js';
import { CommandConflictError } from '../../../src/control-plane/commands.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { boardCommand, projectBoard } from '../../../src/services/board/model.js';
import { addComment } from '../../../src/services/board/comments.js';
import { stageInsert } from '../../../src/services/board/model.js';

const handle = await getTestDb();

/** The write contract: replay, conflicts, unused keys, batches and revisions (design D2). */
describe.skipIf(!handle)('board write contract', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let agent: ReturnType<typeof agentActor>;
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected a refusal');
  };
  const card = async (title: string) => {
    const created = await owner.service.write('board_card_create', agent.actor, { request_id: rid(), slug: project.slug, title });
    return created.result as { id: string; number: number; revision: number };
  };
  const lease = async (number: number) =>
    (await owner.service.write('board_claim_acquire', agent.actor, { request_id: rid(), slug: project.slug, card: number })).result as {
      lease_id: string;
      generation: number;
    };

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    agent = agentActor(owner, { attach: true });
    await owner.service.write('board_create', managerActor, { request_id: rid(), slug: project.slug, title: 'Contract' });
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('replays an identical write with replayed: true and no second effect', async () => {
    const id = rid();
    const input = { request_id: id, slug: project.slug, title: 'Replay me' };
    const first = await owner.service.write('board_card_create', agent.actor, input);
    const second = await owner.service.write('board_card_create', agent.actor, input);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.result).toEqual(first.result);
    const rows = await handle!.db.select().from(schema.boardCards).where(eq(schema.boardCards.title, 'Replay me'));
    expect(rows).toHaveLength(1);
  });

  it('replays a write whose prepare would now refuse (the revision moved on)', async () => {
    const created = await card('Replay an update');
    const proof = await lease(created.number);
    const input = { request_id: rid(), slug: project.slug, card: created.number, expected_revision: 1, lease: proof, patch: { goal: 'G' } };
    const first = await owner.service.write('board_card_update', agent.actor, input);
    const second = await owner.service.write('board_card_update', agent.actor, input);
    expect([first.replayed, second.replayed]).toEqual([false, true]);
    expect(second.result).toEqual(first.result);
    expect((first.result as { revision: number }).revision).toBe(2);
  });

  it('refuses the same request id with another payload', async () => {
    const id = rid();
    await owner.service.write('board_card_create', agent.actor, { request_id: id, slug: project.slug, title: 'One' });
    const error = await refusal(owner.service.write('board_card_create', agent.actor, { request_id: id, slug: project.slug, title: 'Two' }));
    expect(error).toBeInstanceOf(CommandConflictError);
    expect((error as CommandConflictError).code).toBe('command_id_conflict');
  });

  it('leaves the request id unused when the write is refused', async () => {
    const id = rid();
    const refused = await refusal(owner.service.write('board_card_create', agent.actor, { request_id: id, slug: project.slug, title: '' }));
    expect((refused as BoardError).boardCode).toBe('validation_failed');
    const accepted = await owner.service.write('board_card_create', agent.actor, { request_id: id, slug: project.slug, title: 'Now valid' });
    expect(accepted.replayed).toBe(false);
    expect((accepted.result as { title: string }).title).toBe('Now valid');
  });

  it('requires a well-formed request id on every write', async () => {
    const missing = await refusal(owner.service.write('board_card_create', agent.actor, { slug: project.slug, title: 'x' }));
    expect((missing as BoardError).boardCode).toBe('request_id_required');
    const malformed = await refusal(owner.service.write('board_card_create', agent.actor, { request_id: 'short', slug: project.slug, title: 'x' }));
    expect((malformed as BoardError).boardCode).toBe('validation_failed');
  });

  it('reports the current revision on a version conflict', async () => {
    const created = await card('Conflict');
    const proof = await lease(created.number);
    await owner.service.write('board_card_update', agent.actor, { request_id: rid(), slug: project.slug, card: created.number, expected_revision: 1, lease: proof, patch: { goal: 'A' } });
    const error = (await refusal(
      owner.service.write('board_card_update', agent.actor, { request_id: rid(), slug: project.slug, card: created.number, expected_revision: 1, lease: proof, patch: { goal: 'B' } }),
    )) as BoardError;
    expect(error.boardCode).toBe('version_conflict');
    expect(error.status).toBe(409);
    expect(error.details).toMatchObject({ current_revision: 2, expected_revision: 1 });
  });

  it('commits a batch completely or not at all', async () => {
    const a = await card('Batch A'),
      b = await card('Batch B');
    const [pa, pb] = [await lease(a.number), await lease(b.number)];
    const head = () => owner.runtime.state.snapshot().table('coordProjects').get(project.id)!.latestEventSeq;
    const before = head();
    const error = (await refusal(
      owner.service.write('board_card_transition', agent.actor, {
        request_id: rid(),
        slug: project.slug,
        items: [
          { card: a.number, expected_revision: 1, lease: pa, to: 'planning' },
          { card: b.number, expected_revision: 7, lease: pb, to: 'planning' },
        ],
      }),
    )) as BoardError;
    expect(error.boardCode).toBe('batch_failed');
    expect(error.details).toMatchObject({ items: [{ index: 1, code: 'version_conflict' }] });
    expect(head()).toBe(before);
    const state = owner.runtime.state.snapshot();
    expect(state.table('boardCards').get(a.id)!.revision).toBe(1);
    const ok = await owner.service.write('board_card_transition', agent.actor, {
      request_id: rid(),
      slug: project.slug,
      items: [
        { card: a.number, expected_revision: 1, lease: pa, to: 'planning' },
        { card: b.number, expected_revision: 1, lease: pb, to: 'coding' },
      ],
    });
    expect((ok.result as { items: { column: string }[] }).items.map((item) => item.column)).toEqual(['planning', 'coding']);
  });

  it('stages board changes inside another module\'s owner command', async () => {
    const created = await card('Composed');
    const before = owner.runtime.state.snapshot().table('boardComments').by('cardId', created.id).length;
    // A foreign command writes its own row and a board comment; both commit together.
    await mutateOwnerState(owner.runtime, {
      kind: 'test.compose',
      payload: { card: created.id },
      id: rid(),
      principal: agent.actor.principalId,
      prepare(ctx) {
        const command = boardCommand(ctx, owner.runtime, agent.actor, owner.clock.now());
        const board = projectBoard(ctx.draft, project.id);
        addComment(command, board, ctx.draft.get('boardCards', created.id)!, 'From another module');
        stageInsert(ctx, 'boardLabels', {
          id: crypto.randomUUID(),
          boardId: board.id,
          kind: 'label',
          name: 'composed',
          color: null,
          position: 0,
          archivedAt: null,
          createdAt: new Date().toISOString(),
        });
        return null;
      },
    });
    expect(owner.runtime.state.snapshot().table('boardComments').by('cardId', created.id)).toHaveLength(before + 1);
    // And a throw in the foreign command rolls both back.
    await expect(
      mutateOwnerState(owner.runtime, {
        kind: 'test.compose',
        payload: { card: created.id, fail: true },
        id: rid(),
        principal: agent.actor.principalId,
        prepare(ctx) {
          const command = boardCommand(ctx, owner.runtime, agent.actor, owner.clock.now());
          addComment(command, projectBoard(ctx.draft, project.id), ctx.draft.get('boardCards', created.id)!, 'Rolled back');
          throw new Error('foreign refusal');
        },
      }),
    ).rejects.toThrow('foreign refusal');
    expect(owner.runtime.state.snapshot().table('boardComments').by('cardId', created.id)).toHaveLength(before + 1);
  });
});
