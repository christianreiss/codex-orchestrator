/**
 * Board templates. A template decides which lanes a new board gets and which
 * transitions a card may take; the transition machinery, leases, revisions
 * and the feed are the same for every template.
 *
 *   free      editable lanes, any lane to any lane, advisories never refuse
 *   evidence  fixed lanes and rules, evidence per card version
 *
 * A template's `evaluate` never throws for a refused transition: it returns
 * `allowed: false` with the missing requirements as field errors, so the same
 * answer serves the transition itself, `allowed_actions` and dry-runs.
 */
import type { Json } from '../../../control-plane/commands.js';
import type { FieldError } from '../errors.js';
import { BoardError } from '../errors.js';
import type { BoardActor } from '../principal.js';
import type { BoardCommand, BoardRow, BoardStateView, CardRow, ColumnRow } from '../model.js';
import type { BoardTemplateName } from '../constants.js';
import { freeTemplate } from './free.js';
import { evidenceTemplate } from './evidence.js';

export interface Advisory {
  code: string;
  message: string;
}

export interface SeedColumn {
  key: string;
  title: string;
  meaning: string | null;
  kind: 'intake' | 'work' | 'terminal' | 'blocked';
  allowedRoles: string[] | null;
  /** The key of the lane a bare release advances to. */
  next: string | null;
  wipLimit: number | null;
  color: string | null;
  userWritable: boolean;
  templateLocked: boolean;
}

export type TransitionTarget =
  | { kind: 'column'; columnId: string }
  | { kind: 'archive'; archiveKind: string }
  | { kind: 'restore'; columnId: string };

export interface ParamSpec {
  key: string;
  /**
   * `on_behalf`: required when the actor records the act for someone else, which
   * is every actor but a console user acting for themselves (`recordsOnBehalf`).
   */
  required: boolean | 'on_behalf';
  description: string;
}

/** What a transition records besides the move (the evidence template's releases, acceptances and reasons). */
export interface TransitionEffects {
  /** Merged into the move event's data: the ids of the rows recorded. */
  data: Record<string, unknown>;
  /** Further events, staged after the move with the card's new revision. */
  events: { type: string; entityType: string; entityId: string; data: Record<string, unknown> }[];
}

export interface TransitionEvaluation {
  /** What the caller asked for: a lane key, `archive`, `restore` or `next`. */
  to: string;
  rule: string;
  label: string;
  allowed: boolean;
  /** Why it is refused, each with the next step. */
  missing: FieldError[];
  /** Advisory notes that never refuse (free boards). */
  advisories: Advisory[];
  target: TransitionTarget | null;
  /** A reopen starts a new card version: older evidence stops counting. */
  reopens: boolean;
  params: ParamSpec[];
  /**
   * Stages the rows an allowed transition records, against the card as it was
   * before the move (so a reopen's rows keep the old cycle). Runs only after
   * the evaluation allowed the move, and never refuses: every check belongs in
   * `evaluate`, so a dry-run refuses exactly what the real call refuses.
   */
  effects?: (command: BoardCommand, card: CardRow) => TransitionEffects;
}

export interface EvaluateInput {
  view: BoardStateView;
  board: BoardRow;
  card: CardRow;
  column: ColumnRow;
  to: string;
  params: Record<string, unknown>;
  actor: BoardActor;
  /** The role the acting lease declared, for lane advisories. */
  leaseRole: string | null;
  /** A manager's deliberate move outside the rules, with a reason. */
  correction: boolean;
}

export interface BoardTemplate {
  readonly name: BoardTemplateName;
  /** The lanes a new board starts with. */
  seedColumns(preset: string | null): SeedColumn[];
  /** May lanes be added, removed or re-keyed? */
  readonly lanesEditable: boolean;
  evaluate(input: EvaluateInput): TransitionEvaluation;
  /** Every transition the card could take, allowed or not. */
  list(input: Omit<EvaluateInput, 'to' | 'params' | 'correction'>): TransitionEvaluation[];
  /** Machine-readable rules (`board_rules`). */
  rules(columns: readonly ColumnRow[]): Json;
}

/** The registered templates. */
const TEMPLATES = new Map<string, BoardTemplate>([
  [freeTemplate.name, freeTemplate],
  [evidenceTemplate.name, evidenceTemplate],
]);

export function registerBoardTemplate(template: BoardTemplate): void {
  TEMPLATES.set(template.name, template);
}

export function boardTemplate(name: string): BoardTemplate {
  const template = TEMPLATES.get(name);
  if (!template)
    throw new BoardError('precondition_failed', `The board template "${name}" is not available in this release.`, {
      details: { template: name, available: [...TEMPLATES.keys()] },
    });
  return template;
}

export function availableTemplates(): string[] {
  return [...TEMPLATES.keys()];
}
