import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, participantActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { OWNED_TABLE_NAMES } from '../../../src/control-plane/state/catalog.js';
import { BoardError } from '../../../src/services/board/errors.js';
import type { BoardActor } from '../../../src/services/board/principal.js';

const handle = await getTestDb();

type Proof = { lease_id: string; generation: number };
type Card = { id: string; number: number; revision: number; cycle: number; column: string; archived: boolean; evidence_state: { verification: { ok: boolean }; acceptance: { basis: string } | null } };

/**
 * The write contract on an evidence board: conflicts, replay, leases, atomic
 * batches and dry-runs hold for the template's rules and the evidence they
 * record. Ported from the original board's contract criteria, synthetic data only.
 */
describe.skipIf(!handle)('evidence board write contract', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let agent: BoardActor;

  const write = async <T = Card>(name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as T;
  const refusal = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };
  const rejection = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      return error as { code?: string };
    }
    throw new Error('expected a rejection');
  };
  const get = async (card: { number: number }) =>
    ((await owner.service.read('board_cards_get', agent, { slug: project.slug, cards: [card.number] })) as unknown as { cards: Card[] }).cards[0]!;
  const evidenceRows = (cardId: string) => owner.runtime.state.snapshot().table('boardEvidence').by('cardId', cardId);
  const footprint = () => {
    const state = owner.runtime.state.snapshot();
    return {
      seq: state.table('coordProjects').get(project.id)!.latestEventSeq,
      receipts: owner.receipts.size,
      rows: OWNED_TABLE_NAMES.filter((name) => name.startsWith('board')).map((name) => state.table(name)),
    };
  };
  const unchanged = (before: ReturnType<typeof footprint>) => {
    const after = footprint();
    expect([after.seq, after.receipts]).toEqual([before.seq, before.receipts]);
    after.rows.forEach((view, index) => expect(view).toBe(before.rows[index]));
  };

  /** A card in the given lane, by correction, with the lease the agent holds on it. */
  const cardIn = async (title: string, lane: string, extra: Record<string, unknown> = {}) => {
    const { solution, ...fields } = extra;
    const card = await write('board_card_create', agent, { title, card_type: 'feature', problem: 'Missing', goal: 'Present', ...fields });
    const proof = await write<Proof>('board_claim_acquire', agent, { card: card.number });
    if (lane === 'open') return { card, proof };
    const params: Record<string, unknown> = { reason: 'Test setup' };
    if (['to_test', 'accepted', 'qa'].includes(lane)) Object.assign(params, { production_confirmed: true, release_version: '1.0.0' });
    if (['accepted', 'qa'].includes(lane)) params.note = 'Synthetic acceptance for the test setup';
    const moved = await write('board_card_transition', agent, {
      card: card.number,
      expected_revision: 1,
      lease: proof,
      to: lane,
      correction: true,
      params,
      ...(solution ? { patch: { solution } } : {}),
    });
    return { card: moved, proof };
  };

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    agent = agentActor(owner, { attach: true }).actor;
    await write('board_create', managerActor, { template: 'evidence' });
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  it('refuses a stale revision with the current one and changes nothing (AK 12)', async () => {
    const { card, proof } = await cardIn('Conflict', 'done', { solution: 'Done' });
    const before = footprint();
    const conflict = await refusal(() =>
      write('board_card_transition', agent, { card: card.number, expected_revision: card.revision - 1, lease: proof, to: 'to_test', params: { production_confirmed: true, release_version: '1' } }),
    );
    expect([conflict.boardCode, conflict.details?.current_revision]).toEqual(['version_conflict', card.revision]);
    unchanged(before);
  });

  it('replays a recorded acceptance without a second row, and refuses the id with another payload (AK 12)', async () => {
    const { card, proof } = await cardIn('Replay', 'to_test');
    const input = { request_id: rid(), slug: project.slug, card: card.number, expected_revision: card.revision, lease: proof, to: 'accepted', params: { note: 'Customer call on 2026-12-15, accepted' } };
    const first = await owner.service.write('board_card_transition', agent, input);
    const again = await owner.service.write('board_card_transition', agent, input);
    expect([first.replayed, again.replayed]).toEqual([false, true]);
    expect(again.result).toEqual(first.result);
    expect(evidenceRows(card.id).filter((row) => row.kind === 'acceptance')).toHaveLength(1);
    const other = await rejection(() => owner.service.write('board_card_transition', agent, { ...input, params: { note: 'Something else' } }));
    expect(other.code).toBe('command_id_conflict');
  });

  it('needs the lease for every card change over MCP, but none for a test note (AK 31)', async () => {
    const { card, proof } = await cardIn('Leases', 'to_test');
    const none = await refusal(() => write('board_card_transition', agent, { card: card.number, expected_revision: card.revision, to: 'accepted', params: { note: 'x' } }));
    expect(none.boardCode).toBe('claim_required');
    await write('board_claim_release', agent, { card: card.number, lease: proof });
    const stale = await refusal(() => write('board_card_transition', agent, { card: card.number, expected_revision: card.revision, lease: proof, to: 'accepted', params: { note: 'x' } }));
    expect(stale.boardCode).toBe('claim_expired');
    const note = await write<{ evidence: { kind: string } }>('board_evidence_add', agent, { card: card.number, kind: 'test_note', body: 'Checked on the staging phone' });
    expect(note.evidence.kind).toBe('test_note');
    expect((await get(card)).revision).toBe(card.revision);
  });

  it('runs a batch all or nothing: one missing requirement refuses every item (AK 35)', async () => {
    const items = [await cardIn('Batch 1', 'open'), await cardIn('Batch 2', 'open', { problem: null }), await cardIn('Batch 3', 'open')];
    const before = footprint();
    const failed = await refusal(() =>
      write('board_card_transition', agent, {
        items: items.map(({ card, proof }) => ({ card: card.number, expected_revision: card.revision, lease: proof, to: 'in_progress' })),
      }),
    );
    expect(failed.boardCode).toBe('batch_failed');
    expect(failed.ids).toContain(items[1]!.card.id);
    expect(failed.details?.items).toEqual([expect.objectContaining({ index: 1, code: 'transition_not_allowed', field_errors: [expect.objectContaining({ field: 'problem' })] })]);
    unchanged(before);
    const discarded = await write<{ items: Card[] }>('board_card_transition', agent, {
      items: items.map(({ card, proof }) => ({ card: card.number, expected_revision: card.revision, lease: proof, to: 'archive', params: { reason: 'Batch test' } })),
    });
    expect(discarded.items.map((card) => card.archived)).toEqual([true, true, true]);
    for (const { card } of items) expect(evidenceRows(card.id).map((row) => row.kind)).toEqual(['discard_reason']);
  });

  it('previews a release without recording it or using the request id (AK 36)', async () => {
    const { card, proof } = await cardIn('Dry run', 'done', { solution: 'Done' });
    await write('board_evidence_add', agent, { card: card.number, expected_revision: card.revision, lease: proof, kind: 'verification', result: 'passed', body: 'Suite green' });
    const current = await get(card);
    const id = rid();
    const input = { request_id: id, slug: project.slug, card: card.number, expected_revision: current.revision, lease: proof, to: 'to_test', params: { production_confirmed: true, release_version: '2.0.0' } };
    const before = footprint();
    const preview = await owner.service.write('board_card_transition', agent, { ...input, dry_run: true });
    expect(preview.dry_run).toBe(true);
    expect((preview.result as unknown as Card).column).toBe('to_test');
    expect(preview.planned_events?.map((event) => event.type)).toEqual(['card.moved', 'evidence.added']);
    expect(preview.planned_events?.[1]?.data).toMatchObject({ kind: 'release', basis: 'confirmed', version: '2.0.0' });
    unchanged(before);
    expect(evidenceRows(card.id).some((row) => row.kind === 'release')).toBe(false);
    const real = await owner.service.write('board_card_transition', agent, input);
    expect(real.replayed).toBe(false);
    expect(evidenceRows(card.id).filter((row) => row.kind === 'release')).toHaveLength(1);
  });

  it('refuses an evidence rule identically in dry-run and for real (dry-run parity)', async () => {
    const { card, proof } = await cardIn('Parity', 'to_test');
    const body = async (dryRun: boolean) => {
      const error = await refusal(() => write('board_card_transition', agent, { card: card.number, expected_revision: card.revision, lease: proof, to: 'accepted', dry_run: dryRun }));
      const { code, message, field_errors, ids } = error.body();
      return { code, message, field_errors, ids };
    };
    const before = footprint();
    const dry = await body(true);
    unchanged(before);
    expect(dry).toEqual(await body(false));
    expect(dry.field_errors).toEqual([expect.objectContaining({ field: 'params.note' })]);
    const qa = async (dryRun: boolean) =>
      (await refusal(() => write('board_evidence_add', agent, { card: card.number, expected_revision: card.revision, lease: proof, kind: 'qa', result: 'passed', body: 'x', dry_run: dryRun }))).body();
    expect(await qa(true)).toEqual(await qa(false));
  });

  it('decides the newest check by time, also within one millisecond and after a restart', async () => {
    const { card, proof } = await cardIn('Ordering', 'in_progress', { solution: 'Done' });
    // The test clock stands still: both checks are recorded in the same millisecond.
    let revision = card.revision;
    for (const result of ['failed', 'passed']) {
      const added = await write<{ card: Card }>('board_evidence_add', agent, { card: card.number, expected_revision: revision, lease: proof, kind: 'verification', verification_kind: 'automated', result, body: `Run ${result}` });
      revision = added.card.revision;
    }
    const times = [...evidenceRows(card.id)].map((row) => row.createdAt).sort();
    expect(new Set(times).size).toBe(2);
    expect((await get(card)).evidence_state.verification.ok).toBe(true);
    owner.close();
    owner = await boardOwner(handle!.db);
    agent = agentActor(owner, { attach: true }).actor;
    expect((await get(card)).evidence_state.verification.ok).toBe(true);
  });

  it('keeps a console user\'s own acceptance apart from one an agent records for the customer (N6)', async () => {
    for (const actor of [participantActor, managerActor]) {
      const { card, proof } = await cardIn(`Own acceptance ${actor.display}`, 'to_test');
      await write('board_claim_release', agent, { card: card.number, lease: proof });
      const accepted = await write('board_card_transition', actor, { card: card.number, expected_revision: card.revision, to: 'accepted' });
      expect(accepted.evidence_state.acceptance?.basis, actor.display).toBe('customer');
      expect(evidenceRows(card.id).find((row) => row.kind === 'acceptance'), actor.display).toMatchObject({ basis: 'customer', createdById: actor.principalId, bodyLength: 0 });
    }
    const { card, proof } = await cardIn('Recorded acceptance', 'to_test');
    const quote = 'Customer ticket 9 of 2026-12-15: "Accepted."';
    const recorded = await write('board_card_transition', agent, { card: card.number, expected_revision: card.revision, lease: proof, to: 'accepted', params: { note: quote } });
    expect(recorded.evidence_state.acceptance?.basis).toBe('recorded');
    expect(evidenceRows(card.id).find((row) => row.kind === 'acceptance')).toMatchObject({ basis: 'recorded', createdById: agent.principalId, bodyPreview: quote });
  });
});
