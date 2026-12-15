import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, participantActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { BoardError } from '../../../src/services/board/errors.js';
import type { BoardActor } from '../../../src/services/board/principal.js';
import { availableTemplates, boardTemplate, registerBoardTemplate, type BoardTemplate } from '../../../src/services/board/templates/index.js';

const handle = await getTestDb();
type Lane = { key: string; title: string; kind: string; position: number; wip_limit: number | null; next: string | null; allowed_roles: string[] | null; color: string | null };
type Board = { board: { revision: number }; columns: Lane[]; labels: { kind: string; name: string; color: string | null }[] };

/**
 * Board administration from the console's settings sheet (P7): lanes and the
 * label and area vocabulary, under `projects.manage`, refused identically in a
 * dry-run (the parity suite) and fenced by the template.
 */
describe.skipIf(!handle)('board settings: lanes, labels and areas', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let agent: BoardActor;
  const write = async (name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as never;
  const board = async () => (await owner.service.read('board_get', managerActor, { slug: project.slug })) as Board;
  const lanes = async () => (await board()).columns;
  const refusal = async (name: string, actor: BoardActor, input: Record<string, unknown>) => {
    try {
      await write(name, actor, input);
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error(`expected ${name} to be refused`);
  };
  const events = async () => {
    const { events } = (await owner.service.read('board_changes_since', managerActor, { slug: project.slug, from_beginning: true, limit: 500 })) as {
      events: { type: string; data: Record<string, unknown> }[];
    };
    return events.filter((event) => event.type === 'board.settings_changed').map((event) => event.data);
  };

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    agent = agentActor(owner, { attach: true }).actor;
    await write('board_create', managerActor, { title: 'Settings' });
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('adds a lane at the end and changes its fields, raising the board revision once per change', async () => {
    const before = (await board()).board.revision;
    const added = (await write('board_column_upsert', managerActor, { key: 'qa', title: 'QA', wip_limit: 2, allowed_roles: ['verify'], next: 'done' })) as { column: Lane };
    expect(added.column).toMatchObject({ key: 'qa', title: 'QA', kind: 'work', wip_limit: 2, allowed_roles: ['verify'], next: 'done', position: 7 });
    await write('board_column_upsert', managerActor, { column: 'qa', title: 'Quality', wip_limit: null, color: 'amber' });
    const qa = (await lanes()).find((lane) => lane.key === 'qa')!;
    expect(qa).toMatchObject({ title: 'Quality', wip_limit: null, color: 'amber', next: 'done' });
    expect((await board()).board.revision).toBe(before + 2);
    expect((await events()).slice(-2)).toEqual([
      expect.objectContaining({ change: 'lane.created', lane: 'qa' }),
      expect.objectContaining({ change: 'lane.updated', lane: 'qa', changes: { title: { from: 'QA', to: 'Quality' }, wip_limit: { from: 2, to: null }, color: { from: null, to: 'amber' } } }),
    ]);
  });

  it('moves a lane up and down by renumbering the board', async () => {
    await write('board_column_upsert', managerActor, { column: 'qa', move: 'up' });
    const order = (await lanes()).map((lane) => lane.key);
    expect(order.slice(-3)).toEqual(['done', 'qa', 'blocked']);
    expect((await lanes()).map((lane) => lane.position)).toEqual(order.map((_, index) => index));
    const first = await refusal('board_column_upsert', managerActor, { column: 'backlog', move: 'up' });
    expect(first.fieldErrors?.[0]).toMatchObject({ field: 'move' });
  });

  it('keeps one intake, terminal and blocked lane, and refuses an unknown next lane or a renamed key', async () => {
    const second = await refusal('board_column_upsert', managerActor, { column: 'qa', kind: 'terminal' });
    expect(second.fieldErrors?.[0]).toMatchObject({ field: 'kind', message: expect.stringContaining('"Done"') });
    const many = await refusal('board_column_upsert', managerActor, { column: 'qa', next: 'nowhere', key: 'renamed' });
    expect(many.fieldErrors?.map((error) => [error.field, error.reason]).sort()).toEqual([
      ['key', 'locked'],
      ['next', 'format'],
    ]);
    expect((await refusal('board_column_upsert', managerActor, { column: 'qa', title: 'Quality' })).fieldErrors?.[0]).toMatchObject({ reason: 'required' });
    expect((await refusal('board_column_upsert', managerActor, { key: 'Bad Key', title: 'x' })).fieldErrors?.[0]).toMatchObject({ field: 'key' });
  });

  it('is for managers only: participants and agents are refused', async () => {
    expect((await refusal('board_column_upsert', participantActor, { column: 'qa', title: 'Mine' })).boardCode).toBe('forbidden');
    expect((await refusal('board_column_delete', agent, { column: 'qa' })).boardCode).toBe('forbidden');
    expect((await refusal('board_label_define', agent, { kind: 'label', name: 'api' })).boardCode).toBe('forbidden');
  });

  it('deletes only an empty lane no archived card keeps, and clears the next lane that pointed to it', async () => {
    await write('board_column_upsert', managerActor, { column: 'verifying', next: 'qa' });
    const card = (await write('board_card_create', agent, { title: 'In QA', column: 'qa' })) as { number: number; revision: number };
    const busy = await refusal('board_column_delete', managerActor, { column: 'qa' });
    expect([busy.boardCode, busy.message]).toEqual(['precondition_failed', '"Quality" still holds 1 card.']);
    const lease = (await write('board_claim_acquire', agent, { card: card.number })) as { lease_id: string; generation: number };
    await write('board_card_transition', agent, { card: card.number, expected_revision: card.revision, lease, to: 'archive' });
    const kept = await refusal('board_column_delete', managerActor, { column: 'qa' });
    expect(kept.message).toContain('archived card keeps "Quality"');

    await write('board_column_upsert', managerActor, { key: 'spare', title: 'Spare' });
    await write('board_column_upsert', managerActor, { column: 'review', next: 'spare' });
    await write('board_column_delete', managerActor, { column: 'spare' });
    const after = await lanes();
    expect(after.some((lane) => lane.key === 'spare')).toBe(false);
    expect(after.find((lane) => lane.key === 'review')!.next).toBeNull();
    expect(after.map((lane) => lane.position)).toEqual(after.map((_, index) => index));
    expect((await events()).at(-1)).toMatchObject({ change: 'lane.deleted', lane: 'spare' });
  });

  it('defines, recolours, archives and restores labels and areas without touching cards', async () => {
    await write('board_label_define', managerActor, { kind: 'label', name: 'api', color: 'blue' });
    await write('board_label_define', managerActor, { kind: 'area', name: 'Console' });
    expect((await board()).labels).toEqual([
      { kind: 'area', name: 'Console', color: null },
      { kind: 'label', name: 'api', color: 'blue' },
    ]);
    await write('board_label_define', managerActor, { kind: 'label', name: 'api', archived: true });
    expect((await board()).labels.map((label) => label.name)).toEqual(['Console']);
    await write('board_label_define', managerActor, { kind: 'label', name: 'api', archived: false, color: 'green' });
    expect((await board()).labels.find((label) => label.name === 'api')).toEqual({ kind: 'label', name: 'api', color: 'green' });
    const same = await refusal('board_label_define', managerActor, { kind: 'label', name: 'api', color: 'green' });
    expect(same.fieldErrors?.[0]).toMatchObject({ field: 'name', reason: 'required' });
    const missing = await refusal('board_label_define', managerActor, { kind: 'area', name: 'Nowhere', archived: true });
    expect(missing.fieldErrors?.[0]).toMatchObject({ field: 'name', message: 'There is no area "Nowhere" to archive.' });
    expect((await events()).slice(-3).map((data) => data.change)).toEqual(['area.defined', 'label.archived', 'label.restored']);
  });

  describe('a template with fixed lanes', () => {
    let fixed: { id: number; slug: string };
    let previous: BoardTemplate | null = null;
    beforeAll(async () => {
      // A template with fixed lanes stands in for the evidence template (P3), whatever is registered.
      previous = availableTemplates().includes('evidence') ? boardTemplate('evidence') : null;
      const free = boardTemplate('free');
      registerBoardTemplate({
        ...free,
        name: 'evidence',
        lanesEditable: false,
        seedColumns: () => free.seedColumns('software').map((lane) => ({ ...lane, templateLocked: true })),
      });
      fixed = await seedProject(handle!.db);
      owner.close();
      owner = await boardOwner(handle!.db);
      await owner.service.write('board_create', managerActor, { request_id: rid(), slug: fixed.slug, template: 'evidence' });
    });
    afterAll(async () => {
      if (previous) registerBoardTemplate(previous);
      if (fixed) await dropProject(handle!.db, fixed.id);
    });
    const fixedWrite = (name: string, input: Record<string, unknown>) =>
      owner.service.write(name, managerActor, { request_id: rid(), slug: fixed.slug, ...input });
    const fixedRefusal = async (name: string, input: Record<string, unknown>) => {
      try {
        await fixedWrite(name, input);
      } catch (error) {
        if (error instanceof BoardError) return error;
        throw error;
      }
      throw new Error(`expected ${name} to be refused`);
    };

    it('changes only the title, WIP limit and colour of a fixed lane', async () => {
      const result = (await fixedWrite('board_column_upsert', { column: 'review', title: 'Peer review', wip_limit: 3, color: 'violet' })).result as { column: Lane };
      expect(result.column).toMatchObject({ key: 'review', title: 'Peer review', wip_limit: 3, color: 'violet' });
      const locked = await fixedRefusal('board_column_upsert', { column: 'review', kind: 'blocked', next: 'done', allowed_roles: null, move: 'up' });
      expect(locked.fieldErrors?.map((error) => [error.field, error.reason]).sort()).toEqual([
        ['allowed_roles', 'locked'],
        ['kind', 'locked'],
        ['move', 'locked'],
        ['next', 'locked'],
      ]);
    });

    it('neither adds nor deletes lanes', async () => {
      expect((await fixedRefusal('board_column_upsert', { key: 'extra', title: 'Extra' })).fieldErrors?.[0]).toMatchObject({ field: 'column', reason: 'locked' });
      expect((await fixedRefusal('board_column_delete', { column: 'blocked' })).fieldErrors?.[0]).toMatchObject({ field: 'column', reason: 'locked' });
    });
  });
});
