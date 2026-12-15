import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTestDb } from '../../helpers/test-db.js';
import {
  agentActor,
  boardOwner,
  dropProject,
  managerActor,
  participantActor,
  rid,
  seedProject,
  type BoardOwner,
} from '../../helpers/board-owner.js';
import { BOARD_OPS } from '../../../src/services/board/ops/registry.js';
import { BoardError } from '../../../src/services/board/errors.js';
import type { BoardActor } from '../../../src/services/board/principal.js';
import { OWNED_TABLE_NAMES } from '../../../src/control-plane/state/catalog.js';

const handle = await getTestDb();

/**
 * Dry-run parity: every write op refuses identically in dry-run and for real,
 * and a dry-run leaves no row, event, receipt or lease. A write op without a
 * refusal fixture fails this suite, so every later package must add one.
 */
describe.skipIf(!handle)('board dry-run parity', () => {
  let owner: BoardOwner;
  let project: { id: number; slug: string };
  let holder: ReturnType<typeof agentActor>, other: ReturnType<typeof agentActor>;
  let card: { number: number }, busy: { number: number }, working: { number: number };
  let holderLease: { lease_id: string; generation: number };
  let otherLease: { lease_id: string; generation: number };
  let comment: { id: string };

  beforeAll(async () => {
    project = await seedProject(handle!.db);
    owner = await boardOwner(handle!.db);
    holder = agentActor(owner, { attach: true, name: 'Holder' });
    other = agentActor(owner, { attach: true, name: 'Other' });
    await owner.service.write('board_create', managerActor, { request_id: rid(), slug: project.slug });
    const write = async (name: string, actor: BoardActor, input: Record<string, unknown>) =>
      (await owner.service.write(name, actor, { request_id: rid(), slug: project.slug, ...input })).result as never;
    card = await write('board_card_create', other.actor, { title: 'Free card' });
    busy = await write('board_card_create', other.actor, { title: 'Held card' });
    working = await write('board_card_create', other.actor, { title: 'In a work lane', column: 'coding' });
    holderLease = await write('board_claim_acquire', holder.actor, { card: busy.number });
    otherLease = await write('board_claim_acquire', other.actor, { card: card.number });
    comment = await write('board_comment_add', holder.actor, { card: busy.number, body: 'Holder wrote this' });
  });
  afterAll(async () => {
    owner?.close();
    if (project) await dropProject(handle!.db, project.id);
  });

  /** A refused input per write op, and who sends it. */
  const fixtures = (): Record<string, { actor: BoardActor; code: string; input: Record<string, unknown> }> => ({
    board_create: { actor: managerActor, code: 'precondition_failed', input: {} },
    board_settings_update: { actor: managerActor, code: 'validation_failed', input: {} },
    board_card_create: { actor: participantActor, code: 'forbidden', input: { title: 'Wrong lane', column: 'coding' } },
    board_card_update: { actor: other.actor, code: 'version_conflict', input: { card: card.number, expected_revision: 99, lease: otherLease, patch: { goal: 'G' } } },
    board_card_transition: { actor: other.actor, code: 'validation_failed', input: { card: card.number, expected_revision: 1, lease: otherLease, to: 'nowhere' } },
    board_card_reorder: { actor: other.actor, code: 'validation_failed', input: { card: card.number, expected_revision: 1, lease: otherLease, before: busy.number, after: busy.number } },
    board_evidence_add: { actor: other.actor, code: 'validation_failed', input: { card: card.number, expected_revision: 1, lease: otherLease, kind: 'verification', body: 'No result given' } },
    board_claim_acquire: { actor: other.actor, code: 'claim_busy', input: { card: busy.number } },
    board_claim_renew: { actor: other.actor, code: 'claim_invalid', input: { card: busy.number, lease: holderLease } },
    board_claim_release: { actor: other.actor, code: 'claim_invalid', input: { card: card.number, lease: { ...otherLease, generation: otherLease.generation + 5 } } },
    board_claim_takeover: { actor: other.actor, code: 'claim_busy', input: { card: busy.number, observed_generation: holderLease.generation, mode: 'take', reason: 'Testing' } },
    board_comment_add: { actor: participantActor, code: 'forbidden', input: { card: working.number, body: 'Not in this lane' } },
    board_comment_edit: { actor: other.actor, code: 'forbidden', input: { comment_id: comment.id, body: 'Not mine', expected_revision: 1 } },
    board_import_execute: { actor: other.actor, code: 'forbidden', input: {} },
    board_export_create: { actor: participantActor, code: 'forbidden', input: { scope: 'project' } },
    // P4 questions: refusals that need no recipients (the agent actors here have no stored address).
    question_ask: { actor: participantActor, code: 'forbidden', input: { card: working.number, body: 'Not in this lane', recipient_ids: ['admin:1'] } },
    question_reply: { actor: other.actor, code: 'not_found', input: { question_id: '00000000-0000-4000-8000-000000000000', body: 'Nobody asked' } },
    question_answer_group: { actor: participantActor, code: 'validation_failed', input: { batch_key: 'not a key' } },
    question_followup: { actor: other.actor, code: 'not_found', input: { question_id: '00000000-0000-4000-8000-000000000000', body: 'Again?', recipient_ids: ['admin:1'] } },
    question_close: { actor: other.actor, code: 'not_found', input: { question_id: '00000000-0000-4000-8000-000000000000' } },
    question_message_edit: { actor: other.actor, code: 'not_found', input: { message_id: '00000000-0000-4000-8000-000000000000', body: 'x', expected_revision: 1 } },
    inbox_mark_read: { actor: participantActor, code: 'validation_failed', input: { message_ids: [] } },
    inbox_record_handling: { actor: other.actor, code: 'not_found', input: { message_id: '00000000-0000-4000-8000-000000000000', expected_message_revision: 1, expected_handling_revision: 0, points: [] } },
    inbox_answer_decision: { actor: participantActor, code: 'not_found', input: { message_id: '00000000-0000-4000-8000-000000000000', point_id: 'p', answer: 'B', expected_message_revision: 1, expected_handling_revision: 1 } },
    // P7 board settings
    board_column_upsert: { actor: managerActor, code: 'validation_failed', input: { column: 'coding', kind: 'intake' } },
    board_column_delete: { actor: managerActor, code: 'precondition_failed', input: { column: 'coding' } },
    board_label_define: { actor: other.actor, code: 'forbidden', input: { kind: 'label', name: 'api' } },
  });

  const footprint = () => {
    const state = owner.runtime.state.snapshot();
    return {
      seq: state.table('coordProjects').get(project.id)!.latestEventSeq,
      receipts: owner.receipts.size,
      rows: OWNED_TABLE_NAMES.filter((name) => name.startsWith('board')).map((name) => state.table(name)),
    };
  };
  const refusal = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      if (!(error instanceof BoardError)) throw error;
      const { code, message, field_errors, ids } = error.body();
      return { code, message, field_errors, ids };
    }
    throw new Error(`expected a refusal of ${name}`);
  };

  it('has a refusal fixture for every write op', () => {
    const writes = BOARD_OPS.filter((op) => op.kind === 'write').map((op) => op.name).sort();
    expect(Object.keys(fixtures()).sort()).toEqual(writes);
  });

  it('refuses identically in dry-run and for real, and the dry-run leaves nothing', async () => {
    for (const [name, { actor, code, input }] of Object.entries(fixtures())) {
      const before = footprint();
      const dry = await refusal(name, () => owner.service.write(name, actor, { slug: project.slug, ...input, dry_run: true, request_id: rid() }));
      const after = footprint();
      expect(after.seq, name).toBe(before.seq);
      expect(after.receipts, name).toBe(before.receipts);
      after.rows.forEach((view, index) => expect(view, `${name} changed owner state`).toBe(before.rows[index]));
      const real = await refusal(name, () => owner.service.write(name, actor, { slug: project.slug, ...input, request_id: rid() }));
      expect(dry, name).toEqual(real);
      expect(dry.code, name).toBe(code);
      expect(footprint().seq, name).toBe(before.seq);
    }
  });

  it('previews an accepted write without committing it or using the request id', async () => {
    const id = rid();
    const before = footprint();
    const preview = await owner.service.write('board_card_create', other.actor, { request_id: id, slug: project.slug, title: 'Only a preview', dry_run: true });
    expect(preview).toMatchObject({ dry_run: true, replayed: false, request_id: id });
    expect(preview.planned_events?.map((event) => event.type)).toEqual(['card.created']);
    const after = footprint();
    expect([after.seq, after.receipts]).toEqual([before.seq, before.receipts]);
    after.rows.forEach((view, index) => expect(view).toBe(before.rows[index]));
    const real = await owner.service.write('board_card_create', other.actor, { request_id: id, slug: project.slug, title: 'Only a preview' });
    expect(real.replayed).toBe(false);
  });
});
