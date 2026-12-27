/**
 * The free template: the lanes a manager edits, any lane to any lane, and
 * advisories instead of refusals. A role that does not match a lane, a WIP
 * limit exceeded or a dependency still open is recorded with the move and
 * returned to the caller; it never stops the move (the 1.0 board's contract).
 *
 * The lane presets and the pure helpers below came from the 1.0 project board
 * service, which re-exports them until it retires.
 */
import type { Json } from '../../../control-plane/commands.js';
import { fieldError } from '../errors.js';
import { actsAsManager } from '../principal.js';
import { ARCHIVE, NEXT, RESTORE } from '../constants.js';
import type { BoardStateView, ColumnRow } from '../model.js';
import type { BoardTemplate, EvaluateInput, SeedColumn, TransitionEvaluation } from './index.js';

/**
 * The seeded lanes, which must stay in step with the backfill in
 * `migrations/0026_add_project_board.sql`. They are duplicated rather than
 * shared because SQL cannot import TypeScript; `project-board.test.ts` pins the
 * two spellings against each other so a divergence fails the build.
 *
 * `ops` deliberately has no lane of its own — it is the role that acts on the
 * open ones, where `allowedRoles` is null.
 */
export interface SeededColumn {
  key: string;
  title: string;
  allowedRoles: string[] | null;
  next: string | null;
  isIntake?: boolean;
  isTerminal?: boolean;
  isBlocked?: boolean;
}

/**
 * The default lanes, and the ones migration 0026 seeds. Kept as the `software`
 * template rather than being renamed, because that is what every existing board
 * already has.
 */
export const SEEDED_COLUMNS: readonly SeededColumn[] = [
  { key: 'backlog', title: 'Backlog', allowedRoles: null, next: 'planning', isIntake: true },
  { key: 'planning', title: 'Planning', allowedRoles: ['plan'], next: 'coding' },
  { key: 'coding', title: 'Coding', allowedRoles: ['code'], next: 'review' },
  { key: 'review', title: 'Review', allowedRoles: ['review'], next: 'verifying' },
  { key: 'verifying', title: 'Verifying', allowedRoles: ['verify'], next: 'done' },
  { key: 'done', title: 'Done', allowedRoles: null, next: null, isTerminal: true },
  { key: 'blocked', title: 'Blocked', allowedRoles: null, next: null, isBlocked: true },
];

/**
 * Lane sets a project can be provisioned with.
 *
 * The default set is a software pipeline, and for infrastructure work it does
 * not fit: on the live `dns_switch_work` board every card sits in `backlog`,
 * `done` or `blocked`, and `planning`/`coding`/`review`/`verifying` are all
 * empty — not because the work had no stages, but because its stages were
 * discovery, a staged rollout and a canary, none of which those lanes name.
 * Columns were already per-project rows carrying `allowed_roles` and
 * `default_next_column_id`; only the seed was fixed.
 *
 * Roles stay the fleet-fixed five. A template chooses which lanes exist and who
 * is expected in each, not a new vocabulary — an agent that knows `plan` and
 * `verify` can work either board.
 */
export const BOARD_TEMPLATES: Readonly<Record<string, readonly SeededColumn[]>> = {
  software: SEEDED_COLUMNS,
  migration: [
    { key: 'backlog', title: 'Backlog', allowedRoles: null, next: 'discovery', isIntake: true },
    { key: 'discovery', title: 'Discovery', allowedRoles: ['plan'], next: 'plan' },
    { key: 'plan', title: 'Plan', allowedRoles: ['plan'], next: 'cutover' },
    { key: 'cutover', title: 'Cutover', allowedRoles: ['ops'], next: 'verify' },
    { key: 'verify', title: 'Verify', allowedRoles: ['verify'], next: 'done' },
    { key: 'done', title: 'Done', allowedRoles: null, next: null, isTerminal: true },
    { key: 'blocked', title: 'Blocked', allowedRoles: null, next: null, isBlocked: true },
  ],
};

export const DEFAULT_BOARD_TEMPLATE = 'software';

export function normalizeBoardTemplate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return DEFAULT_BOARD_TEMPLATE;
  const name = String(value).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(BOARD_TEMPLATES, name) ? name : null;
}

export function boardTemplateList(): string {
  return Object.keys(BOARD_TEMPLATES).join(', ');
}

/**
 * The cycle through `start`, as a list of card ids ending where it began, or
 * null. Depth-first with an on-stack marker: the stack at the moment an on-stack
 * node is reached again IS the cycle, which is what lets the error name it.
 */
export function findDependencyCycle(
  adjacency: Map<string, string[]>,
  start: string,
): string[] | null {
  const stack: string[] = [];
  const onStack = new Set<string>();
  const done = new Set<string>();

  const walk = (node: string): string[] | null => {
    if (onStack.has(node)) return [...stack.slice(stack.indexOf(node)), node];
    if (done.has(node)) return null;
    stack.push(node);
    onStack.add(node);
    for (const next of adjacency.get(node) ?? []) {
      const found = walk(next);
      if (found) return found;
    }
    stack.pop();
    onStack.delete(node);
    done.add(node);
    return null;
  };

  return walk(start);
}

export interface Advisory {
  code: string;
  message: string;
}

export interface AdvisoryColumn {
  key: string;
  title: string;
  allowedRoles: string[] | null;
  wipLimit: number | null;
}

/**
 * What is wrong with this move, without stopping it.
 *
 * A missing role produces nothing: admin moves from the console have no role to
 * declare, and advising on every one of them would train readers to ignore the
 * field. Only a role that was declared and does not match is worth saying out
 * loud, because that is a claim about capacity the board can check.
 */
export function columnAdvisories(input: {
  role: string | null;
  column: AdvisoryColumn;
  occupancy: number;
}): Advisory[] {
  const advisories: Advisory[] = [];
  const allowed = input.column.allowedRoles;
  if (input.role && allowed && allowed.length > 0 && !allowed.includes(input.role)) {
    advisories.push({
      code: 'role_not_allowed',
      message: `"${input.column.title}" expects ${allowed.join(' or ')}; this card was moved by ${input.role}.`,
    });
  }
  const limit = input.column.wipLimit;
  if (limit !== null && limit > 0 && input.occupancy + 1 > limit) {
    advisories.push({
      code: 'wip_limit_exceeded',
      message: `"${input.column.title}" has a WIP limit of ${limit} and would hold ${input.occupancy + 1}.`,
    });
  }
  return advisories;
}

export interface ReleaseColumn {
  id: string;
  defaultNextColumnId: string | null;
}

/**
 * Where a released card lands. Precedence, highest first:
 *
 *   1. a column the caller named — an explicit instruction always wins
 *   2. `resolution: 'handoff'` — stay put, because a handoff means somebody else
 *      picks this card up where it is, not that the work advanced
 *   3. `resolution: 'blocked'` — the blocked lane
 *   4. `resolution: 'done'` — the terminal lane
 *   5. the current column's `default_next_column_id` — the auto-advance, which
 *      is what a bare release does
 *   6. the current column, when the chain ends there
 *
 * This exact order is repeated in `project_card_release`'s tool description. An
 * agent that has to guess it will guess wrong, and a card that silently did not
 * move is the kind of wrong nobody notices until the board is stale.
 */
export function resolveReleaseTarget(input: {
  current: ReleaseColumn;
  requestedColumnId: string | null;
  resolution: CardResolution | null;
  terminalColumnId: string | null;
  blockedColumnId: string | null;
}): string {
  if (input.requestedColumnId) return input.requestedColumnId;
  if (input.resolution === 'handoff') return input.current.id;
  if (input.resolution === 'blocked' && input.blockedColumnId) return input.blockedColumnId;
  if (input.resolution === 'done' && input.terminalColumnId) return input.terminalColumnId;
  return input.current.defaultNextColumnId ?? input.current.id;
}

export const CARD_RESOLUTIONS = ['done', 'blocked', 'handoff'] as const;
export type CardResolution = (typeof CARD_RESOLUTIONS)[number];

export function normalizeResolution(value: unknown): CardResolution | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  return (CARD_RESOLUTIONS as readonly string[]).includes(text) ? (text as CardResolution) : null;
}

// ── the template ─────────────────────────────────────────────────────────────

const kindOf = (column: SeededColumn): SeedColumn['kind'] =>
  column.isIntake ? 'intake' : column.isTerminal ? 'terminal' : column.isBlocked ? 'blocked' : 'work';

/** Unfinished dependencies of a card: those neither archived nor in a terminal lane. */
export function unmetDependencies(view: BoardStateView, cardId: string): { id: string; number: number; title: string }[] {
  const open: { id: string; number: number; title: string }[] = [];
  for (const edge of view.table('boardCardDeps').by('cardId', cardId)) {
    const dependency = view.table('boardCards').get(edge.dependsOnCardId);
    if (!dependency || dependency.archivedAt) continue; // A dangling edge counts as satisfied.
    const column = view.table('boardColumns').get(dependency.columnId);
    if (column?.kind === 'terminal') continue;
    open.push({ id: dependency.id, number: dependency.number, title: dependency.title });
  }
  return open.sort((a, b) => a.number - b.number);
}

function refused(input: EvaluateInput, rule: string, label: string, message: string, next_step?: string): TransitionEvaluation {
  return {
    to: input.to,
    rule,
    label,
    allowed: false,
    missing: [fieldError('to', 'locked', message, next_step)],
    advisories: [],
    target: null,
    reopens: false,
    params: [],
  };
}

function moveTo(input: EvaluateInput, target: ColumnRow, rule: string, label: string): TransitionEvaluation {
  const occupancy = input.view
    .table('boardCards')
    .by('boardId', input.board.id)
    .filter((card) => card.columnId === target.id && !card.archivedAt && card.id !== input.card.id).length;
  const advisories: Advisory[] = columnAdvisories({
    role: input.leaseRole,
    column: {
      key: target.columnKey,
      title: target.title,
      allowedRoles: Array.isArray(target.allowedRoles) ? (target.allowedRoles as string[]) : null,
      wipLimit: target.wipLimit,
    },
    occupancy,
  });
  if (target.kind === 'terminal') {
    const unmet = unmetDependencies(input.view, input.card.id);
    if (unmet.length)
      advisories.push({
        code: 'depends_unmet',
        message: `This card waits on ${unmet.map((card) => '#' + card.number).join(', ')}, which ${unmet.length === 1 ? 'is' : 'are'} not done.`,
      });
  }
  return {
    to: input.to,
    rule,
    label,
    allowed: true,
    missing: [],
    advisories,
    target: { kind: 'column', columnId: target.id },
    reopens: false,
    params: [],
  };
}

function evaluate(input: EvaluateInput): TransitionEvaluation {
  const { view, board, card, column, actor } = input;
  if (!actsAsManager(actor))
    return refused(input, 'move', 'Move', 'Only managers and agents move cards on this board.');
  const columns = view.table('boardColumns').by('boardId', board.id);
  if (card.archivedAt) {
    if (input.to !== RESTORE)
      return refused(input, 'move', 'Move', 'The card is archived.', 'Restore it first (to: "restore").');
    const back =
      (card.archivedFromColumnId ? columns.find((row) => row.id === card.archivedFromColumnId) : undefined) ??
      [...columns].sort((a, b) => a.position - b.position).find((row) => row.kind === 'intake') ??
      [...columns].sort((a, b) => a.position - b.position)[0];
    if (!back) return refused(input, 'restore', 'Restore', 'The board has no lane to restore the card into.');
    return { ...moveTo({ ...input }, back, 'restore', 'Restore'), target: { kind: 'restore', columnId: back.id } };
  }
  if (input.to === RESTORE) return refused(input, 'restore', 'Restore', 'The card is not archived.');
  if (input.to === ARCHIVE)
    return {
      to: input.to,
      rule: 'archive',
      label: 'Archive',
      allowed: true,
      missing: [],
      advisories: [],
      target: { kind: 'archive', archiveKind: 'archived' },
      reopens: false,
      params: [{ key: 'reason', required: false, description: 'Why the card is archived.' }],
    };
  if (input.to === NEXT) {
    const next = column.defaultNextColumnId ? columns.find((row) => row.id === column.defaultNextColumnId) : undefined;
    if (!next)
      return refused(input, 'next', 'Next lane', `"${column.title}" has no next lane.`, 'Name the lane to move to.');
    return moveTo(input, next, 'next', `Move to ${next.title}`);
  }
  const target = columns.find((row) => row.columnKey === input.to);
  if (!target)
    return {
      ...refused(input, 'move', 'Move', `This board has no lane "${input.to}".`, 'Read board_get for the lane keys.'),
      missing: [fieldError('to', 'format', `This board has no lane "${input.to}".`, 'Read board_get for the lane keys.')],
    };
  if (target.id === column.id) return refused(input, 'move', 'Move', `The card is already in "${target.title}".`);
  return moveTo(input, target, 'move', `Move to ${target.title}`);
}

export const freeTemplate: BoardTemplate = {
  name: 'free',
  lanesEditable: true,
  seedColumns(preset) {
    const lanes = BOARD_TEMPLATES[preset ?? DEFAULT_BOARD_TEMPLATE] ?? SEEDED_COLUMNS;
    return lanes.map((lane) => ({
      key: lane.key,
      title: lane.title,
      meaning: null,
      kind: kindOf(lane),
      allowedRoles: lane.allowedRoles,
      next: lane.next,
      wipLimit: null,
      color: null,
      userWritable: Boolean(lane.isIntake),
      templateLocked: false,
    }));
  },
  evaluate,
  list(input) {
    // As on an evidence board: a move this caller's role never takes is not one of theirs.
    if (!actsAsManager(input.actor)) return [];
    const columns = [...input.view.table('boardColumns').by('boardId', input.board.id)].sort((a, b) => a.position - b.position);
    const targets = input.card.archivedAt
      ? [RESTORE]
      : [...columns.filter((row) => row.id !== input.column.id).map((row) => row.columnKey), ARCHIVE];
    return targets.map((to) => evaluate({ ...input, to, params: {}, correction: false }));
  },
  rules(columns) {
    return {
      template: 'free',
      enforce_rules: false,
      lanes: columns.map((column) => ({
        key: column.columnKey,
        title: column.title,
        kind: column.kind,
        allowed_roles: (column.allowedRoles as Json) ?? null,
        wip_limit: column.wipLimit,
      })),
      transitions: [
        {
          rule: 'move',
          from: '*',
          to: '*',
          roles: ['manage', 'agent'],
          requires: [],
          description:
            'Any lane to any lane. A role that does not match the lane, a WIP limit exceeded or an open dependency is returned as an advisory and recorded; it never refuses the move.',
        },
        { rule: 'next', from: '*', to: 'next', roles: ['manage', 'agent'], requires: [], description: "The lane's default next lane." },
        { rule: 'archive', from: '*', to: ARCHIVE, roles: ['manage', 'agent'], requires: [], description: 'Archive the card; it becomes read-only.' },
        { rule: 'restore', from: ARCHIVE, to: RESTORE, roles: ['manage', 'agent'], requires: [], description: 'Back into the lane it was archived from.' },
      ],
    };
  },
};
