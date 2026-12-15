/**
 * Wire views of boards and cards, computed from owner state per request: the
 * derived Questions lane, who a card waits for, its lease and the actions the
 * caller may take.
 */
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { Json } from '../../control-plane/commands.js';
import { activeLease, leaseLive, leaseView } from './leases.js';
import { boardColumns, type BoardRow, type BoardStateView, type CardRow, type ColumnRow } from './model.js';
import type { BoardActor } from './principal.js';
import { cardAccess } from './access.js';
import { permissionSummary } from './permissions.js';
import { questionBlocks } from './questions/blocking.js';
import { boardTemplate } from './templates/index.js';
import { unmetDependencies } from './templates/free.js';
import { leasePolicy } from './leases.js';
import { evidenceState } from './evidence.js';

/** Open questions about the card that still wait, and who they wait for. */
export function cardQuestionState(view: BoardStateView, cardId: string): { asking: boolean; waitingFor: string[] } {
  const waiting = new Set<string>();
  let asking = false;
  for (const question of view.table('boardQuestions').by('cardId', cardId)) {
    if (question.state !== 'open' || !questionBlocks(view, question)) continue;
    asking = true;
    for (const recipient of view.table('boardQuestionRecipients').by('questionId', question.id))
      if (recipient.status === 'pending') waiting.add(recipient.recipientId);
  }
  return { asking, waitingFor: [...waiting].sort() };
}

export interface ViewContext {
  view: BoardStateView;
  runtime: OwnerRuntime;
  actor: BoardActor;
  nowMs: number;
}

export function cardSummary(context: ViewContext, card: CardRow) {
  const { view } = context;
  const column = view.table('boardColumns').get(card.columnId);
  const lease = activeLease(view, card.id);
  const live = lease && leaseLive(context.runtime, lease, context.nowMs) ? lease : undefined;
  const questions = card.archivedAt ? { asking: false, waitingFor: [] } : cardQuestionState(view, card.id);
  return {
    id: card.id,
    number: card.number,
    title: card.title,
    column: column?.columnKey ?? null,
    column_title: column?.title ?? null,
    prio: card.prio,
    card_type: card.cardType,
    labels: (card.labels as Json) ?? [],
    area: card.area,
    due_at: card.dueAt,
    blocked_reason: card.blockedReason,
    position: card.position,
    revision: card.revision,
    cycle: card.cycle,
    archived: Boolean(card.archivedAt),
    updated_at: card.updatedAt,
    lease: live
      ? {
          holder_id: live.holderId,
          channel: live.channel,
          role: live.role,
          connection_bound: Boolean(live.nativeInstanceId),
          disconnected_at: live.disconnectedAt,
          expires_at: live.expiresAt,
        }
      : null,
    asking: questions.asking,
    waiting_for: questions.waitingFor,
    waits_on: unmetDependencies(view, card.id).map((dependency) => dependency.number),
  };
}
export type CardSummary = ReturnType<typeof cardSummary>;

/**
 * The moves the caller can take from where the card is. On an evidence board
 * these are the template's rules the caller's role may take, judged on the card
 * as it stands (`missing` names each requirement with its next step; the
 * parameters are listed, not checked), and for managers and agents one
 * `correction` per other active lane, which needs `correction: true` and a reason.
 */
export function allowedActions(context: ViewContext, board: BoardRow, card: CardRow) {
  const column = context.view.table('boardColumns').get(card.columnId)!;
  const lease = activeLease(context.view, card.id);
  return boardTemplate(board.template)
    .list({
      view: context.view,
      board,
      card,
      column,
      actor: context.actor,
      leaseRole: lease?.holderId === context.actor.principalId ? lease.role : null,
    })
    .map((evaluation) => ({
      to: evaluation.to,
      rule: evaluation.rule,
      label: evaluation.label,
      allowed: evaluation.allowed,
      missing: evaluation.missing,
      advisories: evaluation.advisories,
      params: evaluation.params,
      reopens: evaluation.reopens,
      correction: evaluation.rule === 'correction',
    }));
}

/** The card with every field; `include` adds the parts that cost more to build. */
export function cardDetail(context: ViewContext, board: BoardRow, card: CardRow, include: ReadonlySet<string>) {
  const { view } = context;
  const lease = activeLease(view, card.id);
  return {
    ...cardSummary(context, card),
    description: card.description,
    problem: card.problem,
    goal: card.goal,
    solution: card.solution,
    solution_cycle: card.solutionCycle,
    repro_steps: card.reproSteps,
    acceptance_criteria: card.acceptanceCriteria,
    affected_version: card.affectedVersion,
    fixed_in: card.fixedIn,
    refs: (card.refs as Json) ?? [],
    manual_affected: card.manualAffected,
    manual_topics: (card.manualTopics as Json) ?? [],
    manual_note: card.manualNote,
    lease_generation: card.leaseGeneration,
    created_by: card.createdById,
    updated_by: card.updatedById,
    created_at: card.createdAt,
    entered_column_at: card.enteredColumnAt,
    archived_at: card.archivedAt,
    archive_kind: card.archiveKind,
    archive_reason: card.archiveReason,
    depends_on: view
      .table('boardCardDeps')
      .by('cardId', card.id)
      .map((edge) => view.table('boardCards').get(edge.dependsOnCardId)?.number)
      .filter((number): number is number => number !== undefined)
      .sort((a, b) => a - b),
    source: card.sourceKind ? { kind: card.sourceKind, id: card.sourceId, number: card.sourceNumber } : null,
    permissions: permissionSummary(context.actor, cardAccess(view, card)),
    // What confirms the current version; older cycles' evidence no longer counts.
    ...(board.template === 'evidence' ? { evidence_state: evidenceState(view, card) } : {}),
    ...(include.has('lease')
      ? { lease_detail: lease ? leaseView(context.runtime, lease, context.nowMs, lease.holderId === context.actor.principalId) : null }
      : {}),
    ...(include.has('allowed_actions') ? { allowed_actions: allowedActions(context, board, card) } : {}),
  };
}

export function columnView(view: BoardStateView, column: ColumnRow, cards: readonly CardRow[]) {
  const count = cards.filter((card) => card.columnId === column.id && !card.archivedAt).length;
  return {
    id: column.id,
    key: column.columnKey,
    title: column.title,
    meaning: column.meaning,
    kind: column.kind,
    position: column.position,
    wip_limit: column.wipLimit,
    over_wip: column.wipLimit !== null && column.wipLimit > 0 && count > column.wipLimit,
    allowed_roles: (column.allowedRoles as Json) ?? null,
    next: column.defaultNextColumnId ? (view.table('boardColumns').get(column.defaultNextColumnId)?.columnKey ?? null) : null,
    color: column.color,
    user_writable: column.userWritable === 1,
    template_locked: column.templateLocked === 1,
    count,
  };
}

/** `board_get`: lanes with counts, the derived Questions lane, labels, settings and what is the caller's. */
export function boardView(context: ViewContext, board: BoardRow) {
  const { view } = context;
  const cards = view.table('boardCards').by('boardId', board.id);
  const active = cards.filter((card) => !card.archivedAt);
  const asking = active.filter((card) => cardQuestionState(view, card.id).asking).length;
  const mine = active.flatMap((card) => {
    const lease = activeLease(view, card.id);
    return lease && lease.holderId === context.actor.principalId && leaseLive(context.runtime, lease, context.nowMs)
      ? [leaseView(context.runtime, lease, context.nowMs)]
      : [];
  });
  const waitingForMe = active
    .filter((card) => cardQuestionState(view, card.id).waitingFor.includes(context.actor.principalId))
    .map((card) => card.number);
  const policy = leasePolicy(board);
  return {
    board: {
      id: board.id,
      slug: board.slug,
      title: board.title,
      project_id: board.projectId,
      revision: board.revision,
      created_at: board.createdAt,
      updated_at: board.updatedAt,
    },
    template: board.template,
    preset: board.preset,
    capabilities: {
      template: board.template,
      enforce_rules: board.template === 'evidence',
      leases: 'fenced',
    },
    columns: boardColumns(view, board.id).map((column) => columnView(view, column, cards)),
    derived_lanes: [{ key: 'questions', title: 'Questions', count: asking }],
    labels: view
      .table('boardLabels')
      .by('boardId', board.id)
      .filter((label) => !label.archivedAt)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.position - b.position)
      .map((label) => ({ kind: label.kind, name: label.name, color: label.color })),
    settings: {
      lease_ttl_seconds: policy.ttl,
      disconnect_grace_seconds: policy.grace,
    },
    counts: { active: active.length, archived: cards.length - active.length },
    my: { leases: mine, waiting_for_me: waitingForMe },
  };
}
