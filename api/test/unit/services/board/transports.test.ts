/**
 * Small parts of the board transports (card #3 P5): the import progress steps,
 * the 1.0 tool counter, a nullable enum in a tool schema, and the companion
 * card status for a card in the Questions lane.
 */
import { describe, expect, it, vi } from 'vitest';
import { ImportProgress, type ImportProgressEvent } from '../../../../src/services/board/import-progress.js';
import { BoardError } from '../../../../src/services/board/errors.js';
import { LegacyToolUseCounter, LEGACY_TOOL_USE_KEY, mergeLegacyToolUse, parseLegacyToolUse } from '../../../../src/services/board/compat/usage.js';
import { checkArguments } from '../../../../src/services/mcp-tools/schema-validation.js';
import { boardView } from '../../../../src/routes/companion/tools.js';

const counts = (conflicts: number) => ({
  boards_created: 1, columns_created: 7, cards_created: 2, cards_updated: 0, cards_unchanged: 0,
  conflicts, renumbered: 0, deps_created: 0, deps_removed: 0, leases_created: 0,
});

describe('import progress', () => {
  it('reports started, each project N of M, its outcome, and done with a summary, under one run id', () => {
    const events: ImportProgressEvent[] = [];
    const progress = new ImportProgress((event) => events.push(event), { trigger: 'boot', dryRun: false, total: 3 });
    progress.started();
    progress.project(1, { id: 1, slug: 'a' });
    progress.result(1, { id: 1, slug: 'a' }, { counts: counts(0) });
    progress.project(2, { id: 2, slug: 'b' });
    progress.result(2, { id: 2, slug: 'b' }, { counts: counts(2) });
    progress.project(3, { id: 3, slug: 'c' });
    progress.failed(3, { id: 3, slug: 'c' }, new BoardError('precondition_failed', 'No lanes.'));
    progress.done();
    expect(events.map((event) => [event.step, event.index, event.project?.slug ?? null])).toEqual([
      ['started', null, null], ['project', 1, 'a'], ['imported', 1, 'a'], ['project', 2, 'b'], ['conflicts', 2, 'b'],
      ['project', 3, 'c'], ['failed', 3, 'c'], ['done', null, null],
    ]);
    expect(new Set(events.map((event) => event.run_id)).size).toBe(1);
    expect(events.every((event) => event.total === 3 && event.trigger === 'boot' && event.dry_run === false)).toBe(true);
    expect(events[2]!.counts).toMatchObject({ cards_created: 2 });
    expect(events[6]!.error).toEqual({ code: 'precondition_failed', message: 'No lanes.' });
    expect(events[7]!.summary).toEqual({ imported: 1, conflicts: 1, failed: 1 });
  });

  it('never fails the import when the sink throws, and is silent without one', () => {
    expect(() => new ImportProgress(() => { throw new Error('socket gone'); }, { trigger: 'console', dryRun: true, total: 1 }).started()).not.toThrow();
    expect(() => new ImportProgress(undefined, { trigger: 'console', dryRun: true, total: 1 }).done()).not.toThrow();
  });
});

describe('the 1.0 tool counter', () => {
  const settings = () => {
    const store = new Map<string, string>();
    return {
      store,
      getRaw: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, _options?: { publish?: boolean }) => void store.set(key, value)),
    };
  };

  it('counts in memory and writes once per flush, without publishing, adding to what is stored', async () => {
    const s = settings();
    s.store.set(LEGACY_TOOL_USE_KEY, JSON.stringify({ project_card_claim: { count: 5, last_called_at: '2026-12-01T00:00:00.000Z', last_host_id: 3 } }));
    const at = new Date('2026-12-15T10:00:00.000Z');
    const counter = new LegacyToolUseCounter(s, { flushMs: 60_000, now: () => at });
    counter.record('project_card_claim', 9);
    counter.record('project_card_claim', 9);
    counter.record('project_board_list', null);
    expect(s.set).not.toHaveBeenCalled();
    await counter.close();
    expect(s.set).toHaveBeenCalledTimes(1);
    expect(s.set.mock.calls[0]![2]).toEqual({ publish: false });
    expect(parseLegacyToolUse(s.store.get(LEGACY_TOOL_USE_KEY))).toEqual({
      project_card_claim: { count: 7, last_called_at: at.toISOString(), last_host_id: 9 },
      project_board_list: { count: 1, last_called_at: at.toISOString(), last_host_id: null },
    });
    await counter.close();
    expect(s.set).toHaveBeenCalledTimes(1);
  });

  it('writes a minute after the first call, on its own timer', async () => {
    vi.useFakeTimers();
    try {
      const s = settings();
      const counter = new LegacyToolUseCounter(s);
      counter.record('project_card_get', 2);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(s.set).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(s.set).toHaveBeenCalledTimes(1);
      expect(parseLegacyToolUse(s.store.get(LEGACY_TOOL_USE_KEY))).toMatchObject({ project_card_get: { count: 1, last_host_id: 2 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the counts when a write fails and writes them with the next flush', async () => {
    const s = settings();
    s.set.mockRejectedValueOnce(new Error('owner busy'));
    const errors: unknown[] = [];
    const counter = new LegacyToolUseCounter(s, { error: (error) => errors.push(error) });
    counter.record('project_todo_create', 1);
    await counter.flush();
    expect(errors).toHaveLength(1);
    expect(await counter.read()).toMatchObject({ project_todo_create: { count: 1 } });
    await counter.close();
    expect(parseLegacyToolUse(s.store.get(LEGACY_TOOL_USE_KEY))).toMatchObject({ project_todo_create: { count: 1 } });
  });

  it('keeps the newest call time and host when merging', () => {
    expect(
      mergeLegacyToolUse(
        { t: { count: 2, last_called_at: '2026-12-15T00:00:00.000Z', last_host_id: 1 } },
        { t: { count: 1, last_called_at: '2026-12-14T00:00:00.000Z', last_host_id: 2 } },
      ),
    ).toEqual({ t: { count: 3, last_called_at: '2026-12-15T00:00:00.000Z', last_host_id: 1 } });
    expect(parseLegacyToolUse('not json')).toEqual({});
  });
});

describe('a nullable enum in a tool schema', () => {
  const schema = { type: 'object', properties: { card_type: { type: ['string', 'null'], enum: ['bug', 'feature'] } }, additionalProperties: false };
  it('accepts null as the clearing value and still refuses a string outside the enum', () => {
    expect(checkArguments(schema, { card_type: null }, { enforce: true }).refusal).toBeFalsy();
    expect(checkArguments(schema, { card_type: 'bug' }, { enforce: true }).refusal).toBeFalsy();
    expect(checkArguments(schema, { card_type: 'chore' }, { enforce: true }).refusal).toMatch(/card_type/);
  });
});

describe('the companion board', () => {
  it('shows a card in the Questions lane as waiting', () => {
    const view = boardView({
      project: 'p',
      columns: [{ id: 'c', key: 'coding', title: 'Coding', cards: [{ id: 'k', number: 1, title: 'T', claim: null, ready: true, asking: true }, { id: 'l', number: 2, title: 'U', claim: null, ready: true }] }],
    });
    expect(view.columns[0]!.cards.map((card) => card.status)).toEqual(['waiting', 'open']);
  });
});
