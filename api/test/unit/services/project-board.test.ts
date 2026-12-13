/**
 * The project board's pure decision logic, which is where a mistake would be
 * SILENT rather than loud.
 *
 * Everything that needs stored cards — who gets a claim, that two concurrent
 * claims resolve to one winner, that an expired claim is taken back, that card
 * events reach `project_changes` — lives in
 * `test/integration/project-board/project-board.test.ts` instead.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BOARD_TEMPLATES,
  CARD_RESOLUTIONS,
  DEFAULT_BOARD_TEMPLATE,
  SEEDED_COLUMNS,
  claimIsLive,
  columnAdvisories,
  findDependencyCycle,
  normalizeBoardTemplate,
  normalizeCardRef,
  normalizeDependsOn,
  normalizeDueAt,
  normalizeResolution,
  resolveReleaseTarget,
} from '../../../src/services/project-board.js';
import {
  isProjectBoardRole,
  normalizeProjectBoardRole,
  PROJECT_BOARD_ROLES,
} from '../../../src/services/project-board-roles.js';

describe('claimIsLive', () => {
  it('holds from the claim until its release, whatever the clock says', () => {
    expect(claimIsLive({ claimedAt: null, claimReleasedAt: null })).toBe(false);
    expect(claimIsLive({ claimedAt: '2026-01-01T00:00:00Z', claimReleasedAt: null })).toBe(true);
    expect(claimIsLive({ claimedAt: '2026-01-01T00:00:00Z', claimReleasedAt: '2026-01-01T00:10:00Z' })).toBe(false);
  });
});

describe('columnAdvisories', () => {
  const lane = { key: 'coding', title: 'Coding', allowedRoles: ['code'], wipLimit: null };

  it('says nothing when the role matches', () => {
    expect(columnAdvisories({ role: 'code', column: lane, occupancy: 0 })).toEqual([]);
  });

  it('advises, and never refuses, when the role does not match', () => {
    const advisories = columnAdvisories({ role: 'plan', column: lane, occupancy: 0 });
    expect(advisories.map((a) => a.code)).toEqual(['role_not_allowed']);
    expect(advisories[0]!.message).toContain('Coding');
  });

  it('says nothing for an open lane', () => {
    const open = { ...lane, allowedRoles: null };
    expect(columnAdvisories({ role: 'plan', column: open, occupancy: 0 })).toEqual([]);
  });

  // The console has no role to declare. Advising on every operator move would
  // train readers to ignore the field.
  it('says nothing when no role was declared', () => {
    expect(columnAdvisories({ role: null, column: lane, occupancy: 0 })).toEqual([]);
  });

  it('allows a lane at its limit and advises only once it would exceed it', () => {
    const limited = { ...lane, wipLimit: 3 };
    expect(columnAdvisories({ role: 'code', column: limited, occupancy: 1 })).toEqual([]);
    expect(columnAdvisories({ role: 'code', column: limited, occupancy: 2 })).toEqual([]);
    const over = columnAdvisories({ role: 'code', column: limited, occupancy: 3 });
    expect(over.map((a) => a.code)).toEqual(['wip_limit_exceeded']);
  });

  // A release auto-advances into the next lane, which belongs to a different
  // role by construction. The service passes no role there for exactly this
  // reason; if it ever passes the holder's role again, a role advisory fires on
  // every healthy handoff and readers learn to ignore the whole field.
  it('says nothing about a role on a handoff into the next role\'s lane', () => {
    const review = { key: 'review', title: 'Review', allowedRoles: ['review'], wipLimit: 2 };
    expect(columnAdvisories({ role: null, column: review, occupancy: 0 })).toEqual([]);
    // …but a genuine WIP problem still surfaces, role or no role.
    expect(columnAdvisories({ role: null, column: review, occupancy: 2 }).map((a) => a.code)).toEqual([
      'wip_limit_exceeded',
    ]);
  });

  it('reports both problems at once', () => {
    const limited = { ...lane, wipLimit: 1 };
    const advisories = columnAdvisories({ role: 'plan', column: limited, occupancy: 5 });
    expect(advisories.map((a) => a.code)).toEqual(['role_not_allowed', 'wip_limit_exceeded']);
  });
});

describe('resolveReleaseTarget', () => {
  const current = { id: 'col-coding', defaultNextColumnId: 'col-review' };
  const base = {
    current,
    requestedColumnId: null,
    resolution: null,
    terminalColumnId: 'col-done',
    blockedColumnId: 'col-blocked',
  } as const;

  it('auto-advances a bare release to the next column', () => {
    expect(resolveReleaseTarget({ ...base })).toBe('col-review');
  });

  it('prefers an explicitly named column over everything else', () => {
    expect(
      resolveReleaseTarget({ ...base, requestedColumnId: 'col-planning', resolution: 'done' }),
    ).toBe('col-planning');
  });

  // A handoff means somebody else picks the card up where it is, not that the
  // work advanced. Auto-advancing here would skip a stage nobody did.
  it('leaves a handoff exactly where it is', () => {
    expect(resolveReleaseTarget({ ...base, resolution: 'handoff' })).toBe('col-coding');
  });

  it('sends a blocked release to the blocked lane', () => {
    expect(resolveReleaseTarget({ ...base, resolution: 'blocked' })).toBe('col-blocked');
  });

  it('sends a done release to the terminal lane, not merely to the next one', () => {
    expect(resolveReleaseTarget({ ...base, resolution: 'done' })).toBe('col-done');
  });

  it('stays put when the chain ends here', () => {
    const last = { id: 'col-done', defaultNextColumnId: null };
    expect(resolveReleaseTarget({ ...base, current: last })).toBe('col-done');
  });

  // A board whose blocked lane an operator removed must still release.
  it('falls through to the auto-advance when the named lane does not exist', () => {
    expect(resolveReleaseTarget({ ...base, resolution: 'blocked', blockedColumnId: null })).toBe(
      'col-review',
    );
  });
});

describe('normalizeCardRef', () => {
  it.each([
    ['17', { id: null, number: 17 }],
    [17, { id: null, number: 17 }],
    ['#17', { id: null, number: 17 }],
    ['  42 ', { id: null, number: 42 }],
    ['3f2504e0-4f89-41d3-9a0c-0305e82c3301', { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', number: null }],
    ['3F2504E0-4F89-41D3-9A0C-0305E82C3301', { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', number: null }],
  ])('resolves %o', (input, expected) => {
    expect(normalizeCardRef(input)).toEqual(expected);
  });

  // Nothing here may resolve to card 0 or card NaN: the caller turns a double
  // null into a ValidationError, and a guess would silently address the wrong
  // card or none at all.
  it.each([['seventeen'], [''], ['   '], [null], [undefined], [0], [-4], [1.5], [{}]])(
    'refuses to guess at %o',
    (input) => {
      expect(normalizeCardRef(input)).toEqual({ id: null, number: null });
    },
  );
});

describe('normalizeProjectBoardRole', () => {
  it('accepts every fleet role, case- and space-insensitively', () => {
    for (const role of PROJECT_BOARD_ROLES) {
      expect(normalizeProjectBoardRole(` ${role.toUpperCase()} `)).toBe(role);
      expect(isProjectBoardRole(role)).toBe(true);
    }
  });

  // Unlike a feedback type, an unknown role must NOT fall back to a default:
  // the value is recorded as a fact about what an agent said it was doing, and
  // every advisory computed from it would inherit the guess.
  it.each([['builder'], ['coding'], [''], [null], [undefined], [42]])(
    'returns null for %o rather than guessing',
    (input) => {
      expect(normalizeProjectBoardRole(input)).toBeNull();
    },
  );
});

describe('normalizeResolution', () => {
  it('accepts each resolution', () => {
    for (const resolution of CARD_RESOLUTIONS) {
      expect(normalizeResolution(resolution.toUpperCase())).toBe(resolution);
    }
  });

  it.each([['finished'], ['']])('returns null for %o', (input) => {
    expect(normalizeResolution(input)).toBeNull();
  });

  it('treats an absent resolution as absent, not as an error', () => {
    expect(normalizeResolution(undefined)).toBeNull();
    expect(normalizeResolution(null)).toBeNull();
  });
});

/**
 * `SEEDED_COLUMNS` provisions a board created after migration 0026 ran; the
 * migration's own `INSERT … SELECT` provisions every board that predates it.
 * They are two spellings of one list — SQL cannot import TypeScript — so a
 * divergence would give projects different boards depending on when they were
 * created, silently, and only visibly much later.
 */
describe('the seeded lanes match migration 0026', () => {
  const sql = readFileSync(
    resolve(import.meta.dirname, '../../../src/db/migrations/0026_add_project_board.sql'),
    'utf8',
  );

  /** The block a `JOIN ( … ) AS <alias>` wraps, so the two seed lists cannot cross-match. */
  const derivedTable = (alias: string): string => {
    const end = sql.indexOf(`) AS ${alias}`);
    expect(end, `no derived table aliased ${alias}`).toBeGreaterThan(-1);
    return sql.slice(sql.lastIndexOf('JOIN (', end), end);
  };

  it('seeds the same keys, in the same order, with the same flags', () => {
    const seeded = [...derivedTable('seed').matchAll(/SELECT '([a-z]+)'/g)].map((match) => match[1]);
    expect(seeded).toEqual(SEEDED_COLUMNS.map((column) => column.key));
  });

  it('chains the same successors', () => {
    const chain = [...derivedTable('chain').matchAll(/SELECT '([a-z]+)'\s+AS from_key, '([a-z]+)'|SELECT '([a-z]+)',\s+'([a-z]+)'/g)].map(
      (match) => [match[1] ?? match[3], match[2] ?? match[4]] as const,
    );
    const expected = SEEDED_COLUMNS.filter((column) => column.next).map(
      (column) => [column.key, column.next] as const,
    );
    expect(chain).toEqual(expected);
  });

  it('declares exactly one intake, one terminal and one blocked lane', () => {
    expect(SEEDED_COLUMNS.filter((column) => column.isIntake)).toHaveLength(1);
    expect(SEEDED_COLUMNS.filter((column) => column.isTerminal)).toHaveLength(1);
    expect(SEEDED_COLUMNS.filter((column) => column.isBlocked)).toHaveLength(1);
  });

  // Every gated lane must name a role that exists, or a board ships advising
  // against a vocabulary nobody can satisfy.
  it('gates lanes only on roles the fleet vocabulary declares', () => {
    for (const column of SEEDED_COLUMNS) {
      for (const role of column.allowedRoles ?? []) {
        expect(isProjectBoardRole(role), `${column.key} expects "${role}"`).toBe(true);
      }
    }
  });
});

/**
 * The same structural rules for every template, not just the seeded one. A
 * template is chosen at `project_create` and provisioned once, so a malformed
 * one is not a bad render — it is a board that can never be fixed without SQL.
 */
describe('board templates', () => {
  it('still has the software template migration 0026 seeds, under its own name', () => {
    expect(BOARD_TEMPLATES[DEFAULT_BOARD_TEMPLATE]).toBe(SEEDED_COLUMNS);
    expect(DEFAULT_BOARD_TEMPLATE).toBe('software');
  });

  for (const [name, columns] of Object.entries(BOARD_TEMPLATES)) {
    describe(name, () => {
      it('declares exactly one intake, one terminal and one blocked lane', () => {
        expect(columns.filter((column) => column.isIntake)).toHaveLength(1);
        expect(columns.filter((column) => column.isTerminal)).toHaveLength(1);
        expect(columns.filter((column) => column.isBlocked)).toHaveLength(1);
      });

      it('gates lanes only on roles the fleet vocabulary declares', () => {
        for (const column of columns) {
          for (const role of column.allowedRoles ?? []) {
            expect(isProjectBoardRole(role), `${name}.${column.key} expects "${role}"`).toBe(true);
          }
        }
      });

      it('chains every successor to a lane that exists', () => {
        const keys = new Set(columns.map((column) => column.key));
        for (const column of columns) {
          if (column.next) expect(keys, `${name}.${column.key} → ${column.next}`).toContain(column.next);
        }
      });

      it('reaches the terminal lane from intake, so release can advance a card to done', () => {
        const byKey = new Map(columns.map((column) => [column.key, column]));
        let at = columns.find((column) => column.isIntake)!;
        const seen = new Set<string>();
        while (at.next && !seen.has(at.key)) {
          seen.add(at.key);
          at = byKey.get(at.next)!;
        }
        expect(at.isTerminal, `${name} intake chain ends at ${at.key}`).toBe(true);
      });

      it('uses unique keys', () => {
        expect(new Set(columns.map((column) => column.key)).size).toBe(columns.length);
      });
    });
  }

  it('resolves the spellings a caller reaches for, and refuses the rest', () => {
    expect(normalizeBoardTemplate(undefined)).toBe('software');
    expect(normalizeBoardTemplate('')).toBe('software');
    expect(normalizeBoardTemplate(' Migration ')).toBe('migration');
    expect(normalizeBoardTemplate('kanban')).toBeNull();
  });
});

describe('due dates', () => {
  it('normalizes to the second-precision spelling the rest of the schema uses', () => {
    expect(normalizeDueAt('2026-10-15T22:00:00Z')).toBe('2026-10-15T22:00:00Z');
    expect(normalizeDueAt('2026-10-15T22:00:00.123Z')).toBe('2026-10-15T22:00:00Z');
    // An offset is a valid instant; it is stored as the UTC one it names.
    expect(normalizeDueAt('2026-10-16T00:00:00+02:00')).toBe('2026-10-15T22:00:00Z');
  });

  it('clears on null and empty, so a date can be taken off a card', () => {
    expect(normalizeDueAt(null)).toBeNull();
    expect(normalizeDueAt('')).toBeNull();
    expect(normalizeDueAt(undefined)).toBeNull();
  });

  it('refuses what it cannot compare, rather than storing it', () => {
    expect(() => normalizeDueAt('next tuesday')).toThrow(/RFC3339/);
    expect(() => normalizeDueAt('soon')).toThrow(/RFC3339/);
  });
});

describe('depends_on', () => {
  it('reads card numbers in the spellings the board already accepts elsewhere', () => {
    expect(normalizeDependsOn([2, 3, 4])).toEqual([2, 3, 4]);
    expect(normalizeDependsOn(['#2', '3'])).toEqual([2, 3]);
  });

  it('dedupes while keeping the order given', () => {
    expect(normalizeDependsOn([4, 2, 4, 3, 2])).toEqual([4, 2, 3]);
  });

  it('distinguishes "not mentioned" from "cleared"', () => {
    // undefined means the caller did not touch dependencies; null and [] mean
    // remove them. Conflating the two would make every card update wipe them.
    expect(normalizeDependsOn(undefined)).toBeNull();
    expect(normalizeDependsOn(null)).toEqual([]);
    expect(normalizeDependsOn([])).toEqual([]);
  });

  it('refuses anything that is not a positive card number', () => {
    expect(() => normalizeDependsOn([0])).toThrow(/positive card numbers/);
    expect(() => normalizeDependsOn([-1])).toThrow(/positive card numbers/);
    expect(() => normalizeDependsOn([1.5])).toThrow(/positive card numbers/);
    expect(() => normalizeDependsOn(['nope'])).toThrow(/positive card numbers/);
    expect(() => normalizeDependsOn('2,3')).toThrow(/must be an array/);
  });
});

describe('findDependencyCycle', () => {
  const graph = (edges: Record<string, string[]>) => new Map(Object.entries(edges));

  it('finds nothing in a chain', () => {
    expect(findDependencyCycle(graph({ a: ['b'], b: ['c'], c: [] }), 'a')).toBeNull();
  });

  it('finds nothing in a diamond, which is not a cycle', () => {
    expect(findDependencyCycle(graph({ a: ['b', 'c'], b: ['d'], c: ['d'], d: [] }), 'a')).toBeNull();
  });

  it('names the whole chain, which is what makes the error actionable', () => {
    expect(findDependencyCycle(graph({ a: ['b'], b: ['c'], c: ['a'] }), 'a')).toEqual(['a', 'b', 'c', 'a']);
  });

  it('catches a card depending on itself', () => {
    expect(findDependencyCycle(graph({ a: ['a'] }), 'a')).toEqual(['a', 'a']);
  });

  it('catches a cycle that does not run through the starting card', () => {
    expect(findDependencyCycle(graph({ a: ['b'], b: ['c'], c: ['b'] }), 'a')).toEqual(['b', 'c', 'b']);
  });
});
