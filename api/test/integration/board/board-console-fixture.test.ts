import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fixture from '../../fixtures/board-console.json' with { type: 'json' };
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import type { BoardActor } from '../../../src/services/board/principal.js';

const handle = await getTestDb();

/** Payloads whose keys vary with the event type or the card: compared as present, not by key. */
const FREE_FORM = [/\.data$/, /^\$\.original$/];

/**
 * Where an object in `actual` and one in `expected` disagree on their keys,
 * recursively (arrays by their first element; null on either side is skipped).
 */
function shapeDiff(actual: unknown, expected: unknown, path = '$'): string[] {
  if (FREE_FORM.some((pattern) => pattern.test(path))) return [];
  if (actual === null || expected === null || actual === undefined || expected === undefined) return [];
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) return [`${path}: array on one side only`];
    return actual.length && expected.length ? shapeDiff(actual[0], expected[0], `${path}[0]`) : [];
  }
  if (typeof actual !== 'object' || typeof expected !== 'object') return [];
  const a = Object.keys(actual as object).sort();
  const e = Object.keys(expected as object).sort();
  const out: string[] = [];
  for (const key of a) if (!e.includes(key)) out.push(`${path}.${key}: in the service, missing from the fixture`);
  for (const key of e) if (!a.includes(key)) out.push(`${path}.${key}: in the fixture, not in the service`);
  for (const key of a)
    if (e.includes(key)) out.push(...shapeDiff((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], `${path}.${key}`));
  return out;
}

/**
 * The console's e2e fixture (`api/test/fixtures/board-console.json`, served by
 * `frontend/e2e/board-fixture.ts`) must have the shape the board service
 * really answers, or the browser suites test a board nobody serves.
 */
describe.skipIf(!handle)('board console fixture matches the service', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let agent: BoardActor;
  const write = async (name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as never;
  const read = (name: string, input: Record<string, unknown> = {}) => owner.service.read(name, managerActor, { slug: project.slug, ...input });

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    const holder = agentActor(owner, { attach: true, name: 'Vivien' });
    agent = holder.actor;
    await write('board_create', managerActor, {});
    await write('board_label_define', managerActor, { kind: 'label', name: 'infra' });
    await write('board_card_create', agent, { title: 'Refresh the runner image' });
    const held = (await write('board_card_create', agent, { title: 'Capture the latency baseline', column: 'coding', labels: ['infra'] })) as { number: number; revision: number };
    const lease = (await write('board_claim_acquire', agent, { card: held.number, role: 'code' })) as { lease_id: string; generation: number };
    await write('board_evidence_add', agent, { card: held.number, expected_revision: held.revision, lease, kind: 'verification', result: 'passed', verification_kind: 'automated', body: 'Dry run passed.' });
    await write('board_comment_add', agent, { card: held.number, body: 'Rotate it last.' });
    holder.detach();
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('board_get, members and search', async () => {
    expect(shapeDiff(await read('board_get'), fixture.board_get)).toEqual([]);
    expect(shapeDiff(await read('board_members_list'), fixture.board_members_list)).toEqual([]);
    const search = (await read('board_cards_search')) as { cards: { lease: unknown }[] };
    expect(shapeDiff(search, fixture.board_cards_search)).toEqual([]);
    // The held card's lease summary, against the fixture's held card.
    const held = search.cards.find((card) => card.lease)!;
    const fixtureHeld = fixture.board_cards_search.cards.find((card) => card.lease)!;
    expect(shapeDiff(held.lease, fixtureHeld.lease)).toEqual([]);
  });

  it('board_cards_get with every include the card sheet asks for', async () => {
    const include = ['allowed_actions', 'questions', 'evidence', 'comments', 'history', 'lease', 'original'];
    const { cards } = (await read('board_cards_get', { cards: [2], include })) as { cards: Record<string, unknown>[] };
    // A lease seen by a manager carries no proof; the fixture's card has none.
    const diff = shapeDiff({ ...cards[0], lease_detail: null }, fixture.card_detail);
    expect(diff, diff.join('\n')).toEqual([]);
    expect(cards[0]!.evidence).toHaveLength(1);
    expect((cards[0]!.comments as { comments: unknown[] }).comments).toHaveLength(1);
  });
});
