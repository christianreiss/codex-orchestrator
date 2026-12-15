/**
 * The board core's operations (P2): boards, cards, transitions, order,
 * evidence shared by every template, leases, comments and the feed.
 */
import { and, asc, eq, or } from 'drizzle-orm';
import type { Json } from '../../../control-plane/commands.js';
import { coordProjectEvents } from '../../../db/schema.js';
import { fieldError, validation } from '../errors.js';
import { cardHistory, changesSince } from '../feed.js';
import {
  expectRevision,
  loadCard,
  projectBoard,
  projectBySlug,
  type BoardCommand,
  type BoardRow,
  type BoardStateView,
  type CardRow,
} from '../model.js';
import { createCard, reorderCard } from '../cards.js';
import { runBatch, transitionCard } from '../transitions.js';
import { acquireLease, parseProof, releaseLease, renewLease, takeoverLease, withCardLease } from '../leases.js';
import { addComment, commentView, editComment, listComments } from '../comments.js';
import { addEvidence, cardEvidence, evidenceView } from '../evidence.js';
import { applyPatch, preparePatch } from '../cards.js';
import { boardMembers } from '../members.js';
import { searchCards } from '../search.js';
import { boardView, cardDetail, type ViewContext } from '../views.js';
import { boardTemplate } from '../templates/index.js';
import { resolveReleaseTarget } from '../templates/free.js';
import { createBoard, updateBoardSettings } from '../boards.js';
import { FIELD_DEFS } from '../permissions.js';
import { LEASE, LIMITS } from '../constants.js';
import { leasePolicy } from '../leases.js';
import { object, PATCH_SCHEMA, S, writeInput } from './schema.js';
import type { BoardDeps, BoardOp, BoardReadContext } from './types.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

/** The project and board an input names. */
export function scope(view: BoardStateView, input: Record<string, unknown>): { board: BoardRow; projectId: number } {
  const project = projectBySlug(view, input.slug);
  return { board: projectBoard(view, project.id, input.board), projectId: project.id };
}

function viewContext(command: BoardCommand): ViewContext {
  return { view: command.ctx.draft, runtime: command.runtime, actor: command.actor, nowMs: command.nowMs };
}

/** The changed card as the caller sees it after the command. */
function detailAfter(command: BoardCommand, board: BoardRow, cardId: string): Json {
  const card = command.ctx.draft.get('boardCards', cardId)!;
  return json(cardDetail(viewContext(command), board, card, new Set(['lease', 'allowed_actions'])));
}

const INCLUDES = ['allowed_actions', 'questions', 'evidence', 'comments', 'history', 'lease', 'original'] as const;

async function readCards(context: BoardReadContext, input: Record<string, unknown>): Promise<Json> {
  const { board } = scope(context.view, input);
  if (!Array.isArray(input.cards) || !input.cards.length)
    throw validation([fieldError('cards', 'required', 'cards is a list of card numbers or UUIDs.')]);
  if (input.cards.length > LIMITS.cardsGetIds)
    throw validation([fieldError('cards', 'max', `At most ${LIMITS.cardsGetIds} cards per call.`)]);
  const include = new Set<string>();
  if (input.include !== undefined) {
    if (!Array.isArray(input.include)) throw validation([fieldError('include', 'format', `include is a list of ${INCLUDES.join(', ')}.`)]);
    for (const part of input.include) {
      if (!(INCLUDES as readonly unknown[]).includes(part))
        throw validation([fieldError('include', 'format', `include is a list of ${INCLUDES.join(', ')}.`)]);
      include.add(part as string);
    }
  }
  const cards: Json[] = [];
  for (const [index, ref] of input.cards.entries()) {
    const card = loadCard(context.view, board, ref, `cards.${index}`);
    const detail: Record<string, unknown> = cardDetail(context, board, card, include);
    if (include.has('evidence'))
      detail.evidence = cardEvidence(context.view, card.id).map((row) => ({ ...evidenceView(row), current: row.cycle === card.cycle }));
    if (include.has('questions'))
      detail.questions = context.view
        .table('boardQuestions')
        .by('cardId', card.id)
        .map((question) => ({
          id: question.id,
          kind: question.kind,
          state: question.state,
          author_id: question.authorId,
          answer_mode: question.answerMode,
          outcome: question.outcome,
          created_at: question.createdAt,
          recipients: context.view
            .table('boardQuestionRecipients')
            .by('questionId', question.id)
            .map((recipient) => ({ id: recipient.recipientId, status: recipient.status, round: recipient.round })),
        }));
    if (include.has('comments'))
      detail.comments = await listComments(context.db, card, { cursor: input.comments_cursor });
    if (include.has('history'))
      detail.history = await cardHistory(context.db, context.snapshot, card, {
        cursor: typeof input.history_cursor === 'string' ? input.history_cursor : null,
      });
    if (include.has('original')) {
      // A card made on this board has its board `card.created` event; an imported
      // card has the 1.0 board's `create` event (migration 0201 backfilled card_id).
      const created = await context.db
        .select({ type: coordProjectEvents.eventType, payload: coordProjectEvents.payloadJson })
        .from(coordProjectEvents)
        .where(
          and(
            eq(coordProjectEvents.cardId, card.id),
            or(
              and(eq(coordProjectEvents.eventType, 'board'), eq(coordProjectEvents.action, 'card.created')),
              and(eq(coordProjectEvents.eventType, 'card'), eq(coordProjectEvents.action, 'create')),
            ),
          ),
        )
        .orderBy(asc(coordProjectEvents.id))
        .limit(2);
      const chosen = created.find((row) => row.type === 'board') ?? created[0];
      detail.original = (chosen?.payload as Json) ?? null;
    }
    cards.push(json(detail));
  }
  return { cards };
}

/** Where `board_claim_release advance` lands on a free board (the 1.0 release precedence). */
function releaseTarget(view: BoardStateView, board: BoardRow, card: CardRow, advance: unknown): string | null {
  if (advance === undefined || advance === null) return null;
  if (board.template !== 'free')
    throw validation([fieldError('advance', 'locked', 'advance is for free boards; use board_card_transition on this board.')], undefined, [card.id]);
  if (typeof advance !== 'string' || !advance) throw validation([fieldError('advance', 'format', 'advance is next, done, blocked or a lane key.')]);
  const columns = view.table('boardColumns').by('boardId', board.id);
  const current = columns.find((column) => column.id === card.columnId)!;
  const named = !['next', 'done', 'blocked'].includes(advance) ? columns.find((column) => column.columnKey === advance) : undefined;
  if (!['next', 'done', 'blocked'].includes(advance) && !named)
    throw validation([fieldError('advance', 'format', `This board has no lane "${advance}".`)], undefined, [card.id]);
  const targetId = resolveReleaseTarget({
    current: { id: current.id, defaultNextColumnId: current.defaultNextColumnId },
    requestedColumnId: named?.id ?? null,
    resolution: advance === 'done' ? 'done' : advance === 'blocked' ? 'blocked' : null,
    terminalColumnId: columns.find((column) => column.kind === 'terminal')?.id ?? null,
    blockedColumnId: columns.find((column) => column.kind === 'blocked')?.id ?? null,
  });
  if (targetId === current.id) return null;
  return columns.find((column) => column.id === targetId)!.columnKey;
}

export const CORE_OPS: readonly BoardOp[] = [
  // ── reads ──
  {
    name: 'board_get',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Board',
    description: 'The board: template, lanes with counts and WIP, the derived Questions lane, labels, lease settings, your leases and the cards waiting for your answer.',
    input: object({ slug: S.slug, board: S.board }, ['slug']),
    run: (context, input) => json(boardView(context, scope(context.view, input).board)),
  },
  {
    name: 'board_rules',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Board rules',
    description: 'The rules of this board: its transitions with roles, requirements and parameters, the card fields and who may change them, and the lease policy.',
    input: object({ slug: S.slug, board: S.board }, ['slug']),
    run(context, input) {
      const { board } = scope(context.view, input);
      const columns = context.view.table('boardColumns').by('boardId', board.id);
      const policy = leasePolicy(board);
      return json({
        ...(boardTemplate(board.template).rules(columns) as Record<string, unknown>),
        fields: FIELD_DEFS.map((field) => ({ key: field.key, label: field.label, type: field.type, participant_editable: field.userEditable, max_length: field.maxLength ?? null })),
        leases: {
          fenced: true,
          ttl_seconds: policy.ttl,
          disconnect_grace_seconds: policy.grace,
          min_ttl_seconds: LEASE.minTtl,
          max_ttl_seconds: LEASE.maxTtl,
          connection_bound:
            'A lease taken by an attached agent session stays live while that session is attached; after it detaches it lapses at expires_at, extended by the grace period. Other leases need board_claim_renew before expires_at.',
        },
        limits: { batch_items: LIMITS.batchItems, cards_per_get: LIMITS.cardsGetIds, search_page: LIMITS.searchPageMax, feed_page: LIMITS.feedPageMax },
      });
    },
  },
  {
    name: 'board_members_list',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Board members',
    description: 'People and agents of this board, with the stable ids questions are addressed to.',
    input: object({ slug: S.slug, board: S.board }, ['slug']),
    run: (context, input) => json({ members: boardMembers(context.snapshot, scope(context.view, input).board) }),
  },
  {
    name: 'board_cards_search',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Search cards',
    description: 'Cards by lane, prio, labels, Questions lane, waiting for you, your leases, unclaimed, ready, archive and text, in board order or newest change first, with a cursor.',
    input: object(
      {
        slug: S.slug,
        board: S.board,
        columns: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        prio: S.prio,
        labels: S.names,
        asking: { type: 'boolean', description: 'true: only cards in the Questions lane.' },
        waiting_for_me: { type: 'boolean' },
        mine: { type: 'boolean', description: 'Cards whose live lease you hold.' },
        unclaimed: { type: 'boolean' },
        ready: { type: 'boolean', description: 'All dependencies done.' },
        archived: { type: 'boolean' },
        text: { type: 'string', maxLength: 200, description: 'Text in title and body fields, or "#17".' },
        sort: { type: 'string', enum: ['board', 'updated'] },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: LIMITS.searchPageMax },
      },
      ['slug'],
    ),
    run: (context, input) => json(searchCards(context, scope(context.view, input).board, input)),
  },
  {
    name: 'board_cards_get',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Get cards',
    description: 'Cards with every field, revision, cycle and lease; include adds allowed actions, questions, evidence, comments, history, lease detail or the original report.',
    input: object(
      {
        slug: S.slug,
        board: S.board,
        cards: { type: 'array', items: S.card, minItems: 1, maxItems: LIMITS.cardsGetIds },
        include: { type: 'array', items: { type: 'string', enum: [...INCLUDES] } },
        history_cursor: { type: 'string' },
        comments_cursor: { type: 'string' },
      },
      ['slug', 'cards'],
    ),
    run: readCards,
  },
  {
    name: 'board_changes_since',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Board changes',
    description: 'Board events after a cursor, in commit order with no gaps. Without a cursor it returns no events and the cursor of the current head: keep it, read the cards, then catch up from it.',
    input: object(
      {
        slug: S.slug,
        cursor: { type: 'string' },
        from_beginning: { type: 'boolean' },
        card: S.card,
        limit: { type: 'integer', minimum: 1, maximum: LIMITS.feedPageMax },
      },
      ['slug'],
    ),
    async run(context, input) {
      const project = projectBySlug(context.view, input.slug);
      let cardId: string | null = null;
      if (input.card !== undefined && input.card !== null) cardId = loadCard(context.view, projectBoard(context.view, project.id), input.card).id;
      return json(
        await changesSince(context.db, context.snapshot, project, {
          cursor: typeof input.cursor === 'string' ? input.cursor : null,
          fromBeginning: input.from_beginning === true,
          cardId,
          limit: typeof input.limit === 'number' ? input.limit : undefined,
        }),
      );
    },
  },
  // ── board administration (console) ──
  {
    name: 'board_create',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Create board',
    description: 'Creates a board for a project from a template (free: software or migration lanes).',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        title: { type: 'string', minLength: 1, maxLength: 255 },
        template: { type: 'string', enum: ['free', 'evidence'] },
        preset: { type: 'string' },
        lease_ttl_seconds: { type: ['integer', 'null'] },
        disconnect_grace_seconds: { type: ['integer', 'null'] },
      },
      ['slug'],
    ),
    prepare(command, input) {
      const project = projectBySlug(command.ctx.draft, input.slug);
      const board = createBoard(command, project, { ...input, slug: input.board });
      return json(boardView(viewContext(command), board));
    },
  },
  {
    name: 'board_settings_update',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Board settings',
    description: 'Changes the board title, the lease lifetime and the grace period after a holder disconnects.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        title: { type: 'string', minLength: 1, maxLength: 255 },
        lease_ttl_seconds: { type: ['integer', 'null'] },
        disconnect_grace_seconds: { type: ['integer', 'null'] },
      },
      ['slug'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      return json(boardView(viewContext(command), updateBoardSettings(command, board, input)));
    },
  },
  // ── cards ──
  {
    name: 'board_card_create',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Create card',
    description: 'Creates a card, in the intake lane unless a lane is named. Returns the card at revision 1.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        title: { type: 'string', minLength: 1, maxLength: LIMITS.titleMax },
        column: { type: 'string' },
        prio: S.prio,
        card_type: S.cardType,
        description: S.text(LIMITS.descriptionMax),
        problem: S.text(LIMITS.textMax),
        goal: S.text(LIMITS.textMax),
        repro_steps: S.text(LIMITS.textMax),
        acceptance_criteria: S.text(LIMITS.textMax),
        area: S.text(LIMITS.labelMax),
        affected_version: S.text(LIMITS.versionMax),
        labels: S.names,
        due_at: { type: ['string', 'null'] },
        depends_on: S.cardRefs,
      },
      ['slug', 'title'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const { slug: _s, board: _b, request_id: _r, dry_run: _d, ...fields } = input;
      const card = createCard(command, board, fields);
      return detailAfter(command, board, card.id);
    },
  },
  {
    name: 'board_card_update',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Update card',
    description: 'Changes card fields, labels, dependencies, due date or blocked reason. Needs expected_revision and, over MCP, your lease.',
    input: writeInput(
      { slug: S.slug, board: S.board, card: S.card, expected_revision: S.expected_revision, lease: S.lease, patch: PATCH_SCHEMA },
      ['slug', 'card', 'expected_revision', 'patch'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const card = loadCard(command.ctx.draft, board, input.card);
      expectRevision(card, input.expected_revision);
      return withCardLease(command, board, card, input.lease, () => {
        applyPatch(command, board, card, preparePatch(command, board, card, input.patch));
        return detailAfter(command, board, card.id);
      });
    },
  },
  {
    name: 'board_card_transition',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Move card',
    description:
      'Moves a card to a lane (or next, archive, restore) under the board template, optionally with a patch applied first in the same revision. items[] moves up to 25 cards atomically.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        card: S.card,
        expected_revision: S.expected_revision,
        lease: S.lease,
        to: { type: 'string', description: 'A lane key, "next", "archive" or "restore".' },
        params: object({
          production_confirmed: { type: 'boolean' },
          release_version: { type: 'string', maxLength: LIMITS.versionMax },
          feedback: { type: 'string', maxLength: LIMITS.bodyMax },
          finding: { type: 'string', maxLength: LIMITS.bodyMax },
          reason: { type: 'string', maxLength: LIMITS.reasonMax },
          note: { type: 'string', maxLength: LIMITS.bodyMax },
        }),
        patch: PATCH_SCHEMA,
        correction: { type: 'boolean' },
        items: {
          type: 'array',
          maxItems: LIMITS.batchItems,
          items: object(
            { card: S.card, expected_revision: S.expected_revision, lease: S.lease, to: { type: 'string' }, params: { type: 'object' }, patch: PATCH_SCHEMA, correction: { type: 'boolean' } },
            ['card', 'expected_revision', 'to'],
          ),
        },
      },
      ['slug'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const one = (item: Record<string, unknown>) => {
        const outcome = transitionCard(command, board, item);
        return { ...(detailAfter(command, board, outcome.card.id) as Record<string, Json>), advisories: json(outcome.advisories) };
      };
      if (input.items !== undefined) {
        if (input.card !== undefined) throw validation([fieldError('items', 'format', 'Send either one card or items, not both.')]);
        return json({ items: runBatch(input.items, one) });
      }
      return json(one(input));
    },
  },
  {
    name: 'board_card_reorder',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Reorder card',
    description: 'Places a card before or after another card of its lane, or at its end. items[] reorders up to 25 cards atomically.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        card: S.card,
        expected_revision: S.expected_revision,
        lease: S.lease,
        before: S.card,
        after: S.card,
        column: { type: 'string' },
        items: {
          type: 'array',
          maxItems: LIMITS.batchItems,
          items: object(
            { card: S.card, expected_revision: S.expected_revision, lease: S.lease, before: S.card, after: S.card, column: { type: 'string' } },
            ['card', 'expected_revision'],
          ),
        },
      },
      ['slug'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const one = (item: Record<string, unknown>) => {
        const card = loadCard(command.ctx.draft, board, item.card);
        expectRevision(card, item.expected_revision);
        const updated = withCardLease(command, board, card, item.lease, () => reorderCard(command, board, card, item));
        return { id: updated.id, number: updated.number, position: updated.position, revision: updated.revision };
      };
      if (input.items !== undefined) return json({ cards: runBatch(input.items, one) });
      return json({ cards: [one(input)] });
    },
  },
  {
    name: 'board_evidence_add',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Add evidence',
    description:
      'Records evidence on the current version of the card. verification: what was actually checked, with result (not_checked, passed, failed, not_applicable) and verification_kind. decision: a decision and its reason. qa (evidence boards, QA lane): the QA result, passed or failed, before qa_passed or qa_failed. test_note (evidence boards, To test lane): feedback that moves nothing; it needs no lease and no expected_revision. Acceptance is not evidence you add here: it is the accept transition, and an agent recording it must quote the customer feedback that actually exists in params.note; a console user who accepts on their own behalf is the customer.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        card: S.card,
        expected_revision: S.expected_revision,
        lease: S.lease,
        kind: { type: 'string', enum: ['verification', 'decision', 'qa', 'test_note'] },
        result: { type: 'string' },
        verification_kind: S.verificationKind,
        checked_ref: { type: 'string', maxLength: 255 },
        body: { type: 'string', minLength: 1, maxLength: LIMITS.bodyMax },
        question_id: { type: 'string' },
        message_id: { type: 'string' },
      },
      ['slug', 'card', 'kind', 'body'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const card = loadCard(command.ctx.draft, board, input.card);
      // A test note is communication (no lease, no revision); everything else is a card change.
      if (input.kind === 'test_note') return json({ evidence: evidenceView(addEvidence(command, board, card, input)) });
      expectRevision(card, input.expected_revision);
      return withCardLease(command, board, card, input.lease, () => {
        const evidence = addEvidence(command, board, card, input);
        return json({ evidence: evidenceView(evidence), card: detailAfter(command, board, card.id) });
      });
    },
  },
  // ── leases ──
  {
    name: 'board_claim_acquire',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Take lease',
    description:
      'Takes the lease on a card (or up to 25 cards in items[], all or none). Returns the proof {lease_id, generation} every card change needs; claim_busy names the holder.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        card: S.card,
        items: { type: 'array', maxItems: LIMITS.batchItems, items: object({ card: S.card }, ['card']) },
        ttl_seconds: S.ttl,
        role: S.role,
        worktree_path: { type: 'string', maxLength: 1024 },
        note: { type: 'string', maxLength: LIMITS.noteMax },
      },
      ['slug'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const one = (ref: unknown) => acquireLease(command, board, loadCard(command.ctx.draft, board, ref), input);
      if (input.items !== undefined) return json({ leases: runBatch(input.items, (item) => one(item.card)) });
      if (input.card === undefined) throw validation([fieldError('card', 'required', 'Name a card or send items.')]);
      return json(one(input.card));
    },
  },
  {
    name: 'board_claim_renew',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Renew lease',
    description: 'Extends your lease. A heartbeat: no event, no card revision. A connection-bound lease needs no renewal while you are attached.',
    input: writeInput({ slug: S.slug, board: S.board, card: S.card, lease: S.lease, ttl_seconds: S.ttl }, ['slug', 'card', 'lease']),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const card = loadCard(command.ctx.draft, board, input.card);
      return json(renewLease(command, board, card, parseProof(input.lease), input.ttl_seconds));
    },
  },
  {
    name: 'board_claim_release',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Release lease',
    description:
      'Releases your lease. On a free board advance moves the card first: next (the lane\'s default next lane), done (the terminal lane), blocked (the blocked lane, note becomes the blocked reason) or a lane key.',
    input: writeInput(
      { slug: S.slug, board: S.board, card: S.card, lease: S.lease, advance: { type: 'string' }, note: { type: 'string', maxLength: LIMITS.blockedReasonMax } },
      ['slug', 'card', 'lease'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const card = loadCard(command.ctx.draft, board, input.card);
      const to = releaseTarget(command.ctx.draft, board, card, input.advance);
      if (to)
        transitionCard(command, board, {
          card: card.id,
          expected_revision: card.revision,
          lease: input.lease,
          to,
          ...(input.advance === 'blocked' && typeof input.note === 'string' ? { patch: { blocked_reason: input.note } } : {}),
        });
      const current = command.ctx.draft.get('boardCards', card.id)!;
      const released = releaseLease(command, board, current, parseProof(input.lease));
      return json({ ...released, card: detailAfter(command, board, card.id) });
    },
  },
  {
    name: 'board_claim_takeover',
    kind: 'write',
    tier: 'manage',
    surfaces: ['mcp', 'console'],
    title: 'Take over lease',
    description:
      'Breaks or takes another holder\'s lease, naming the generation you observed and a reason. Managers may take any lease; agents only one whose holder is disconnected.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        card: S.card,
        observed_generation: { type: 'integer', minimum: 1 },
        mode: { type: 'string', enum: ['break', 'take'] },
        reason: { type: 'string', minLength: 1, maxLength: LIMITS.reasonMax },
        ttl_seconds: S.ttl,
        role: S.role,
      },
      ['slug', 'card', 'observed_generation', 'mode', 'reason'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const card = loadCard(command.ctx.draft, board, input.card);
      return json(takeoverLease(command, board, card, input));
    },
  },
  // ── comments ──
  {
    name: 'board_comment_add',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Comment',
    description: 'Adds a comment to a card. Needs no lease and does not change the card revision.',
    input: writeInput({ slug: S.slug, board: S.board, card: S.card, body: { type: 'string', minLength: 1, maxLength: LIMITS.bodyMax } }, ['slug', 'card', 'body']),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const card = loadCard(command.ctx.draft, board, input.card);
      return json(commentView(addComment(command, board, card, input.body), typeof input.body === 'string' ? input.body.trim() : ''));
    },
  },
  {
    name: 'board_comment_edit',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Edit comment',
    description: 'Corrects your own comment; the previous text stays in the history.',
    input: writeInput(
      { slug: S.slug, board: S.board, comment_id: { type: 'string' }, body: { type: 'string', minLength: 1, maxLength: LIMITS.bodyMax }, expected_revision: S.expected_revision },
      ['slug', 'comment_id', 'body', 'expected_revision'],
    ),
    async prepare(command, input, deps: BoardDeps) {
      const { board } = scope(command.ctx.draft, input);
      const updated = await editComment(command, deps.db, board, input.comment_id, input.body, input.expected_revision);
      return json(commentView(updated, typeof input.body === 'string' ? input.body.trim() : ''));
    },
  },
];
