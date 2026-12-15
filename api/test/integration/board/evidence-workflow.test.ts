import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, dropProject, managerActor, participantActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageInsert } from '../../../src/services/board/model.js';
import * as schema from '../../../src/db/schema.js';
import { BoardError } from '../../../src/services/board/errors.js';
import type { BoardActor } from '../../../src/services/board/principal.js';

const handle = await getTestDb();

type Proof = { lease_id: string; generation: number };
type Evidence = { id: string; kind: string; cycle: number; result: string | null; basis: string | null; version: string | null; release_id: string | null; body_preview: string; current?: boolean };
type Action = { to: string; rule: string; allowed: boolean; correction: boolean; missing: { field: string; next_step?: string }[] };
type Card = {
  id: string;
  number: number;
  revision: number;
  cycle: number;
  column: string;
  archived: boolean;
  archive_kind: string | null;
  asking: boolean;
  evidence_state: { release: { version: string; basis: string } | null; acceptance: { basis: string; body_preview: string } | null; qa: { result: string } | null; verification: { ok: boolean } };
  allowed_actions?: Action[];
  evidence?: Evidence[];
};

/**
 * The evidence workflow end to end through the board service, on MySQL:
 * intake by a participant, development, a confirmed release, the customer's
 * acceptance or return, QA, the archive, reopening and corrections. Ported
 * from the original board's acceptance criteria with synthetic data only.
 */
describe.skipIf(!handle)('evidence board workflow', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let agent: BoardActor;
  const leases = new Map<string, Proof>();

  const write = async <T = Card>(name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as T;
  const refusal = async (name: string, actor: BoardActor, input: Record<string, unknown>) => {
    try {
      await write(name, actor, input);
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error(`expected ${name} to be refused`);
  };
  const get = async (card: { number: number }, include: string[] = ['allowed_actions', 'evidence'], actor: BoardActor = agent) =>
    ((await owner.service.read('board_cards_get', actor, { slug: project.slug, cards: [card.number], include })) as unknown as { cards: Card[] }).cards[0]!;
  const report = (title: string) => write('board_card_create', participantActor, { title });
  const lease = async (card: Card) => {
    const proof = leases.get(card.id) ?? (await write<Proof>('board_claim_acquire', agent, { card: card.number }));
    leases.set(card.id, proof);
    return proof;
  };
  const move = async (card: Card, to: string, extra: Record<string, unknown> = {}, actor: BoardActor = agent) => {
    const current = await get(card, []);
    const input = { card: card.number, expected_revision: current.revision, to, ...extra };
    return write('board_card_transition', actor, actor === agent ? { ...input, lease: await lease(card) } : input);
  };
  const evidence = async (card: Card, input: Record<string, unknown>) => {
    const current = await get(card, []);
    return write<{ evidence: Evidence; card: Card }>('board_evidence_add', agent, { card: card.number, expected_revision: current.revision, lease: await lease(card), ...input });
  };
  /** Takes a card along the regular rules to the named lane, supplying what each needs. */
  const drive = async (card: Card, until: string) => {
    const steps: [string, () => Promise<unknown>][] = [
      ['in_progress', () => move(card, 'in_progress', { patch: { card_type: 'bug', problem: 'The form loses input', goal: 'The form keeps input' } })],
      ['done', async () => {
        await evidence(card, { kind: 'verification', result: 'passed', verification_kind: 'automated', body: 'Form test suite green' });
        return move(card, 'done', { patch: { solution: 'Keep the draft in session storage' } });
      }],
      ['to_test', () => move(card, 'to_test', { params: { production_confirmed: true, release_version: '4.2.0' } })],
      ['accepted', () => move(card, 'accepted', { params: { note: 'Customer ticket 17 of 2026-12-14: "Works now, thanks."' } })],
      ['qa', () => move(card, 'qa')],
      ['archive', async () => {
        await evidence(card, { kind: 'qa', result: 'passed', body: 'Checked the form on the release build' });
        return move(card, 'archive');
      }],
    ];
    for (const [lane, step] of steps) {
      await step();
      if (lane === until) break;
    }
    // Like a worker that is done with the card: the customer's console writes need it free.
    const proof = leases.get(card.id);
    if (proof && until !== 'archive') await write('board_claim_release', agent, { card: card.number, lease: proof });
    leases.delete(card.id);
    return get(card);
  };

  /** A pending question on a card, staged directly: the question operations come with their own package. */
  const seedQuestion = async (cardId: string) => {
    const id = randomUUID();
    await mutateOwnerState(owner.runtime, {
      kind: 'test.board.question',
      payload: { card: cardId, id },
      prepare(ctx) {
        const at = '2026-12-15T10:00:00.000Z';
        stageInsert(ctx, 'boardQuestions', {
          id, projectId: project.id, boardId: null, cardId, subjectKind: 'card', subjectId: cardId, authorId: agent.principalId,
          kind: 'question', answerMode: 'text', choices: null, recommendedChoiceId: null, recommendedReason: null, batchKey: null, batchTitle: null,
          state: 'open', outcome: null, outcomeChoiceId: null, outcomeNote: null, outcomeById: null, revision: 1, channel: 'mcp',
          createdAt: at, updatedAt: at, closedAt: null, closedById: null,
        });
        stageInsert(ctx, 'boardQuestionRecipients', { questionId: id, recipientId: participantActor.principalId, status: 'pending', round: 1, requestedAt: at, answeredAt: null, answerMessageId: null, closedAt: null });
        return { id };
      },
    });
    return id;
  };

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    agent = agentActor(owner, { attach: true }).actor;
    await write('board_create', managerActor, { title: 'Customer work', template: 'evidence' });
  });
  afterAll(async () => {
    owner?.close();
    if (project) {
      await handle!.db.delete(schema.boardQuestionRecipients).where(sql`question_id IN (SELECT id FROM board_questions WHERE project_id = ${project.id})`);
      await handle!.db.delete(schema.boardQuestions).where(sql`project_id = ${project.id}`);
      await dropProject(handle!.db, project.id);
    }
  });

  it('creates the fixed lanes and exposes the rules', async () => {
    const board = (await owner.service.read('board_get', agent, { slug: project.slug })) as { template: string; columns: { key: string; template_locked: boolean; user_writable: boolean }[]; capabilities: { enforce_rules: boolean } };
    expect(board.template).toBe('evidence');
    expect(board.capabilities.enforce_rules).toBe(true);
    expect(board.columns.map((column) => column.key)).toEqual(['open', 'in_progress', 'done', 'to_test', 'accepted', 'qa']);
    expect(board.columns.every((column) => column.template_locked)).toBe(true);
    const rules = (await owner.service.read('board_rules', agent, { slug: project.slug })) as { transitions: { rule: string }[]; correction: { rule: string } };
    expect(rules.transitions.map((rule) => rule.rule)).toContain('qa_passed');
    expect(rules.correction.rule).toBe('correction');
  });

  describe('intake (AK 1, 37)', () => {
    it('takes a title-only report in Open, and only the start asks for type, problem and goal', async () => {
      const card = await report('The save button is missing');
      expect([card.column, card.revision, card.cycle]).toEqual(['open', 1, 1]);
      const refused = await refusal('board_card_transition', agent, { card: card.number, expected_revision: 1, lease: await lease(card), to: 'in_progress' });
      expect(refused.boardCode).toBe('transition_not_allowed');
      expect(refused.fieldErrors?.map((error) => error.field)).toEqual(['card_type', 'problem', 'goal']);
      expect(refused.fieldErrors?.every((error) => error.next_step)).toBe(true);
      expect((await get(card, [])).revision).toBe(1);
      // The missing fields can come with the move, in one revision.
      const started = await move(card, 'in_progress', { patch: { card_type: 'bug', problem: 'No save button', goal: 'A save button' } });
      expect([started.column, started.revision]).toEqual(['in_progress', 2]);
    });
  });

  describe('protected lanes (AK 3)', () => {
    it('keeps a participant out of development lanes except for the test lane', async () => {
      const card = await report('Protected');
      await drive(card, 'in_progress');
      const before = await get(card, []);
      expect((await refusal('board_card_transition', participantActor, { card: card.number, expected_revision: before.revision, to: 'done' })).boardCode).toBe('transition_not_allowed');
      expect((await refusal('board_card_transition', participantActor, { card: card.number, expected_revision: before.revision, to: 'qa', correction: true, params: { reason: 'x' } })).boardCode).toBe('forbidden');
      expect((await refusal('board_comment_add', participantActor, { card: card.number, body: 'By the way' })).boardCode).toBe('forbidden');
      expect((await refusal('board_evidence_add', participantActor, { card: card.number, kind: 'test_note', body: 'Not here' })).boardCode).toBe('forbidden');
      expect((await refusal('board_card_create', participantActor, { title: 'Sneaky', column: 'qa' })).boardCode).toBe('forbidden');
      expect((await get(card, [])).revision).toBe(before.revision);
      // A participant is offered nothing in a lane that is not theirs.
      expect((await get(card, ['allowed_actions'], participantActor)).allowed_actions).toEqual([]);
    });
  });

  describe('release, customer test, QA and reopening (AK 5–8)', () => {
    it('releases only with an explicit production confirmation and the live version (AK 5)', async () => {
      const card = await report('Release');
      const done = await drive(card, 'done');
      for (const params of [{}, { production_confirmed: true }, { release_version: '4.2.0' }, { production_confirmed: false, release_version: '4.2.0' }]) {
        const refused = await refusal('board_card_transition', agent, { card: card.number, expected_revision: done.revision, lease: await lease(card), to: 'to_test', params });
        expect(refused.boardCode, JSON.stringify(params)).toBe('transition_not_allowed');
        expect(refused.fieldErrors?.every((error) => error.field.startsWith('params.') && error.next_step), JSON.stringify(params)).toBe(true);
      }
      const after = await get(card);
      expect([after.column, after.revision, after.evidence_state.release]).toEqual(['done', done.revision, null]);
      const released = await move(card, 'to_test', { params: { production_confirmed: true, release_version: '4.2.0', note: 'Rolled out at 09:00' } });
      expect(released.evidence_state.release).toMatchObject({ version: '4.2.0', basis: 'confirmed' });
      expect((await get(card)).evidence?.filter((row) => row.kind === 'release').map((row) => row.body_preview)).toEqual(['Rolled out at 09:00']);
    });

    it('lets a console user accept for themselves; an agent records an acceptance only with the actual feedback (AK 6, N6)', async () => {
      // Any console user allowed to accept, the owner or an admin included, accepts as the customer without a note.
      for (const actor of [participantActor, managerActor]) {
        const own = await report(`Accepted by ${actor.display}`);
        await drive(own, 'to_test');
        const accepted = await move(own, 'accepted', {}, actor);
        expect([accepted.column, accepted.evidence_state.acceptance?.basis], actor.display).toEqual(['accepted', 'customer']);
        expect((await get(own)).evidence?.find((row) => row.kind === 'acceptance'), actor.display).toMatchObject({ basis: 'customer', body_preview: '' });
      }

      const recorded = await report('Accepted on record');
      const inTest = await drive(recorded, 'to_test');
      const silent = await refusal('board_card_transition', agent, { card: recorded.number, expected_revision: inTest.revision, lease: await lease(recorded), to: 'accepted' });
      expect(silent.fieldErrors).toEqual([expect.objectContaining({ field: 'params.note', next_step: expect.stringContaining('Never invent') })]);
      const quote = 'Customer mail of 2026-12-14: "Looks good, please close it."';
      const done = await move(recorded, 'accepted', { params: { note: quote } });
      expect(done.evidence_state.acceptance).toMatchObject({ basis: 'recorded', body_preview: quote });
      const rows = (await get(recorded)).evidence!;
      const release = rows.find((row) => row.kind === 'release')!;
      expect(rows.filter((row) => row.kind === 'acceptance')).toEqual([expect.objectContaining({ basis: 'recorded', release_id: release.id, version: '4.2.0' })]);
    });

    it('returns work only with the feedback, saved together with the move as a new version (AK 6)', async () => {
      const card = await report('Returned');
      const inTest = await drive(card, 'to_test');
      const silent = await refusal('board_card_transition', participantActor, { card: card.number, expected_revision: inTest.revision, to: 'open' });
      expect(silent.fieldErrors?.map((error) => error.field)).toEqual(['params.feedback']);
      expect((await get(card, [])).revision).toBe(inTest.revision);
      const returned = await move(card, 'open', { params: { feedback: 'Saving still fails on the second try' } }, participantActor);
      expect([returned.column, returned.cycle, returned.revision]).toEqual(['open', 2, inTest.revision + 1]);
      const rows = (await get(card)).evidence!;
      expect(rows.find((row) => row.kind === 'test_return')).toMatchObject({ cycle: 1, current: false, body_preview: 'Saving still fails on the second try' });
      expect(returned.evidence_state).toMatchObject({ release: null, acceptance: null, verification: { ok: false } });
    });

    it('archives after a passed QA and returns with the finding after a failed one (AK 7)', async () => {
      const good = await report('QA passes');
      const inQa = await drive(good, 'qa');
      expect((await refusal('board_card_transition', agent, { card: good.number, expected_revision: inQa.revision, lease: await lease(good), to: 'archive' })).fieldErrors?.[0]).toMatchObject({ field: 'qa' });
      await evidence(good, { kind: 'qa', result: 'failed', body: 'Date format wrong' });
      expect((await refusal('board_card_transition', agent, { card: good.number, expected_revision: inQa.revision + 1, lease: await lease(good), to: 'archive' })).fieldErrors?.[0]?.message).toContain('"failed"');
      await evidence(good, { kind: 'qa', result: 'passed', body: 'Date format fixed in config' });
      const archived = await move(good, 'archive');
      leases.delete(good.id);
      expect([archived.archived, archived.archive_kind, archived.evidence_state.qa?.result]).toEqual([true, 'qa_passed', 'passed']);

      const bad = await report('QA fails');
      const failing = await drive(bad, 'qa');
      expect((await refusal('board_card_transition', agent, { card: bad.number, expected_revision: failing.revision, lease: await lease(bad), to: 'open' })).fieldErrors?.map((error) => error.field)).toEqual(['params.finding']);
      const back = await move(bad, 'open', { params: { finding: 'Umlauts break the PDF export' } });
      expect([back.column, back.cycle, back.evidence_state.qa]).toEqual(['open', 2, null]);
      const rows = (await get(bad)).evidence!;
      expect(rows.filter((row) => ['qa', 'qa_finding'].includes(row.kind)).map((row) => [row.kind, row.result, row.cycle])).toEqual([
        ['qa', 'failed', 1],
        ['qa_finding', null, 1],
      ]);
    });

    it('records QA only in the QA lane, by managers and agents', async () => {
      const card = await report('QA too early');
      const inTest = await drive(card, 'to_test');
      const early = await refusal('board_evidence_add', agent, { card: card.number, expected_revision: inTest.revision, lease: await lease(card), kind: 'qa', result: 'passed', body: 'x' });
      expect([early.boardCode, early.fieldErrors?.[0]?.next_step]).toEqual(['precondition_failed', expect.stringContaining('QA')]);
      const inQa = await report('QA by the customer');
      const ready = await drive(inQa, 'qa');
      const customer = await refusal('board_evidence_add', participantActor, { card: inQa.number, expected_revision: ready.revision, kind: 'qa', result: 'passed', body: 'Looks fine to me' });
      expect(customer.boardCode).toBe('forbidden');
      expect((await get(inQa, [])).revision).toBe(ready.revision);
    });

    it('lets a decision cite only a question of its own card', async () => {
      const card = await report('Decided');
      const other = await report('Elsewhere');
      const own = await seedQuestion(card.id);
      const foreign = await seedQuestion(other.id);
      const cite = async (questionId: string) => {
        const current = await get(card, []);
        return write<{ evidence: Evidence & { question_id: string | null } }>('board_evidence_add', agent, {
          card: card.number, expected_revision: current.revision, lease: await lease(card), kind: 'decision', body: 'Customer chose the short form', question_id: questionId,
        });
      };
      const current = await get(card, []);
      const refused = await refusal('board_evidence_add', agent, { card: card.number, expected_revision: current.revision, lease: await lease(card), kind: 'decision', body: 'x', question_id: foreign });
      expect([refused.boardCode, refused.ids]).toEqual(['not_found', [foreign]]);
      expect((await get(card, [])).revision).toBe(current.revision);
      expect((await cite(own)).evidence).toMatchObject({ kind: 'decision', question_id: own });
    });

    it('reopens from the archive keeping the history, and the new version needs its own evidence (AK 8)', async () => {
      const card = await report('Comes back');
      const archived = await drive(card, 'archive');
      expect(archived.archived).toBe(true);
      const restored = await move(archived, 'restore', { params: { reason: 'The fault is back' } });
      expect([restored.column, restored.cycle, restored.archived]).toEqual(['open', 2, false]);
      expect(restored.evidence_state).toMatchObject({ release: null, acceptance: null, qa: null, verification: { ok: false } });
      const history = (await get(card)).evidence!;
      for (const kind of ['release', 'acceptance', 'qa', 'verification']) expect(history.filter((row) => row.kind === kind).map((row) => row.current), kind).toEqual([false]);
      // Back in development, the old solution and verification confirm nothing.
      await move(card, 'in_progress');
      const done = await get(card, []);
      const refused = await refusal('board_card_transition', agent, { card: card.number, expected_revision: done.revision, lease: await lease(card), to: 'done' });
      expect(refused.fieldErrors?.map((error) => error.field)).toEqual(['solution', 'verification']);
    });
  });

  describe('archive (AK 9)', () => {
    it('discards with a reason, keeps the card searchable and readable, and restores it', async () => {
      const card = await report('Zebra crossing duplicate');
      const refused = await refusal('board_card_transition', agent, { card: card.number, expected_revision: 1, lease: await lease(card), to: 'archive' });
      expect(refused.fieldErrors?.map((error) => error.field)).toEqual(['params.reason']);
      const archived = await move(card, 'archive', { params: { reason: 'Duplicate of an older report' } });
      leases.delete(card.id);
      expect([archived.archived, archived.archive_kind]).toEqual([true, 'discarded']);
      const search = async (archivedOnly: boolean) =>
        ((await owner.service.read('board_cards_search', participantActor, { slug: project.slug, text: 'Zebra', archived: archivedOnly })) as { cards: { id: string }[] }).cards.map((row) => row.id);
      expect(await search(false)).toEqual([]);
      expect(await search(true)).toEqual([card.id]);
      expect((await get(card, ['evidence'], participantActor)).evidence?.map((row) => row.kind)).toEqual(['discard_reason']);
      const restored = await move(card, 'restore');
      expect([restored.archived, restored.column]).toEqual([false, 'open']);
    });
  });

  describe('test notes', () => {
    it('take feedback in the test lane without a lease, a revision or a move', async () => {
      const card = await report('Test note');
      const inTest = await drive(card, 'to_test');
      const note = await write<{ evidence: Evidence }>('board_evidence_add', participantActor, { card: card.number, kind: 'test_note', body: 'Works on desktop, not tried on the phone yet' });
      expect(note.evidence).toMatchObject({ kind: 'test_note', cycle: 1, release_id: expect.any(String), version: '4.2.0' });
      const after = await get(card, []);
      expect([after.column, after.revision]).toEqual(['to_test', inTest.revision]);
      expect((await refusal('board_evidence_add', agent, { card: card.number, kind: 'qa', result: 'passed', body: 'x', expected_revision: after.revision, lease: await lease(card) })).boardCode).toBe('precondition_failed');
    });
  });

  describe('corrections', () => {
    it('moves a card between active lanes with a reason, recording what the target needs', async () => {
      const card = await report('Misfiled');
      const noRelease = await refusal('board_card_transition', agent, { card: card.number, expected_revision: 1, lease: await lease(card), to: 'to_test', correction: true, params: { reason: 'Already live' } });
      expect(noRelease.fieldErrors?.map((error) => error.field)).toEqual(['params.production_confirmed', 'params.release_version']);
      const moved = await move(card, 'to_test', { correction: true, params: { reason: 'Already live', production_confirmed: true, release_version: '4.1.9' } });
      expect([moved.column, moved.evidence_state.release?.version]).toEqual(['to_test', '4.1.9']);
      expect((await get(card)).evidence?.map((row) => row.kind).sort()).toEqual(['correction_reason', 'release']);
      const back = await move(card, 'in_progress', { correction: true, params: { reason: 'Not live after all' } });
      expect([back.column, back.cycle]).toEqual(['in_progress', 1]);
      expect((await refusal('board_card_transition', agent, { card: card.number, expected_revision: back.revision, lease: await lease(card), to: 'archive', correction: true, params: { reason: 'x' } })).boardCode).toBe('transition_not_allowed');
    });

    it('offers managers a correction for every other active lane, and participants none (AK 14)', async () => {
      const card = await report('Drag targets');
      const actions = (await get(card, ['allowed_actions'], managerActor)).allowed_actions!;
      expect(actions.find((action) => action.to === 'in_progress')).toMatchObject({ rule: 'start', correction: false });
      expect(actions.find((action) => action.to === 'qa')).toMatchObject({ rule: 'correction', correction: true });
      expect(new Set(actions.map((action) => action.to)).size).toBe(actions.length);
      expect((await get(card, ['allowed_actions'], participantActor)).allowed_actions?.some((action) => action.correction)).toBe(false);
    });
  });

  describe('questions never move a card', () => {
    it('keeps the lane and the allowed moves while a question waits, and refuses Questions as a target', async () => {
      const card = await report('Asked about');
      const before = await get(card, ['allowed_actions']);
      // A pending question, staged directly: the question operations come with their own package.
      await seedQuestion(card.id);
      const asking = await get(card, ['allowed_actions']);
      expect([asking.asking, asking.column, asking.revision]).toEqual([true, 'open', before.revision]);
      expect(asking.allowed_actions).toEqual(before.allowed_actions);
      const refused = await refusal('board_card_transition', agent, { card: card.number, expected_revision: asking.revision, lease: await lease(card), to: 'questions' });
      expect([refused.boardCode, refused.fieldErrors?.[0]?.next_step]).toEqual(['validation_failed', expect.stringContaining('question_ask')]);
      // The card still moves by its own rules while asking.
      const discarded = await move(card, 'archive', { params: { reason: 'Answered elsewhere' } });
      leases.delete(card.id);
      expect(discarded.archived).toBe(true);
    });
  });
});
