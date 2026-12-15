/* eslint-disable @typescript-eslint/no-explicit-any -- board op results are loose JSON, read only in assertions */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { boardOwner, dropProject, managerActor, rid, seedProject, type BoardOwner } from '../../helpers/board-owner.js';
import { BoardError } from '../../../src/services/board/errors.js';
import { boardActorFromAdmin, type BoardActor } from '../../../src/services/board/principal.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { stageInsert } from '../../../src/services/board/model.js';
import { boardOp } from '../../../src/services/board/ops/registry.js';
import { stageQuestionAsk } from '../../../src/services/board/questions/ask.js';
import {
  registerQuestionResolutionHook,
  registerQuestionSubject,
  type QuestionChange,
  type QuestionResolution,
} from '../../../src/services/board/questions/blocking.js';
import { inboxCounts, needsYouQuestionCount } from '../../../src/services/board/questions/inbox.js';

const handle = await getTestDb();
const stamp = '2026-12-15T09:00:00.000Z';

async function seedAgent(raw: Database, name: string) {
  const id = randomUUID();
  await raw.insert(schema.agentBusAddresses).values({
    id,
    address: `q-${id.slice(0, 12)}`,
    launchName: name,
    hostId: 1,
    engine: 'claude',
    username: 'agent',
    cwd: '/work',
    cwdHash: createHash('sha256').update(id).digest('hex'),
    enabled: 1,
    lastSeenAt: stamp,
    createdAt: stamp,
    updatedAt: stamp,
  });
  const actor: BoardActor = Object.freeze({ principalId: `agent:${id}`, kind: 'agent', role: 'agent', channel: 'mcp', display: name });
  return { id, principal: actor.principalId, actor };
}

async function seedAdmin(raw: Database, accessLevel: string, name: string) {
  const tag = randomUUID().slice(0, 8);
  const [row] = await raw.insert(schema.adminUsers).values({
    name,
    username: `q-${tag}`,
    email: `q-${tag}@example.test`,
    passwordHash: 'x',
    accessLevel,
    active: 1,
    createdAt: stamp,
    updatedAt: stamp,
  });
  const id = Number(row.insertId);
  const identity = { id, name, accessLevel };
  return { id, principal: `admin:${id}`, actor: boardActorFromAdmin(identity), portal: boardActorFromAdmin(identity, 'portal') };
}

/** Hook calls by subject kind; `fail` makes the next plan_decision hook throw. */
const hookCalls: { kind: string; change: QuestionChange; outcome: string | null; resolution?: QuestionResolution; blocks: boolean }[] = [];
let failHook = false;
let labelBoardId: string | null = null;
registerQuestionSubject('plan_decision', (_ctx, subject) => {
  if (!subject.subjectId.startsWith('dec-'))
    throw new BoardError('validation_failed', 'No such plan decision.', { fieldErrors: [{ field: 'subject_id', reason: 'not_member', message: 'Unknown decision.' }] });
});
registerQuestionResolutionHook('plan_decision', (ctx, question, change, resolution) => {
  if (failHook) throw new Error('plan hook refused');
  hookCalls.push({ kind: 'plan_decision', change, outcome: question.outcome, resolution, blocks: false });
  // Prove the hook stages into the answering command: a row that commits or rolls back with it.
  // `answered` may fire twice for one question, so each call gets its own label.
  if (labelBoardId)
    stageInsert(ctx, 'boardLabels', {
      id: randomUUID(),
      boardId: labelBoardId,
      kind: 'label',
      name: `hook-${question.id.slice(0, 8)}-${change}-${hookCalls.length}`,
      color: null,
      position: 0,
      archivedAt: null,
      createdAt: stamp,
    });
});
registerQuestionResolutionHook('card', (_ctx, question, change, resolution) => {
  hookCalls.push({ kind: 'card', change, outcome: question.outcome, resolution, blocks: false });
});

describe.skipIf(!handle)('board questions', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let other: { id: number; slug: string };
  let asker: Awaited<ReturnType<typeof seedAgent>>, peer: Awaited<ReturnType<typeof seedAgent>>, third: Awaited<ReturnType<typeof seedAgent>>;
  let operator: Awaited<ReturnType<typeof seedAdmin>>, trusted: Awaited<ReturnType<typeof seedAdmin>>, viewer: Awaited<ReturnType<typeof seedAdmin>>;
  const seeded = { addresses: [] as string[], admins: [] as number[] };

  const write = async (name: string, actor: BoardActor, input: Record<string, unknown>) =>
    (await owner.service.write(name, actor, { request_id: rid(), ...input })).result as any;
  const read = (name: string, actor: BoardActor, input: Record<string, unknown> = {}) => owner.service.read(name, actor, input) as Promise<any>;
  const refusal = async (promise: Promise<unknown>): Promise<BoardError> => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof BoardError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };
  const state = () => owner.runtime.state.snapshot();
  const tick = () => owner.clock.advance(1000);
  const ask = (actor: BoardActor, input: Record<string, unknown>) => write('question_ask', actor, { slug: project.slug, ...input });
  const reply = (actor: BoardActor, questionId: string, input: Record<string, unknown> = {}) =>
    write('question_reply', actor, { question_id: questionId, ...input });
  const thread = async (actor: BoardActor, questionId: string) => (await read('questions_list', actor, { question_id: questionId })).questions[0];
  const status = (view: any, principal: string) => view.recipients.find((recipient: any) => recipient.id === principal)?.status;
  const counts = async (actor: BoardActor) => (await read('inbox_get', actor)).counts;
  const card = async (title: string, column?: string) =>
    (await write('board_card_create', asker.actor, { slug: project.slug, title, ...(column ? { column } : {}) })) as { id: string; number: number; revision: number };
  const cardRow = (id: string) => state().table('boardCards').get(id)!;
  const events = async (action: string) =>
    handle!.db
      .select()
      .from(schema.coordProjectEvents)
      .where(and(eq(schema.coordProjectEvents.projectId, project.id), eq(schema.coordProjectEvents.action, action)));

  beforeAll(async () => {
    const raw = handle!.db;
    project = await seedProject(raw);
    other = await seedProject(raw);
    asker = await seedAgent(raw, 'Asker');
    peer = await seedAgent(raw, 'Peer');
    third = await seedAgent(raw, 'Third');
    operator = await seedAdmin(raw, 'admin', 'Operator');
    trusted = await seedAdmin(raw, 'trusted_user', 'Trusted');
    viewer = await seedAdmin(raw, 'viewer', 'Viewer');
    seeded.addresses.push(asker.id, peer.id, third.id);
    seeded.admins.push(operator.id, trusted.id, viewer.id);
    owner = await boardOwner(raw);
    for (const target of [project, other]) await owner.service.write('board_create', managerActor, { request_id: rid(), slug: target.slug });
    labelBoardId = state().table('boardBoards').by('projectId', project.id)[0]!.id;
  });
  afterAll(async () => {
    owner?.close();
    const raw = handle!.db;
    for (const target of [project, other].filter(Boolean)) {
      const questions = await raw.select({ id: schema.boardQuestions.id }).from(schema.boardQuestions).where(eq(schema.boardQuestions.projectId, target.id));
      const ids = questions.map((row) => row.id);
      if (ids.length) {
        const messages = await raw
          .select({ id: schema.boardQuestionMessages.id })
          .from(schema.boardQuestionMessages)
          .where(inArray(schema.boardQuestionMessages.questionId, ids));
        const messageIds = messages.map((row) => row.id);
        if (messageIds.length) {
          await raw.delete(schema.boardMessageReads).where(inArray(schema.boardMessageReads.messageId, messageIds));
          await raw.delete(schema.boardAnswerHandling).where(inArray(schema.boardAnswerHandling.messageId, messageIds));
        }
        await raw.delete(schema.boardQuestionMessages).where(inArray(schema.boardQuestionMessages.questionId, ids));
        await raw.delete(schema.boardQuestionRecipients).where(inArray(schema.boardQuestionRecipients.questionId, ids));
        await raw.delete(schema.boardQuestions).where(inArray(schema.boardQuestions.id, ids));
      }
      await dropProject(raw, target.id);
    }
    if (seeded.addresses.length) await raw.delete(schema.agentBusAddresses).where(inArray(schema.agentBusAddresses.id, seeded.addresses));
    if (seeded.admins.length) await raw.delete(schema.adminUsers).where(inArray(schema.adminUsers.id, seeded.admins));
  });
  beforeEach(() => {
    hookCalls.length = 0;
    failHook = false;
  });

  describe('asking', () => {
    it('addresses each recipient once; only they see it waiting, and the card enters the Questions lane', async () => {
      const subject = await card('Several recipients');
      const before = await counts(third.actor);
      const question = await ask(asker.actor, { card: subject.number, body: 'When does it happen?', recipient_ids: [peer.principal, trusted.principal, peer.principal] });
      expect(question.recipients.map((recipient: any) => recipient.id).sort()).toEqual([peer.principal, trusted.principal].sort());
      expect(question).toMatchObject({ subject: { kind: 'card', id: subject.id }, card_number: subject.number, state: 'open', blocking: true });
      for (const recipient of [peer, trusted]) {
        const box = await read('inbox_get', recipient.actor);
        expect(box.open_for_me.filter((entry: any) => entry.question.id === question.id)).toHaveLength(1);
        expect(box.open_for_me.find((entry: any) => entry.question.id === question.id).card).toMatchObject({ number: subject.number });
      }
      expect(await counts(third.actor)).toEqual(before);
      const [detail] = (await read('board_cards_get', third.actor, { slug: project.slug, cards: [subject.number] })).cards;
      expect(detail).toMatchObject({ asking: true, waiting_for: [peer.principal, trusted.principal].sort() });
      const lane = await read('board_cards_search', third.actor, { slug: project.slug, asking: true });
      expect(lane.cards.map((entry: any) => entry.id)).toContain(subject.id);
    });

    it('refuses unknown, non-participating and self recipients', async () => {
      const subject = await card('Wrong recipients');
      const unknown = await refusal(ask(asker.actor, { card: subject.number, body: '?', recipient_ids: [`agent:${randomUUID()}`] }));
      expect(unknown.boardCode).toBe('validation_failed');
      expect(unknown.fieldErrors?.[0]).toMatchObject({ field: 'recipient_ids.0', reason: 'not_member' });
      const reader = await refusal(ask(asker.actor, { card: subject.number, body: '?', recipient_ids: [peer.principal, viewer.principal] }));
      expect(reader.fieldErrors?.[0]).toMatchObject({ field: 'recipient_ids.1', reason: 'not_member' });
      const self = await refusal(ask(asker.actor, { card: subject.number, body: '?', recipient_ids: [asker.principal] }));
      expect(self.boardCode).toBe('validation_failed');
    });

    it('validates choices, the recommendation and the batch fields before writing', async () => {
      const base = { body: 'Pick', recipient_ids: [trusted.principal], kind: 'decision' };
      const choices = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
      expect((await refusal(ask(asker.actor, { ...base, answer_mode: 'choice' }))).fieldErrors?.[0]?.field).toBe('choices');
      expect((await refusal(ask(asker.actor, { ...base, choices, recommended_choice_id: 'z' }))).fieldErrors?.[0]?.field).toBe('recommended_choice_id');
      expect((await refusal(ask(asker.actor, { ...base, choices: [...choices, { id: 'a', label: 'Again' }] }))).fieldErrors?.[0]?.field).toBe('choices.2.id');
      expect((await refusal(ask(asker.actor, { ...base, choices, recommended_reason: 'Because' }))).fieldErrors?.[0]?.field).toBe('recommended_reason');
      expect((await refusal(ask(asker.actor, { ...base, choices, batch_title: 'Group' }))).fieldErrors?.[0]?.field).toBe('batch_title');
      expect((await refusal(ask(asker.actor, { ...base, choices, batch_key: 'has spaces' }))).fieldErrors?.[0]?.field).toBe('batch_key');
      expect((await refusal(ask(asker.actor, { ...base, choices, recommended_choice_id: 'a', recommended_reason: 'x'.repeat(1001) }))).fieldErrors?.[0]?.reason).toBe('max');
    });
  });

  describe('answering', () => {
    it('changes only the answering recipient; reading changes nothing', async () => {
      const subject = await card('Two recipients');
      const question = await ask(asker.actor, { card: subject.number, body: 'Which device?', recipient_ids: [peer.principal, trusted.principal] });
      const before = await counts(peer.actor);
      await read('questions_list', peer.actor, { question_id: question.id });
      await read('board_cards_get', peer.actor, { slug: project.slug, cards: [subject.number], include: ['questions'] });
      await read('inbox_get', peer.actor, { include_done: true });
      expect(await counts(peer.actor)).toEqual(before);
      tick();
      const answer = await reply(peer.actor, question.id, { body: 'A phone' });
      expect(answer).toMatchObject({ kind: 'answer', recipient_status: 'answered', settled: false });
      const view = await thread(asker.actor, question.id);
      expect([status(view, peer.principal), status(view, trusted.principal), view.state]).toEqual(['answered', 'pending', 'open']);
      expect((await counts(peer.actor)).open_for_me).toBe(before.open_for_me - 1);
      expect((await read('inbox_get', trusted.actor)).open_for_me.some((entry: any) => entry.question.id === question.id)).toBe(true);
      expect(cardRow(subject.id).revision).toBe(subject.revision);
      expect((await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards[0].asking).toBe(true);
      tick();
      await reply(trusted.actor, question.id, { body: 'A tablet' });
      const settled = await thread(asker.actor, question.id);
      expect(settled).toMatchObject({ state: 'open', blocking: false, all_answered: true, outcome: { kind: 'answered', by_id: trusted.principal } });
      expect((await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards[0]).toMatchObject({
        asking: false,
        column: 'backlog',
        revision: subject.revision,
      });
      expect(hookCalls.filter((call) => call.kind === 'card').map((call) => call.change)).toEqual(['answered']);
    });

    it('a post by a non-recipient satisfies nobody, and needs the right to write in the thread', async () => {
      const subject = await card('Non-recipient', 'coding');
      const question = await ask(asker.actor, { card: subject.number, body: 'Screenshot possible?', recipient_ids: [trusted.principal] });
      const post = await reply(third.actor, question.id, { body: 'Please with the URL' });
      expect(post).toMatchObject({ kind: 'reply', recipient_status: null });
      expect(status(await thread(asker.actor, question.id), trusted.principal)).toBe('pending');
      const outsider = await seedAdmin(handle!.db, 'trusted_user', 'Outsider');
      seeded.admins.push(outsider.id);
      const forbidden = await refusal(reply(outsider.actor, question.id, { body: 'Me too' }));
      expect(forbidden.boardCode).toBe('forbidden');
      expect((await refusal(reply(third.actor, question.id, { choice_id: 'a' }))).boardCode).toBe('validation_failed');
      // The recipient answers in a lane where they could not comment: answers are always allowed.
      expect((await reply(trusted.actor, question.id, { body: 'Here it is' })).kind).toBe('answer');
      expect(cardRow(subject.id).revision).toBe(subject.revision);
    });

    it('a question on an archived card can still be answered; the card is in no lane', async () => {
      const subject = await card('Archive with an open question');
      const question = await ask(asker.actor, { card: subject.number, body: 'Still open', recipient_ids: [peer.principal] });
      const { lease_id, generation } = await write('board_claim_acquire', asker.actor, { slug: project.slug, card: subject.number });
      await write('board_card_transition', asker.actor, {
        slug: project.slug,
        card: subject.number,
        expected_revision: subject.revision,
        lease: { lease_id, generation },
        to: 'archive',
        params: { reason: 'Parked' },
      });
      const entry = (await read('inbox_get', peer.actor)).open_for_me.find((item: any) => item.question.id === question.id);
      expect(entry.card).toMatchObject({ number: subject.number, archived: true });
      expect((await reply(peer.actor, question.id, { body: 'Answered in the archive' })).kind).toBe('answer');
      expect((await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards[0]).toMatchObject({ archived: true, asking: false });
      expect((await refusal(ask(asker.actor, { card: subject.number, body: 'New one?', recipient_ids: [peer.principal] }))).boardCode).toBe('forbidden');
    });

    it('replays an answer with the same request id and no second message', async () => {
      const question = await ask(asker.actor, { body: 'Project question', recipient_ids: [peer.principal] });
      const input = { request_id: rid(), question_id: question.id, body: 'Once' };
      const first = await owner.service.write('question_reply', peer.actor, input);
      const second = await owner.service.write('question_reply', peer.actor, input);
      expect([first.replayed, second.replayed]).toEqual([false, true]);
      expect(second.result).toEqual(first.result);
      expect(state().table('boardQuestionMessages').by('questionId', question.id).filter((message) => message.kind === 'answer')).toHaveLength(1);
      expect(question.subject).toEqual({ kind: 'project', id: String(project.id) });
    });
  });

  describe('closing and following up', () => {
    it('close ends what is pending without crediting an answer, and moves no card', async () => {
      const subject = await card('Close it');
      const question = await ask(asker.actor, { card: subject.number, body: '?', recipient_ids: [peer.principal, trusted.principal] });
      await reply(peer.actor, question.id, { body: 'A' });
      const closed = await write('question_close', asker.actor, { question_id: question.id, note: 'Settled by phone' });
      expect(closed.question).toMatchObject({ state: 'closed', outcome: { kind: 'closed', note: 'Settled by phone' }, pending_ids: [] });
      expect([status(closed.question, peer.principal), status(closed.question, trusted.principal)]).toEqual(['answered', 'closed']);
      expect((await read('inbox_get', trusted.actor)).open_for_me.some((entry: any) => entry.question.id === question.id)).toBe(false);
      expect(hookCalls.map((call) => [call.kind, call.change])).toEqual([['card', 'closed']]);
      expect((await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards[0]).toMatchObject({
        column: 'backlog',
        revision: subject.revision,
        asking: false,
      });
      expect((await refusal(write('question_close', asker.actor, { question_id: question.id }))).boardCode).toBe('precondition_failed');
      expect((await refusal(reply(peer.actor, question.id, { body: 'Late' }))).boardCode).toBe('precondition_failed');
    });

    it('a follow-up re-pends only the named recipients and reopens a closed question', async () => {
      const question = await ask(asker.actor, { body: 'Can you confirm?', recipient_ids: [peer.principal, third.principal] });
      await reply(peer.actor, question.id, { body: 'Yes' });
      await reply(third.actor, question.id, { body: 'Me too' });
      await write('question_close', asker.actor, { question_id: question.id });
      const before = await counts(third.actor);
      const followed = await write('question_followup', asker.actor, { question_id: question.id, body: 'On Android too?', recipient_ids: [peer.principal] });
      expect(followed.question).toMatchObject({ state: 'open', outcome: null, pending_ids: [peer.principal] });
      expect(followed.question.recipients.find((recipient: any) => recipient.id === peer.principal)).toMatchObject({ status: 'pending', round: 2 });
      expect(status(followed.question, third.principal)).toBe('answered');
      expect(await counts(third.actor)).toEqual(before);
      expect((await refusal(write('question_followup', trusted.actor, { question_id: question.id, body: 'x', recipient_ids: [third.principal] }))).boardCode).toBe(
        'forbidden',
      );
    });
  });

  describe('decisions', () => {
    const choices = [
      { id: 'a', label: 'Option A' },
      { id: 'b', label: 'Option B' },
    ];

    it('a decision question with choices is answered by choice and records the outcome', async () => {
      const question = await ask(asker.actor, {
        body: 'Which option?',
        recipient_ids: [trusted.principal],
        kind: 'decision',
        answer_mode: 'choice',
        choices,
        recommended_choice_id: 'a',
        recommended_reason: 'Cheaper',
      });
      expect(question).toMatchObject({ kind: 'decision', answer_mode: 'choice', choices, recommended: { choice_id: 'a', reason: 'Cheaper' } });
      expect((await refusal(reply(trusted.actor, question.id, { body: 'Just text' }))).fieldErrors?.[0]?.field).toBe('choice_id');
      expect((await refusal(reply(trusted.actor, question.id, { choice_id: 'z' }))).fieldErrors?.[0]?.field).toBe('choice_id');
      const answer = await reply(trusted.actor, question.id, { choice_id: 'b', body: 'B is safer' });
      expect(answer.question.outcome).toEqual({ kind: 'answered', choice_id: 'b', note: 'B is safer', by_id: trusted.principal });
      const view = await thread(asker.actor, question.id);
      expect(view.messages.find((message: any) => message.kind === 'answer')).toMatchObject({ choice_id: 'b', author_id: trusted.principal, via: 'console' });
    });

    it('the agent decides itself with a rationale: outcome decided, and only the author may decide', async () => {
      const question = await ask(asker.actor, { body: 'A or B?', recipient_ids: [trusted.principal], kind: 'decision', choices });
      const decision = { choice_id: 'a', text: 'Going with A', rationale: 'Standing instruction: decide without asking.' };
      expect((await refusal(write('question_close', peer.actor, { question_id: question.id, decision }))).boardCode).toBe('forbidden');
      expect((await refusal(write('question_close', asker.actor, { question_id: question.id, decision: { ...decision, rationale: '' } }))).fieldErrors?.[0]?.field).toBe(
        'decision.rationale',
      );
      const closed = await write('question_close', asker.actor, { question_id: question.id, decision });
      expect(closed.question).toMatchObject({
        state: 'closed',
        outcome: { kind: 'decided', choice_id: 'a', note: 'Going with A', by_id: asker.principal },
        recipients: [{ id: trusted.principal, status: 'closed' }],
      });
      const close = (await thread(asker.actor, question.id)).messages.find((message: any) => message.kind === 'close');
      expect(close.body).toContain('Rationale: Standing instruction');
      const [event] = await events('question.closed').then((rows) => rows.filter((row) => (row.payloadJson as any).question_id === question.id));
      expect((event!.payloadJson as any).decision).toEqual(decision);
      expect((await refusal(write('question_followup', asker.actor, { question_id: question.id, body: 'Again?', recipient_ids: [trusted.principal] }))).boardCode).toBe(
        'precondition_failed',
      );
    });
  });

  describe('card #2 hooks', () => {
    const askPlan = (decisionId: string, extra: Record<string, unknown> = {}) =>
      ask(asker.actor, {
        subject_kind: 'plan_decision',
        subject_id: decisionId,
        body: 'Approve the migration?',
        recipient_ids: [trusted.principal],
        kind: 'decision',
        choices: [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
        ],
        recommended_choice_id: 'yes',
        ...extra,
      });
    const labels = () => state().table('boardLabels').by('boardId', labelBoardId!).map((label) => label.name);

    it('plan subjects need a registered validator, which may refuse', async () => {
      expect((await refusal(ask(asker.actor, { subject_kind: 'plan_step', subject_id: 's1', body: '?', recipient_ids: [trusted.principal] }))).fieldErrors?.[0]).toMatchObject({
        field: 'subject_kind',
      });
      expect((await refusal(askPlan('unknown'))).fieldErrors?.[0]).toMatchObject({ field: 'subject_id', reason: 'not_member' });
      const question = await askPlan(`dec-${randomUUID().slice(0, 8)}`);
      expect(question).toMatchObject({ subject: { kind: 'plan_decision' }, card_id: null, board_id: labelBoardId });
    });

    it('runs the hook inside the reply command; a failing hook rolls the reply back', async () => {
      const question = await askPlan(`dec-${randomUUID().slice(0, 8)}`);
      const head = () => state().table('coordProjects').get(project.id)!.latestEventSeq;
      const seq = head();
      const requestId = rid();
      failHook = true;
      await expect(
        owner.service.write('question_reply', trusted.actor, { request_id: requestId, question_id: question.id, choice_id: 'no' }),
      ).rejects.toThrow('plan hook refused');
      expect(state().table('boardQuestionRecipients').get([question.id, trusted.principal])!.status).toBe('pending');
      expect(state().table('boardQuestions').get(question.id)).toMatchObject({ outcome: null, revision: 1 });
      expect(state().table('boardQuestionMessages').by('questionId', question.id).filter((message) => message.kind === 'answer')).toHaveLength(0);
      const stored = await handle!.db
        .select()
        .from(schema.boardQuestionMessages)
        .where(and(eq(schema.boardQuestionMessages.questionId, question.id), eq(schema.boardQuestionMessages.kind, 'answer')));
      expect(stored).toHaveLength(0);
      expect(head()).toBe(seq);
      failHook = false;
      const done = await owner.service.write('question_reply', trusted.actor, { request_id: requestId, question_id: question.id, choice_id: 'no' });
      expect(done.replayed).toBe(false);
      expect(hookCalls).toEqual([
        expect.objectContaining({
          kind: 'plan_decision',
          change: 'answered',
          outcome: 'answered',
          resolution: expect.objectContaining({ choiceId: 'no', byId: trusted.principal, path: 'console' }),
        }),
      ]);
      expect(labels()).toContain(`hook-${question.id.slice(0, 8)}-answered-1`);
    });

    it('a decision point recorded after the answer blocks again; deciding it keeps the operator\'s choice', async () => {
      const question = await askPlan(`dec-${randomUUID().slice(0, 8)}`);
      tick();
      const { message_id } = await reply(trusted.actor, question.id, { choice_id: 'no', body: 'Not yet' });
      expect(hookCalls.map((call) => [call.change, call.resolution?.choiceId])).toEqual([['answered', 'no']]);
      const point = { id: 'window', summary: 'Which maintenance window?', status: 'needs_author_decision', assignee_id: operator.principal };
      await write('inbox_record_handling', asker.actor, { message_id, expected_message_revision: 1, expected_handling_revision: 0, points: [point] });
      expect(await thread(asker.actor, question.id)).toMatchObject({ blocking: true, outcome: { kind: 'answered', choice_id: 'no' } });
      expect(hookCalls).toHaveLength(1);
      await write('inbox_answer_decision', operator.actor, { message_id, point_id: 'window', answer: 'Sunday night', expected_message_revision: 1, expected_handling_revision: 1 });
      expect(state().table('boardQuestions').get(question.id)).toMatchObject({
        outcome: 'answered',
        outcomeChoiceId: 'no',
        outcomeNote: 'Sunday night',
        outcomeById: operator.principal,
      });
      expect(hookCalls.map((call) => [call.change, call.outcome, call.resolution?.choiceId, call.resolution?.text])).toEqual([
        ['answered', 'answered', 'no', 'Not yet'],
        ['answered', 'answered', 'no', 'Sunday night'],
      ]);
    });

    it('a group answer runs each hook with the accepted recommendation; one failing hook rolls back the whole group', async () => {
      const batch = `plan-${randomUUID().slice(0, 6)}:B`;
      const first = await askPlan(`dec-${randomUUID().slice(0, 8)}`, { batch_key: batch, batch_title: 'B. Rollout' });
      tick();
      const second = await askPlan(`dec-${randomUUID().slice(0, 8)}`, { batch_key: batch, batch_title: 'B. Rollout' });
      failHook = true;
      await expect(write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch })).rejects.toThrow('plan hook refused');
      for (const id of [first.id, second.id]) expect(state().table('boardQuestionRecipients').get([id, trusted.principal])!.status).toBe('pending');
      failHook = false;
      const group = await write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch });
      expect(group.answered.map((entry: any) => entry.question_id)).toEqual([first.id, second.id]);
      expect(hookCalls.map((call) => call.resolution)).toEqual([
        expect.objectContaining({ choiceId: 'yes', path: 'portal', acceptedRecommendation: true, byId: trusted.principal }),
        expect.objectContaining({ choiceId: 'yes', path: 'portal', acceptedRecommendation: true, byId: trusted.principal }),
      ]);
    });

    it('passes the rationale of a decision to the hook', async () => {
      const question = await askPlan(`dec-${randomUUID().slice(0, 8)}`);
      await write('question_close', asker.actor, { question_id: question.id, decision: { choice_id: 'yes', text: 'Approved', rationale: 'Tested on staging' } });
      expect(hookCalls).toEqual([
        expect.objectContaining({ change: 'decided', outcome: 'decided', resolution: expect.objectContaining({ choiceId: 'yes', text: 'Approved', rationale: 'Tested on staging' }) }),
      ]);
    });

    it('stageQuestionAsk asks inside the caller\'s command: both commit, or neither', async () => {
      const decisionId = `dec-${randomUUID().slice(0, 8)}`;
      const marker = `own-${decisionId}`;
      const run = (fail: boolean) =>
        mutateOwnerState(owner.runtime, {
          kind: 'test.plan_decision_ask',
          payload: { decisionId, fail },
          id: rid(),
          principal: asker.principal,
          prepare(ctx) {
            stageInsert(ctx, 'boardLabels', { id: randomUUID(), boardId: labelBoardId!, kind: 'label', name: marker + (fail ? '-x' : ''), color: null, position: 0, archivedAt: null, createdAt: stamp });
            const asked = stageQuestionAsk(ctx, {
              actor: asker.actor,
              projectId: project.id,
              subjectKind: 'plan_decision',
              subjectId: decisionId,
              body: 'Ship it?',
              recipientIds: [trusted.principal],
              kind: 'decision',
              answerMode: 'choice_or_text',
              choices: [{ id: 'ship', label: 'Ship' }],
              recommendedChoiceId: 'ship',
              recommendedReason: 'All checks green',
              batchKey: 'plan-1:A',
              batchTitle: 'A. Release',
              nowMs: owner.clock.now(),
            });
            if (fail) throw new Error('plan refused after asking');
            return asked as never;
          },
        });
      await expect(run(true)).rejects.toThrow('plan refused after asking');
      expect(labels()).not.toContain(`${marker}-x`);
      expect(state().table('boardQuestions').by('subjectId', decisionId)).toHaveLength(0);
      const asked = (await run(false)) as unknown as { question_id: string; revision: number };
      expect(asked.revision).toBe(1);
      expect(labels()).toContain(marker);
      expect(state().table('boardQuestions').get(asked.question_id)).toMatchObject({
        subjectKind: 'plan_decision',
        subjectId: decisionId,
        recommendedChoiceId: 'ship',
        recommendedReason: 'All checks green',
        batchKey: 'plan-1:A',
        batchTitle: 'A. Release',
        authorId: asker.principal,
      });
      expect((await read('inbox_get', trusted.actor)).open_for_me.some((entry: any) => entry.question.id === asked.question_id)).toBe(true);
    });
  });

  describe('portal answers and groups', () => {
    const decision = (batch: string, title: string, recommended: string | null) => ({
      body: title,
      recipient_ids: [trusted.principal],
      kind: 'decision',
      choices: [
        { id: 'keep', label: 'Keep' },
        { id: 'drop', label: 'Drop' },
      ],
      ...(recommended ? { recommended_choice_id: recommended, recommended_reason: 'Fits the plan' } : {}),
      batch_key: batch,
      batch_title: 'A. Security',
    });

    it('answers a group with its recommendations, each as its own answer, recording the portal path', async () => {
      const batch = `audit-${randomUUID().slice(0, 6)}:A`;
      // Answered oldest first: the clock moves between the asks.
      const first = await ask(asker.actor, decision(batch, 'Rotate keys?', 'keep'));
      tick();
      const second = await ask(asker.actor, decision(batch, 'Drop TLS 1.1?', 'drop'));
      tick();
      const bare = await ask(asker.actor, decision(batch, 'Rename the bucket?', null));
      const elsewhere = await ask(asker.actor, decision(`${batch}B`, 'Other group', 'keep'));
      const stale = await refusal(
        write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch, expected_revisions: { [first.id]: 9 } }),
      );
      expect(stale.boardCode).toBe('version_conflict');
      expect(state().table('boardQuestionRecipients').get([first.id, trusted.principal])!.status).toBe('pending');
      const group = await write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch });
      expect(group.answered.map((entry: any) => [entry.question_id, entry.choice_id])).toEqual([
        [first.id, 'keep'],
        [second.id, 'drop'],
      ]);
      expect(group.skipped).toEqual([{ question_id: bare.id, reason: 'no_recommendation' }]);
      for (const id of [first.id, second.id]) {
        const view = await thread(asker.actor, id);
        expect(view.recipients[0]).toMatchObject({ id: trusted.principal, status: 'answered', answered_via: 'portal' });
        expect(view.outcome).toMatchObject({ kind: 'answered', by_id: trusted.principal });
        expect(view.messages.find((message: any) => message.kind === 'answer')).toMatchObject({ author_id: trusted.principal, via: 'portal' });
      }
      const answered = (await events('question.answered')).map((row) => row.payloadJson as any).filter((data) => [first.id, second.id].includes(data.question_id));
      expect(answered).toHaveLength(2);
      for (const data of answered) expect(data).toMatchObject({ path: 'portal', channel: 'portal', accepted_recommendation: true });
      expect(status(await thread(asker.actor, elsewhere.id), trusted.principal)).toBe('pending');
      const again = await refusal(write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch }));
      expect(again.boardCode).toBe('precondition_failed');
      expect(again.details?.skipped).toEqual(
        expect.arrayContaining([
          { question_id: first.id, reason: 'already_answered' },
          { question_id: bare.id, reason: 'no_recommendation' },
        ]),
      );
      // The one without a recommendation is answered on its own, through the portal too.
      const single = await reply(trusted.portal, bare.id, { choice_id: 'drop' });
      expect(single.question.recipients[0]).toMatchObject({ status: 'answered', answered_via: 'portal' });
      // The console inbox writes the same rows.
      const viaConsole = await reply(trusted.actor, elsewhere.id, { choice_id: 'keep', expected_revision: elsewhere.revision });
      expect(viaConsole.question.recipients[0]).toMatchObject({ status: 'answered', answered_via: 'console' });
    });

    it('a group answer skips questions not waiting for the caller and refuses foreign question ids', async () => {
      const batch = `audit-${randomUUID().slice(0, 6)}:C`;
      const mine = await ask(asker.actor, decision(batch, 'Mine', 'keep'));
      const theirs = await ask(asker.actor, { ...decision(batch, 'Theirs', 'keep'), recipient_ids: [peer.principal] });
      const foreign = await refusal(write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch, question_ids: [randomUUID()] }));
      expect(foreign.boardCode).toBe('validation_failed');
      const group = await write('question_answer_group', trusted.portal, { slug: project.slug, batch_key: batch });
      expect(group.answered.map((entry: any) => entry.question_id)).toEqual([mine.id]);
      expect(group.skipped).toEqual([{ question_id: theirs.id, reason: 'not_addressed_to_you' }]);
    });
  });

  describe('answer handling', () => {
    const answered = async (title: string) => {
      const subject = await card(title);
      const question = await ask(asker.actor, { card: subject.number, body: 'What should be built?', recipient_ids: [trusted.principal] });
      tick();
      const { message_id } = await reply(trusted.actor, question.id, { body: 'Two points' });
      return { subject, question, message_id };
    };
    const handling = (message_id: string, revision: number, points: unknown[], messageRevision = 1) => ({
      message_id,
      expected_message_revision: messageRevision,
      expected_handling_revision: revision,
      points,
    });
    const resolved = { id: 'work', summary: 'Implemented', status: 'resolved' };
    const ongoing = { id: 'work', summary: 'Started', status: 'in_progress' };
    const isNew = async (questionId: string, messageId: string) =>
      (await read('inbox_get', asker.actor)).new_answers.some((entry: any) => entry.question.id === questionId && entry.unread_message_ids.includes(messageId));

    it('keeps an answer new while in progress, hides it once resolved, and refuses stale revisions', async () => {
      const { question, message_id } = await answered('Handling basics');
      expect(await isNew(question.id, message_id)).toBe(true);
      const request = { request_id: rid(), ...handling(message_id, 0, [ongoing]) };
      expect((await refusal(owner.service.write('inbox_record_handling', trusted.actor, request))).boardCode).toBe('forbidden');
      await owner.service.write('inbox_record_handling', asker.actor, request);
      expect((await owner.service.write('inbox_record_handling', asker.actor, request)).replayed).toBe(true);
      expect(await isNew(question.id, message_id)).toBe(true);
      expect((await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 0, [resolved])))).boardCode).toBe('version_conflict');
      await write('inbox_record_handling', asker.actor, handling(message_id, 1, [resolved]));
      expect(await isNew(question.id, message_id)).toBe(false);
      const message = (await thread(asker.actor, question.id)).messages.find((entry: any) => entry.id === message_id);
      expect(message).toMatchObject({ unread_for_me: true, handling: { revision: 2, points: [resolved] } });
    });

    it('a decision point blocks until its assignee decides; it cannot be replaced; waiting needs a later follow-up', async () => {
      const { subject, question, message_id } = await answered('Handling decisions');
      expect((await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards[0].asking).toBe(false);
      tick();
      const followed = await write('question_followup', asker.actor, { question_id: question.id, body: 'Please confirm the value', recipient_ids: [peer.principal] });
      const followupId = (await thread(asker.actor, question.id)).messages.find((message: any) => message.kind === 'followup').id;
      expect(followed.question.pending_ids).toEqual([peer.principal]);
      const waiting = { id: 'peer', summary: 'Asked the peer', status: 'waiting_on_other', followup_message_id: followupId };
      const point = { id: 'choice', summary: 'Which option do we ship?', status: 'needs_author_decision', assignee_id: trusted.principal };
      const badWait = await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 0, [{ ...waiting, followup_message_id: message_id }])));
      expect(badWait.fieldErrors?.[0]).toMatchObject({ field: 'points.0', reason: 'invalid_point' });
      const badAssignee = await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 0, [{ ...point, assignee_id: peer.principal }])));
      expect(badAssignee.fieldErrors?.[0]).toMatchObject({ field: 'points.0', reason: 'invalid_point' });
      await reply(peer.actor, question.id, { body: 'Confirmed' });
      const before = await counts(trusted.actor);
      await write('inbox_record_handling', asker.actor, handling(message_id, 0, [resolved, waiting, point]));
      const after = await counts(trusted.actor);
      expect(after).toMatchObject({ decisions_for_me: before.decisions_for_me + 1, waiting_for_you: before.waiting_for_you + 1 });
      const box = await read('inbox_get', trusted.actor);
      expect(box.decisions_for_me.find((entry: any) => entry.message_id === message_id)).toMatchObject({ point: { id: 'choice' }, handling_revision: 1 });
      // Everyone answered, yet the open decision keeps the card in the Questions lane.
      const [detail] = (await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards;
      expect(detail).toMatchObject({ asking: true, waiting_for: [trusted.principal] });
      expect((await thread(asker.actor, question.id))).toMatchObject({ blocking: true, waiting_for: [trusted.principal] });
      // Correcting the answer would drop the open decision, so it waits for the decision.
      expect((await refusal(write('question_message_edit', trusted.actor, { message_id, body: 'Changed my mind', expected_revision: 1 }))).boardCode).toBe(
        'precondition_failed',
      );
      const dropped = await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 1, [resolved, waiting])));
      expect(dropped.boardCode).toBe('precondition_failed');
      const renamed = await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 1, [resolved, waiting, { ...point, summary: 'Changed' }])));
      expect(renamed.boardCode).toBe('precondition_failed');
      const decide = { message_id, point_id: 'choice', answer: 'Option B', expected_message_revision: 1, expected_handling_revision: 1 };
      expect((await refusal(write('inbox_answer_decision', asker.actor, decide))).boardCode).toBe('forbidden');
      hookCalls.length = 0;
      await write('inbox_answer_decision', trusted.actor, decide);
      expect(await counts(trusted.actor)).toEqual(before);
      const view = await thread(asker.actor, question.id);
      expect(view).toMatchObject({ blocking: false, outcome: { kind: 'answered', note: 'Option B', by_id: trusted.principal } });
      expect(view.messages.find((message: any) => message.id === message_id).handling.points).toContainEqual(
        expect.objectContaining({ ...point, answer: 'Option B', answered_by_id: trusted.principal }),
      );
      expect(hookCalls.map((call) => [call.kind, call.change])).toEqual([['card', 'answered']]);
      expect((await read('board_cards_get', asker.actor, { slug: project.slug, cards: [subject.number] })).cards[0].asking).toBe(false);
      expect((await refusal(write('inbox_answer_decision', trusted.actor, { ...decide, expected_handling_revision: 2 }))).boardCode).toBe('precondition_failed');
    });

    it('waiting_on_other refuses a follow-up older than the answer', async () => {
      const subject = await card('Handling order');
      const question = await ask(asker.actor, { card: subject.number, body: 'Order?', recipient_ids: [trusted.principal] });
      tick();
      await write('question_followup', asker.actor, { question_id: question.id, body: 'Peer, too?', recipient_ids: [peer.principal] });
      const earlier = (await thread(asker.actor, question.id)).messages.find((message: any) => message.kind === 'followup').id;
      tick();
      const { message_id } = await reply(trusted.actor, question.id, { body: 'Answered after the follow-up' });
      const point = { id: 'wait', summary: 'Waiting for the peer', status: 'waiting_on_other', followup_message_id: earlier };
      const refused = await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 0, [point])));
      expect(refused.fieldErrors?.[0]).toMatchObject({ field: 'points.0', reason: 'invalid_point' });
    });

    it('a corrected answer is new again and needs handling again; read markers follow the revision', async () => {
      const { question, message_id } = await answered('Handling edits');
      await write('inbox_record_handling', asker.actor, handling(message_id, 0, [resolved]));
      expect(await isNew(question.id, message_id)).toBe(false);
      await write('question_message_edit', trusted.actor, { message_id, body: 'Corrected answer', expected_revision: 1 });
      expect(await isNew(question.id, message_id)).toBe(true);
      expect((await refusal(write('inbox_record_handling', asker.actor, handling(message_id, 1, [resolved])))).boardCode).toBe('version_conflict');
      const stale = await write('inbox_mark_read', asker.actor, { message_ids: [message_id], message_revisions: { [message_id]: 1 } });
      expect(stale).toMatchObject({ marked: 0, stale: [message_id] });
      expect(await isNew(question.id, message_id)).toBe(true);
      expect(await write('inbox_mark_read', asker.actor, { message_ids: [message_id, randomUUID()] })).toMatchObject({ marked: 1, unknown: [expect.any(String)] });
      expect(await isNew(question.id, message_id)).toBe(false);
      expect(await write('inbox_mark_read', asker.actor, { message_ids: [message_id] })).toMatchObject({ marked: 0, already_read: 1 });
      const [edited] = (await events('question.message_edited')).filter((row) => (row.payloadJson as any).message_id === message_id);
      expect(edited!.payloadJson).toMatchObject({ previous_body: 'Two points', body: 'Corrected answer' });
    });

    it('agents never mark anything read: the op is console-only', () => {
      expect(boardOp('inbox_mark_read').surfaces).toEqual(['console']);
      expect(boardOp('question_answer_group').surfaces).toEqual(['console']);
      expect(boardOp('inbox_get').kind).toBe('read');
      expect(boardOp('questions_list').kind).toBe('read');
    });
  });

  describe('counts', () => {
    it('the inbox counts, the badge and the Needs-you count follow one rule', async () => {
      const subject = await card('Count me');
      const view = () => state();
      const same = async (who: Awaited<ReturnType<typeof seedAdmin>>) => {
        const fromInbox = (await counts(who.actor)).waiting_for_you;
        expect(needsYouQuestionCount(view(), who.id)).toBe(fromInbox);
        expect(inboxCounts(view(), who.actor).waiting_for_you).toBe(fromInbox);
        return fromInbox;
      };
      const start = await same(trusted);
      const open = await ask(asker.actor, { card: subject.number, body: 'Open one', recipient_ids: [trusted.principal] });
      const closing = await ask(asker.actor, { body: 'Closed one', recipient_ids: [trusted.principal] });
      expect(await same(trusted)).toBe(start + 2);
      await write('question_close', asker.actor, { question_id: closing.id });
      expect(await same(trusted)).toBe(start + 1);
      // A question in an archived project no longer waits, and cannot be answered.
      const archived = await write('question_ask', asker.actor, { slug: other.slug, body: 'Elsewhere', recipient_ids: [trusted.principal] });
      expect(await same(trusted)).toBe(start + 2);
      await mutateOwnerState(owner.runtime, {
        kind: 'test.archive_project',
        payload: { project: other.id },
        prepare(ctx) {
          stageUpdate(ctx, 'coordProjects', other.id, { archivedAt: stamp });
          return null;
        },
      });
      expect(await same(trusted)).toBe(start + 1);
      expect((await refusal(reply(trusted.actor, archived.id, { body: 'Too late' }))).boardCode).toBe('not_found');
      // A viewer is never waited on, and an unknown user counts nothing.
      expect(needsYouQuestionCount(view(), viewer.id)).toBe(0);
      expect(needsYouQuestionCount(view(), 999_999)).toBe(0);
      await reply(trusted.actor, open.id, { body: 'Done' });
      expect(await same(trusted)).toBe(start);
      expect(await same(operator)).toBe(0);
    });
  });
});
