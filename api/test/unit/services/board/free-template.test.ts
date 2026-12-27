import { describe, expect, it } from 'vitest';
import { freeTemplate, unmetDependencies } from '../../../../src/services/board/templates/free.js';
import type { BoardActor } from '../../../../src/services/board/principal.js';
import { actors, card, freeBoard, snapshot } from './fixtures.js';

/** The free template: any lane to any lane, advisories never refuse (the 1.0 board's contract). */
describe('free template transitions', () => {
  const setup = (extra: { wip?: Record<string, number> } = {}) => {
    const { board, columns, lane } = freeBoard(extra);
    const subject = card(board.id, lane('backlog').id, 1);
    const cards = [subject, card(board.id, lane('coding').id, 2), card(board.id, lane('coding').id, 3)];
    return { board, columns, lane, subject, cards };
  };
  const evaluate = (seed: ReturnType<typeof setup>, to: string, options: { actor?: BoardActor; leaseRole?: string | null; deps?: unknown[]; subject?: ReturnType<typeof card> } = {}) => {
    const subject = options.subject ?? seed.subject;
    const view = snapshot({ boardBoards: [seed.board], boardColumns: seed.columns, boardCards: [...seed.cards.filter((c) => c.id !== subject.id), subject], boardCardDeps: options.deps ?? [] });
    return freeTemplate.evaluate({
      view,
      board: view.table('boardBoards').get(seed.board.id)!,
      card: view.table('boardCards').get(subject.id)!,
      column: view.table('boardColumns').get(subject.columnId)!,
      to,
      params: {},
      actor: options.actor ?? actors.agent,
      leaseRole: options.leaseRole ?? null,
      correction: false,
    });
  };

  it('moves any lane to any lane and says nothing when the role fits', () => {
    const result = evaluate(setup(), 'coding', { leaseRole: 'code' });
    expect([result.allowed, result.rule, result.advisories]).toEqual([true, 'move', []]);
  });

  it('advises on a role that does not match the lane, without refusing', () => {
    const result = evaluate(setup(), 'review', { leaseRole: 'plan' });
    expect(result.allowed).toBe(true);
    expect(result.advisories.map((a) => a.code)).toEqual(['role_not_allowed']);
  });

  it('advises once a WIP limit would be exceeded, not at the limit', () => {
    expect(evaluate(setup({ wip: { coding: 3 } }), 'coding').advisories).toEqual([]);
    const over = evaluate(setup({ wip: { coding: 2 } }), 'coding');
    expect([over.allowed, over.advisories.map((a) => a.code)]).toEqual([true, ['wip_limit_exceeded']]);
  });

  it('advises when a card with open dependencies reaches the terminal lane', () => {
    const seed = setup();
    const dependency = seed.cards[1]!;
    const result = evaluate(seed, 'done', { deps: [{ id: 'd1', projectId: 1, boardId: seed.board.id, cardId: seed.subject.id, dependsOnCardId: dependency.id, createdAt: 'x' }] });
    expect([result.allowed, result.advisories.map((a) => a.code)]).toEqual([true, ['depends_unmet']]);
  });

  it('treats archived or done dependencies, and dangling edges, as met', () => {
    const seed = setup();
    const done = { ...seed.cards[1]!, columnId: seed.lane('done').id };
    const archived = { ...seed.cards[2]!, archivedAt: '2026-12-15T10:00:00.000Z' };
    const view = snapshot({
      boardCards: [seed.subject, done, archived],
      boardColumns: seed.columns,
      boardCardDeps: [done, archived, { id: 'gone' }].map((target, i) => ({ id: `e${i}`, projectId: 1, boardId: seed.board.id, cardId: seed.subject.id, dependsOnCardId: target.id, createdAt: 'x' })),
    });
    expect(unmetDependencies(view, seed.subject.id)).toEqual([]);
  });

  it('follows the default next lane and refuses next at the end of the chain', () => {
    const seed = setup();
    const next = evaluate(seed, 'next');
    expect([next.allowed, next.target]).toEqual([true, { kind: 'column', columnId: seed.lane('planning').id }]);
    const atEnd = evaluate(seed, 'next', { subject: { ...seed.subject, columnId: seed.lane('done').id } });
    expect(atEnd.allowed).toBe(false);
    expect(atEnd.missing[0]?.next_step).toBeTruthy();
  });

  it('refuses unknown lanes as input errors and a move into the same lane', () => {
    const seed = setup();
    expect(evaluate(seed, 'nowhere').missing[0]).toMatchObject({ field: 'to', reason: 'format' });
    expect(evaluate(seed, 'backlog').allowed).toBe(false);
  });

  it('archives, and lets an archived card only be restored into its old lane', () => {
    const seed = setup();
    expect(evaluate(seed, 'archive').target).toEqual({ kind: 'archive', archiveKind: 'archived' });
    const archived = { ...seed.subject, archivedAt: '2026-12-15T10:00:00.000Z', archivedFromColumnId: seed.lane('review').id };
    expect(evaluate(seed, 'coding', { subject: archived }).allowed).toBe(false);
    expect(evaluate(seed, 'restore', { subject: archived }).target).toEqual({ kind: 'restore', columnId: seed.lane('review').id });
    expect(evaluate(seed, 'restore').allowed).toBe(false);
  });

  it('lets only managers and agents move cards', () => {
    const seed = setup();
    expect(evaluate(seed, 'coding', { actor: actors.manager }).allowed).toBe(true);
    expect(evaluate(seed, 'coding', { actor: actors.participant }).allowed).toBe(false);
    expect(evaluate(seed, 'coding', { actor: actors.reader }).allowed).toBe(false);
  });

  it('lists every other lane and the archive as possible targets, and nothing to those who may not move cards', () => {
    const seed = setup();
    const view = snapshot({ boardBoards: [seed.board], boardColumns: seed.columns, boardCards: seed.cards });
    const targets = (actor: BoardActor) =>
      freeTemplate
        .list({
          view,
          board: view.table('boardBoards').get(seed.board.id)!,
          card: view.table('boardCards').get(seed.subject.id)!,
          column: view.table('boardColumns').get(seed.subject.columnId)!,
          actor,
          leaseRole: null,
        })
        .map((t) => t.to);
    expect(targets(actors.agent)).toEqual(['planning', 'coding', 'review', 'verifying', 'done', 'blocked', 'archive']);
    expect([targets(actors.participant), targets(actors.reader)]).toEqual([[], []]);
  });

  it('seeds the software and migration presets with one intake, terminal and blocked lane each', () => {
    for (const preset of ['software', 'migration']) {
      const lanes = freeTemplate.seedColumns(preset);
      expect(lanes.filter((lane) => lane.kind === 'intake')).toHaveLength(1);
      expect(lanes.filter((lane) => lane.kind === 'terminal')).toHaveLength(1);
      expect(lanes.filter((lane) => lane.kind === 'blocked')).toHaveLength(1);
      expect(lanes.filter((lane) => lane.userWritable).map((lane) => lane.kind)).toEqual(['intake']);
    }
  });
});
