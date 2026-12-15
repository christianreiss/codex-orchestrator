import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, participantActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { BoardError } from '../../../src/services/board/errors.js';
import type { BoardActor } from '../../../src/services/board/principal.js';

const handle = await getTestDb();
type Card = { id: string; number: number; revision: number; column: string; waits_on: number[]; advisories?: { code: string }[] };
type Proof = { lease_id: string; generation: number };

/** Cards on a free board through the service: create, patch, move, release-advance, dependencies, order, search and detail. */
describe.skipIf(!handle)('free board cards', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let agent: BoardActor;
  const write = async (name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as never;
  const read = async (name: string, input: Record<string, unknown>, actor: BoardActor = agent) =>
    (await owner.service.read(name, actor, { slug: project.slug, ...input })) as never;
  const refusal = async (name: string, actor: BoardActor, input: Record<string, unknown>) => {
    try {
      await write(name, actor, input);
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error(`expected ${name} to be refused`);
  };
  const create = (title: string, extra: Record<string, unknown> = {}) => write('board_card_create', agent, { title, ...extra }) as Promise<Card>;
  const claim = (card: Card, extra: Record<string, unknown> = {}) => write('board_claim_acquire', agent, { card: card.number, ...extra }) as Promise<Proof>;
  const get = async (card: Card, include: string[] = []) =>
    ((await read('board_cards_get', { cards: [card.number], include })) as { cards: (Card & Record<string, unknown>)[] }).cards[0]!;

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    agent = agentActor(owner, { attach: true }).actor;
    await write('board_create', managerActor, { title: 'Cards' });
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('creates numbered cards in the intake lane with the original text in their first event', async () => {
    const card = await create('First', { description: 'What happened', prio: 'urgent', labels: ['api'], card_type: 'bug' });
    expect(card).toMatchObject({ number: 1, revision: 1, column: 'backlog', prio: 'urgent', labels: ['api'], card_type: 'bug' });
    const detail = await get(card, ['original', 'history', 'allowed_actions']);
    expect(detail.original).toMatchObject({ title: 'First', description: 'What happened', number: 1 });
    expect((detail.history as { events: { type: string }[] }).events.map((event) => event.type)).toEqual(['card.created']);
    expect((detail.allowed_actions as { to: string; allowed: boolean }[]).map((action) => action.to)).toContain('archive');
    expect((await create('Second')).number).toBe(2);
  });

  it('lets a participant create intake cards and correct only their own', async () => {
    const own = (await write('board_card_create', participantActor, { title: 'Reported' })) as Card;
    await write('board_card_update', participantActor, { card: own.number, expected_revision: 1, patch: { description: 'More detail' } });
    const locked = await refusal('board_card_update', participantActor, { card: own.number, expected_revision: 2, patch: { goal: 'not mine to set' } });
    expect([locked.boardCode, locked.fieldErrors?.[0]]).toEqual(['validation_failed', expect.objectContaining({ field: 'goal', reason: 'locked' })]);
    expect((await refusal('board_card_create', participantActor, { title: 'x', column: 'review' })).boardCode).toBe('forbidden');
  });

  it('moves with a patch in one revision and returns advisories without refusing', async () => {
    const card = await create('Mover');
    const proof = await claim(card, { role: 'plan' });
    const moved = (await write('board_card_transition', agent, { card: card.number, expected_revision: 1, lease: proof, to: 'coding', patch: { goal: 'Ship it' } })) as Card;
    expect([moved.revision, moved.column]).toEqual([2, 'coding']);
    expect(moved.advisories?.map((advisory) => advisory.code)).toEqual(['role_not_allowed']);
    const history = (await get(card, ['history'])).history as { events: { type: string; card_revision: number | null }[] };
    expect(history.events.filter((event) => event.card_revision === 2).map((event) => event.type).sort()).toEqual(['card.moved', 'card.updated']);
  });

  it('advances on release in the 1.0 precedence: named lane, blocked, done, next, end of chain', async () => {
    const release = async (advance?: string, note?: string) => {
      const card = await create(`Release ${advance ?? 'bare'}`);
      const proof = await claim(card);
      const result = (await write('board_claim_release', agent, { card: card.number, lease: proof, ...(advance ? { advance } : {}), ...(note ? { note } : {}) })) as { card: Card & { blocked_reason: string | null } };
      return result.card;
    };
    expect((await release('review')).column).toBe('review');
    const blocked = await release('blocked', 'Waiting for the vendor');
    expect([blocked.column, blocked.blocked_reason]).toEqual(['blocked', 'Waiting for the vendor']);
    expect((await release('done')).column).toBe('done');
    expect((await release('next')).column).toBe('planning');
    expect((await release()).column).toBe('backlog');
    expect((await refusal('board_claim_release', agent, { card: 1, lease: { lease_id: 'x', generation: 1 }, advance: 'nowhere' })).boardCode).toBe('validation_failed');
  });

  it('records dependencies, refuses a cycle with the chain named, and reports what a card waits on', async () => {
    const a = await create('Dep A'),
      b = await create('Dep B', { depends_on: [a.number] });
    expect(b.waits_on).toEqual([a.number]);
    const proof = await claim(a);
    const cycle = await refusal('board_card_update', agent, { card: a.number, expected_revision: 1, lease: proof, patch: { depends_on: [b.number] } });
    expect(cycle.fieldErrors?.[0]?.message).toContain(`#${a.number} → #${b.number} → #${a.number}`);
    await write('board_card_transition', agent, { card: a.number, expected_revision: 1, lease: proof, to: 'done' });
    expect((await get(b)).waits_on).toEqual([]);
    const ready = (await read('board_cards_search', { ready: false })) as { cards: Card[] };
    expect(ready.cards.map((card) => card.number)).not.toContain(b.number);
  });

  it('archives read-only and restores into the old lane, ending the lease', async () => {
    const card = await create('Archive me');
    const proof = await claim(card);
    await write('board_card_transition', agent, { card: card.number, expected_revision: 1, lease: proof, to: 'coding' });
    const archived = (await write('board_card_transition', agent, { card: card.number, expected_revision: 2, lease: proof, to: 'archive', params: { reason: 'Dropped' } })) as Card & { archived: boolean; lease: unknown };
    expect([archived.archived, archived.lease]).toEqual([true, null]);
    const again = await claim(archived);
    expect((await refusal('board_card_update', agent, { card: card.number, expected_revision: 3, lease: again, patch: { goal: 'x' } })).fieldErrors?.[0]?.reason).toBe('locked');
    const restored = (await write('board_card_transition', agent, { card: card.number, expected_revision: 3, lease: again, to: 'restore' })) as Card & { archived: boolean };
    expect([restored.archived, restored.column]).toEqual([false, 'coding']);
  });

  it('reorders within a lane and keeps the board order: urgent first, then position', async () => {
    const lane = 'verifying';
    const [x, y, z] = [await create('X', { column: lane }), await create('Y', { column: lane }), await create('Z', { column: lane, prio: 'someday' })];
    const proof = await claim(y);
    await write('board_card_reorder', agent, { card: y.number, expected_revision: 1, lease: proof, before: x.number });
    const order = (await read('board_cards_search', { columns: [lane] })) as { cards: Card[] };
    expect(order.cards.map((card) => card.number)).toEqual([y.number, x.number, z.number]);
    expect((await refusal('board_card_reorder', agent, { card: y.number, expected_revision: 2, lease: proof, column: 'done' })).boardCode).toBe('validation_failed');
  });

  it('searches by text, number, label and lease and pages with a cursor', async () => {
    const card = await create('Searchable gizmo', { labels: ['needle'] });
    await claim(card);
    const found = async (input: Record<string, unknown>) => ((await read('board_cards_search', input)) as { cards: Card[] }).cards.map((c) => c.number);
    expect(await found({ text: 'gizmo' })).toEqual([card.number]);
    expect(await found({ text: `#${card.number}` })).toEqual([card.number]);
    expect(await found({ labels: ['needle'] })).toEqual([card.number]);
    expect(await found({ mine: true })).toContain(card.number);
    expect(await found({ unclaimed: true })).not.toContain(card.number);
    const first = (await read('board_cards_search', { limit: 2 })) as { cards: Card[]; next_cursor: string; total: number };
    const second = (await read('board_cards_search', { limit: 2, cursor: first.next_cursor })) as { cards: Card[] };
    expect(first.cards.map((c) => c.id)).not.toEqual(expect.arrayContaining(second.cards.map((c) => c.id)));
    expect((await owner.service.read('board_cards_search', agent, { slug: project.slug, limit: 2, prio: 'urgent', cursor: first.next_cursor }).catch((error) => error)).boardCode).toBe('cursor_invalid');
  });

  it('adds evidence and comments, with bodies read cold and the previous comment text kept', async () => {
    const card = await create('Evidence');
    const proof = await claim(card);
    const added = (await write('board_evidence_add', agent, { card: card.number, expected_revision: 1, lease: proof, kind: 'verification', result: 'passed', verification_kind: 'automated', body: 'npm test: 12 passed' })) as { card: Card };
    expect(added.card.revision).toBe(2);
    const comment = (await write('board_comment_add', agent, { card: card.number, body: 'First text' })) as { id: string };
    await write('board_comment_edit', agent, { comment_id: comment.id, body: 'Second text', expected_revision: 1 });
    const detail = await get(card, ['evidence', 'comments', 'history']);
    expect(detail.revision).toBe(2);
    expect(detail.evidence).toEqual([expect.objectContaining({ kind: 'verification', result: 'passed', body_preview: 'npm test: 12 passed', current: true })]);
    expect((detail.comments as { comments: { body: string }[] }).comments.map((row) => row.body)).toEqual(['Second text']);
    const edited = (detail.history as { events: { type: string; data: Record<string, unknown> }[] }).events.find((event) => event.type === 'comment.edited');
    expect(edited?.data.previous_body).toBe('First text');
    expect((await refusal('board_comment_edit', agentActor(owner).actor, { comment_id: comment.id, body: 'x', expected_revision: 2 })).boardCode).toBe('forbidden');
  });

  it('describes the board with counts, the questions lane and the caller\'s leases', async () => {
    const view = (await read('board_get', {})) as {
      template: string;
      capabilities: Record<string, unknown>;
      columns: { key: string; count: number }[];
      derived_lanes: { key: string; count: number }[];
      my: { leases: unknown[] };
    };
    expect(view.template).toBe('free');
    expect(view.capabilities).toEqual({ template: 'free', enforce_rules: false, leases: 'fenced' });
    expect(view.columns.map((column) => column.key)).toEqual(['backlog', 'planning', 'coding', 'review', 'verifying', 'done', 'blocked']);
    expect(view.derived_lanes).toEqual([{ key: 'questions', title: 'Questions', count: 0 }]);
    expect(view.my.leases.length).toBeGreaterThan(0);
    const rules = (await read('board_rules', {})) as { enforce_rules: boolean; fields: unknown[] };
    expect([rules.enforce_rules, rules.fields.length]).toEqual([false, 16]);
  });
});
