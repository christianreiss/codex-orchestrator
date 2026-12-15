/**
 * The evidence template: fixed lanes, fixed rules and evidence per card
 * version. The rules are data (`TRANSITIONS`, `CORRECTION_RULE`), and one
 * evaluator serves the transition itself, `allowed_actions` and `board_rules`.
 *
 * Requirements are checked when a card moves, never when it is created,
 * commented on or answered. What never happens by itself:
 *   - no question action moves a card (the Questions lane is derived);
 *   - a commit or merge is no proof of production: `release` needs an explicit
 *     `production_confirmed` and the version that is live;
 *   - an acceptance is never generated: an agent (or any actor that is not a
 *     console user accepting for themselves) records one only by quoting the
 *     customer's actual feedback in `params.note`.
 *
 * Roles: the original board's administrator is a manager or an agent here
 * (`actsAsManager`); its user, the customer, is a participant, who may accept
 * or return work in the test lane and nothing else. Who accepts for whom is
 * not a role question: every console user accepts for themselves (basis
 * `customer`), an agent records the customer's acceptance (basis `recorded`).
 */
import type { Json } from '../../../control-plane/commands.js';
import { fieldError, type FieldError } from '../errors.js';
import { actsAsManager, type BoardActor } from '../principal.js';
import { ARCHIVE, LIMITS, NEXT, RESTORE } from '../constants.js';
import type { BoardCommand, BoardStateView, CardRow, ColumnRow } from '../model.js';
import {
  addQaResult,
  addTestNote,
  currentAcceptance,
  currentQa,
  currentRelease,
  evidenceEventData,
  recordEvidence,
  registerEvidenceKind,
  verificationState,
  type EvidenceRow,
} from '../evidence.js';
import type { BoardTemplate, EvaluateInput, ParamSpec, SeedColumn, TransitionEffects, TransitionEvaluation } from './index.js';

/** The fixed lanes, in board order. Titles, WIP limits and colours are editable; keys and rules are not. */
export const EVIDENCE_LANES = ['open', 'in_progress', 'done', 'to_test', 'accepted', 'qa'] as const;
export type EvidenceLane = (typeof EVIDENCE_LANES)[number];
type Location = EvidenceLane | typeof ARCHIVE;

const SEED: readonly SeedColumn[] = [
  { key: 'open', title: 'Open', meaning: 'Intake: new reports and tasks, still editable.', kind: 'intake', next: 'in_progress', userWritable: true },
  { key: 'in_progress', title: 'In progress', meaning: 'Development is under way.', kind: 'work', next: 'done', userWritable: false },
  { key: 'done', title: 'Done', meaning: 'Implemented, not yet live in production for testing.', kind: 'work', next: 'to_test', userWritable: false },
  {
    key: 'to_test',
    title: 'To test',
    meaning: 'The change is actually live in production and ready for the customer to test.',
    kind: 'work',
    next: 'accepted',
    userWritable: true,
  },
  { key: 'accepted', title: 'Accepted', meaning: 'The customer accepted it; QA is pending.', kind: 'work', next: 'qa', userWritable: false },
  { key: 'qa', title: 'QA', meaning: 'The final check.', kind: 'work', next: null, userWritable: false },
].map((lane) => ({ ...lane, kind: lane.kind as SeedColumn['kind'], allowedRoles: null, wipLimit: null, color: null, templateLocked: true }));

/** Who may take a rule: managers and agents, or participants (the customer). */
type RuleRole = 'manager' | 'participant';
const ROLE_NAMES: Readonly<Record<RuleRole, string[]>> = { manager: ['manage', 'agent'], participant: ['participate'] };

export type RequirementKey = 'type' | 'problem' | 'goal' | 'solution' | 'verification' | 'current_release' | 'current_acceptance' | 'qa_passed';
export type ParamKey = 'production_confirmed' | 'release_version' | 'feedback' | 'reason' | 'finding' | 'note';

interface RuleParam extends ParamSpec {
  key: ParamKey;
}

export interface TransitionRule {
  id: string;
  label: string;
  from: readonly Location[];
  to: Location;
  roles: readonly RuleRole[];
  requires: readonly RequirementKey[];
  params: readonly RuleParam[];
  /** A reopen starts a new version: earlier evidence stops counting. */
  reopens: boolean;
  description: string;
}

const MANAGERS: readonly RuleRole[] = ['manager'];
const EVERYONE: readonly RuleRole[] = ['manager', 'participant'];

export const TRANSITIONS: readonly TransitionRule[] = [
  {
    id: 'start',
    label: 'Start development',
    from: ['open'],
    to: 'in_progress',
    roles: MANAGERS,
    requires: ['type', 'problem', 'goal'],
    params: [],
    reopens: false,
    description: 'Open → In progress. Needs the type, the problem and the goal.',
  },
  {
    id: 'done',
    label: 'Implementation finished',
    from: ['in_progress'],
    to: 'done',
    roles: MANAGERS,
    requires: ['solution', 'verification'],
    params: [],
    reopens: false,
    description: 'In progress → Done. Needs the solution and a verification of the current version.',
  },
  {
    id: 'release',
    label: 'Live in production – to test',
    from: ['done'],
    to: 'to_test',
    roles: MANAGERS,
    requires: ['solution', 'verification'],
    params: [
      {
        key: 'production_confirmed',
        required: true,
        description: 'Explicit confirmation (true) that the change is available in production. A commit alone is not enough.',
      },
      { key: 'release_version', required: true, description: 'The release or build version that is live in production.' },
      { key: 'note', required: false, description: 'An optional note on the release.' },
    ],
    reopens: false,
    description: 'Done → To test, with the production confirmation and the release version.',
  },
  {
    id: 'accept',
    label: 'Accept',
    from: ['to_test'],
    to: 'accepted',
    roles: EVERYONE,
    requires: ['current_release'],
    params: [
      {
        key: 'note',
        required: 'on_behalf',
        description:
          'Required when an agent records the acceptance for the customer: quote the customer feedback or instruction that actually exists. Never invent customer statements. A console user accepting for themselves needs none.',
      },
    ],
    reopens: false,
    description: 'To test → Accepted (the customer accepts).',
  },
  {
    id: 'test_failed',
    label: 'Report a problem – back to Open',
    from: ['to_test'],
    to: 'open',
    roles: EVERYONE,
    requires: [],
    params: [{ key: 'feedback', required: true, description: '"What does not work yet?" Required.' }],
    reopens: true,
    description: 'To test → Open with the problem described. The feedback and the move are saved together.',
  },
  {
    id: 'start_qa',
    label: 'Start QA',
    from: ['accepted'],
    to: 'qa',
    roles: MANAGERS,
    requires: ['current_acceptance'],
    params: [],
    reopens: false,
    description: 'Accepted → QA.',
  },
  {
    id: 'qa_passed',
    label: 'QA passed – archive',
    from: ['qa'],
    to: ARCHIVE,
    roles: MANAGERS,
    requires: ['qa_passed'],
    params: [],
    reopens: false,
    description: 'QA → Archive after a documented passed QA result for the current version (board_evidence_add kind qa, result passed).',
  },
  {
    id: 'qa_failed',
    label: 'QA failed – back to Open',
    from: ['qa'],
    to: 'open',
    roles: MANAGERS,
    requires: [],
    params: [{ key: 'finding', required: true, description: 'The documented QA finding. It is saved as a failed QA result.' }],
    reopens: true,
    description: 'QA → Open with the finding.',
  },
  {
    id: 'abort',
    label: 'Abort development',
    from: ['in_progress', 'done'],
    to: 'open',
    roles: MANAGERS,
    requires: [],
    params: [{ key: 'reason', required: true, description: 'Why development is aborted.' }],
    reopens: true,
    description: 'In progress or Done → Open, with a reason.',
  },
  {
    id: 'discard',
    label: 'Discard – archive',
    from: ['open'],
    to: ARCHIVE,
    roles: MANAGERS,
    requires: [],
    params: [{ key: 'reason', required: true, description: 'Why (for example a duplicate, or it will not be done). This is no QA completion.' }],
    reopens: false,
    description: 'Archives a card that is not pursued, without completing it.',
  },
  {
    id: 'restore',
    label: 'Restore',
    from: [ARCHIVE],
    to: 'open',
    roles: MANAGERS,
    requires: [],
    params: [{ key: 'reason', required: false, description: 'An optional occasion.' }],
    reopens: true,
    description: 'Archive → Open. The previous completion stays in the history.',
  },
];

/** A documented move between active lanes that no regular rule covers. */
export const CORRECTION_RULE: TransitionRule = {
  id: 'correction',
  label: 'Correction',
  from: EVIDENCE_LANES,
  to: 'open',
  roles: MANAGERS,
  requires: [],
  params: [
    { key: 'reason', required: true, description: 'Why the card is corrected (recorded).' },
    { key: 'production_confirmed', required: false, description: 'Target To test without a current release: the production confirmation (true).' },
    { key: 'release_version', required: false, description: 'Target To test without a current release: the release version.' },
    { key: 'note', required: false, description: 'Target Accepted or QA without a current acceptance: the customer feedback that actually exists.' },
  ],
  reopens: false,
  description: 'A correction between active lanes, with a reason. Into To test it needs a valid production confirmation too, into Accepted or QA the actual customer feedback.',
};

/** Returning to Open from phase 2 or later starts a new version. */
const PHASE: Readonly<Record<Location, number>> = { open: 1, in_progress: 2, done: 3, to_test: 4, accepted: 5, qa: 6, [ARCHIVE]: 7 };

const isLane = (value: string): value is EvidenceLane => (EVIDENCE_LANES as readonly string[]).includes(value);
const blank = (value: unknown) => typeof value !== 'string' || !value.trim();
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function ruleRole(actor: BoardActor): RuleRole | null {
  if (actsAsManager(actor)) return 'manager';
  return actor.role === 'participate' ? 'participant' : null;
}

function findRule(from: Location, to: Location): TransitionRule | undefined {
  return TRANSITIONS.find((rule) => rule.to === to && rule.from.includes(from));
}

function reopensFor(rule: TransitionRule, from: Location, to: Location): boolean {
  if (rule.id !== 'correction') return rule.reopens;
  return PHASE[to] <= 1 && PHASE[from] >= 2;
}

/** The lane titles of this board (editable), by key. */
function laneTitle(view: BoardStateView, boardId: string, key: Location): string {
  if (key === ARCHIVE) return 'Archive';
  return view.table('boardColumns').by('boardId', boardId).find((column) => column.columnKey === key)?.title ?? key;
}

/** Requirements on the card's state, without the transition's parameters. */
function checkRequirements(view: BoardStateView, card: CardRow, requires: readonly RequirementKey[]): FieldError[] {
  const missing: FieldError[] = [];
  for (const requirement of requires) {
    switch (requirement) {
      case 'type':
        if (!card.cardType)
          missing.push(
            fieldError(
              'card_type',
              'required',
              'The type is missing (bug, feature request, improvement or question about the domain).',
              'Set card_type with board_card_update, or as patch in the same transition.',
            ),
          );
        break;
      case 'problem':
        if (blank(card.problem))
          missing.push(fieldError('problem', 'required', 'The problem (current state) is missing.', 'Describe the problem: patch.problem.'));
        break;
      case 'goal':
        if (blank(card.goal)) missing.push(fieldError('goal', 'required', 'The goal (target state) is missing.', 'Describe the goal: patch.goal.'));
        break;
      case 'solution':
        if (blank(card.solution))
          missing.push(fieldError('solution', 'required', 'The solution (what was done) is missing.', 'Describe the solution or result: patch.solution.'));
        else if ((card.solutionCycle ?? 0) < card.cycle)
          missing.push(
            fieldError(
              'solution',
              'required',
              'The solution is from an earlier version of this card and does not confirm the current state.',
              'Update or confirm the solution for the current version: patch.solution.',
            ),
          );
        break;
      case 'verification': {
        const state = verificationState(view, card);
        if (!state.ok)
          missing.push(
            fieldError(
              'verification',
              'missing_evidence',
              state.problem ?? 'The verification is missing.',
              'Record what you actually checked with board_evidence_add kind verification (passed, or not_applicable with a reason). Never invent results.',
            ),
          );
        break;
      }
      case 'current_release':
        if (!currentRelease(view, card))
          missing.push(
            fieldError(
              'production_confirmation',
              'missing_evidence',
              'There is no production confirmation for the current version.',
              'A manager or an agent releases it once it is live (rule release, production_confirmed true).',
            ),
          );
        break;
      case 'current_acceptance':
        if (!currentAcceptance(view, card))
          missing.push(
            fieldError(
              'acceptance',
              'missing_evidence',
              'There is no customer acceptance for the current version and release.',
              'Record the acceptance while the card is in To test (rule accept).',
            ),
          );
        break;
      case 'qa_passed': {
        const qa = currentQa(view, card);
        if (!qa || qa.result !== 'passed')
          missing.push(
            fieldError(
              'qa',
              'missing_evidence',
              qa ? 'The current QA result is "failed".' : 'There is no QA result for the current version.',
              'Record the actual QA result with board_evidence_add kind qa, result passed.',
            ),
          );
        break;
      }
    }
  }
  return missing;
}

/**
 * Does the actor record the act for someone else? A console user (or Chatty
 * acting for them) accepts for themselves, whatever their role; an agent or
 * any other actor can only record what the customer said. The board has no
 * "on behalf of" parameter, so a console user always acts for themselves.
 */
export const recordsOnBehalf = (actor: BoardActor) => actor.kind !== 'admin';

/** Is a parameter required of this actor? */
const requiredOf = (spec: ParamSpec, actor: BoardActor) =>
  spec.required === true || (spec.required === 'on_behalf' && recordsOnBehalf(actor));

/** The parameters a transition needs, checked against what the caller sent. */
function checkParams(view: BoardStateView, actor: BoardActor, card: CardRow, rule: TransitionRule, to: Location, params: Record<string, unknown>): FieldError[] {
  const missing: FieldError[] = [];
  const need = (key: ParamKey, message: string, next: string) => {
    if (!missing.some((error) => error.field === `params.${key}`)) missing.push(fieldError(`params.${key}`, 'required', message, next));
  };
  for (const spec of rule.params) {
    if (!requiredOf(spec, actor)) continue;
    switch (spec.key) {
      case 'production_confirmed':
        if (params.production_confirmed !== true)
          need(
            'production_confirmed',
            'Production availability must be confirmed explicitly.',
            'Set params.production_confirmed to true once the change is actually live in production; a commit is not enough.',
          );
        break;
      case 'release_version':
        if (blank(params.release_version))
          need('release_version', 'The release or build version is missing.', 'Set params.release_version to the version that is live in production.');
        break;
      case 'feedback':
        if (blank(params.feedback))
          need('feedback', 'Describe what does not work yet.', 'Fill in params.feedback. Without it the card does not move.');
        break;
      case 'reason':
        if (blank(params.reason)) need('reason', 'The reason is missing.', 'Set params.reason.');
        break;
      case 'finding':
        if (blank(params.finding)) need('finding', 'The QA finding is missing.', 'Set params.finding to the documented finding.');
        break;
      case 'note':
        if (blank(params.note))
          need(
            'note',
            'An agent recording an acceptance for the customer quotes the feedback or instruction that actually exists.',
            'Fill params.note with the real feedback (its source and wording or date). Never invent it.',
          );
        break;
    }
  }
  if (rule.id === 'correction') {
    if (to === 'to_test' && !currentRelease(view, card)) {
      if (params.production_confirmed !== true)
        need(
          'production_confirmed',
          'A correction into To test also needs a valid production confirmation.',
          'Set params.production_confirmed to true and params.release_version.',
        );
      if (blank(params.release_version)) need('release_version', 'The release or build version is missing.', 'Set params.release_version.');
    }
    if ((to === 'accepted' || to === 'qa') && !currentAcceptance(view, card) && blank(params.note))
      need(
        'note',
        'Without a current acceptance the correction needs the customer feedback that actually exists.',
        'Set params.note to that feedback, or choose another lane.',
      );
  }
  // Lengths the stored columns hold.
  if (typeof params.release_version === 'string' && params.release_version.trim().length > LIMITS.versionMax)
    missing.push(fieldError('params.release_version', 'max', `At most ${LIMITS.versionMax} characters.`));
  if (typeof params.reason === 'string' && params.reason.length > LIMITS.reasonMax)
    missing.push(fieldError('params.reason', 'max', `At most ${LIMITS.reasonMax} characters.`));
  for (const key of ['note', 'feedback', 'finding'] as const)
    if (typeof params[key] === 'string' && (params[key] as string).length > LIMITS.bodyMax)
      missing.push(fieldError(`params.${key}`, 'max', `At most ${LIMITS.bodyMax} characters.`));
  return missing;
}

/** The parameters of a correction into `to`, as `checkParams` actually requires them. */
function correctionParams(view: BoardStateView, card: CardRow, to: Location): ParamSpec[] {
  return CORRECTION_RULE.params.flatMap((spec) => {
    if (spec.key === 'production_confirmed' || spec.key === 'release_version')
      return to === 'to_test' && !currentRelease(view, card) ? [{ ...spec, required: true }] : [];
    if (spec.key === 'note') return (to === 'accepted' || to === 'qa') && !currentAcceptance(view, card) ? [{ ...spec, required: true }] : [];
    return [{ ...spec }];
  });
}

/** The parameter specs of a rule as they apply to this actor. */
const paramsFor = (rule: TransitionRule, actor: BoardActor): ParamSpec[] =>
  rule.params.map((spec) => ({ key: spec.key, required: requiredOf(spec, actor), description: spec.description }));

// ── what a transition records ────────────────────────────────────────────────

/**
 * The rows a rule records with the move, on the card's version before it:
 * releases, acceptances, test returns, QA findings and the reasons of an abort,
 * discard or correction. `evaluate` has checked every value already.
 */
function recorder(rule: TransitionRule, to: Location, params: Record<string, unknown>) {
  return (command: BoardCommand, card: CardRow): TransitionEffects => {
    const view = command.ctx.draft;
    const board = view.table('boardBoards').get(card.boardId)!;
    const effects: TransitionEffects = { data: {}, events: [] };
    const note = text(params.note);
    const record = (key: string, row: EvidenceRow, body: string) => {
      effects.data[key] = row.id;
      effects.events.push({ type: 'evidence.added', entityType: 'evidence', entityId: row.id, data: evidenceEventData(row, body) });
    };
    const release = (basis: 'confirmed') => {
      const version = text(params.release_version)!;
      const body = note ?? '';
      record('release_id', recordEvidence(command, board, card, { kind: 'release', basis, version, body }), body);
    };
    const accept = (basis: 'customer' | 'recorded') => {
      const body = note ?? '';
      const current = currentRelease(view, card);
      record(
        'acceptance_id',
        recordEvidence(command, board, card, { kind: 'acceptance', basis, releaseId: current?.id ?? null, version: current?.version ?? null, body }),
        body,
      );
    };
    const reason = (kind: string, body: string, key = 'reason_id') => record(key, recordEvidence(command, board, card, { kind, body }), body);
    switch (rule.id) {
      case 'release':
        release('confirmed');
        break;
      case 'accept':
        // A console user accepting for themselves, or an agent recording the customer's actual feedback.
        accept(recordsOnBehalf(command.actor) ? 'recorded' : 'customer');
        break;
      case 'test_failed': {
        const current = currentRelease(view, card);
        const body = text(params.feedback)!;
        record('feedback_id', recordEvidence(command, board, card, { kind: 'test_return', releaseId: current?.id ?? null, version: current?.version ?? null, body }), body);
        break;
      }
      case 'qa_failed': {
        const current = currentRelease(view, card);
        const body = text(params.finding)!;
        record(
          'qa_id',
          recordEvidence(command, board, card, { kind: 'qa', result: 'failed', releaseId: current?.id ?? null, version: current?.version ?? null, body }),
          body,
        );
        reason('qa_finding', body, 'feedback_id');
        break;
      }
      case 'abort':
        reason('abort_reason', text(params.reason)!);
        break;
      case 'discard':
        reason('discard_reason', text(params.reason)!);
        break;
      case 'correction': {
        reason('correction_reason', text(params.reason)!);
        if (to === 'to_test' && !currentRelease(view, card)) release('confirmed');
        if ((to === 'accepted' || to === 'qa') && !currentAcceptance(view, card)) accept('recorded');
        break;
      }
      case 'restore':
        if (card.archivedAt)
          effects.data.previous_archive = { archived_at: card.archivedAt, kind: card.archiveKind, reason: card.archiveReason };
        break;
    }
    return effects;
  };
}

// ── the evaluator ────────────────────────────────────────────────────────────

function refused(input: EvaluateInput, rule: string, label: string, error: FieldError): TransitionEvaluation {
  return { to: input.to, rule, label, allowed: false, missing: [error], advisories: [], target: null, reopens: false, params: [] };
}

function evaluate(input: EvaluateInput): TransitionEvaluation {
  const { view, board, card, column, actor } = input;
  const from: Location = card.archivedAt ? ARCHIVE : (column.columnKey as EvidenceLane);
  let to = input.to;
  if (to === 'questions')
    return refused(
      input,
      'move',
      'Move',
      fieldError('to', 'format', 'Questions is not a lane.', 'Ask with question_ask: the card shows in the Questions lane while the answer is pending and keeps its lane.'),
    );
  if (to === NEXT) {
    const next = card.archivedAt || !column.defaultNextColumnId ? undefined : view.table('boardColumns').get(column.defaultNextColumnId);
    if (!next)
      return refused(
        input,
        'next',
        'Next lane',
        fieldError('to', 'locked', `"${card.archivedAt ? 'Archive' : column.title}" has no next lane.`, 'Read allowed_actions for the moves this card can take.'),
      );
    to = next.columnKey;
  }
  if (to === RESTORE) {
    if (!card.archivedAt) return refused(input, 'restore', 'Restore', fieldError('to', 'locked', 'The card is not archived.'));
    to = 'open';
  }
  if (to !== ARCHIVE && !isLane(to))
    return refused(input, 'move', 'Move', fieldError('to', 'format', `This board has no lane "${to}".`, 'Read board_get for the lane keys.'));
  const target = to as Location;
  if (target === from) return refused(input, 'move', 'Move', fieldError('to', 'locked', 'The card is already there.'));
  let rule = findRule(from, target);
  if (!rule && input.correction) {
    if (from === ARCHIVE || target === ARCHIVE)
      return refused(
        input,
        'correction',
        CORRECTION_RULE.label,
        fieldError('to', 'locked', 'Archiving and restoring go only through their own rules.', 'Read allowed_actions for discard, qa_passed or restore.'),
      );
    rule = { ...CORRECTION_RULE, to: target };
  }
  if (!rule)
    return refused(
      input,
      'move',
      'Move',
      fieldError(
        'to',
        'locked',
        `There is no regular move from ${laneTitle(view, board.id, from)} to ${laneTitle(view, board.id, target)}.`,
        actsAsManager(actor)
          ? 'Read allowed_actions. For an exception send correction: true with params.reason.'
          : 'Read allowed_actions for the moves you can take.',
      ),
    );
  const role = ruleRole(actor);
  if (!role || !rule.roles.includes(role))
    return refused(
      input,
      rule.id,
      rule.label,
      fieldError('to', 'locked', `"${rule.label}" is for ${role === 'participant' ? 'managers and agents' : 'those who may write on this board'}.`),
    );
  const missing = [...checkRequirements(view, card, rule.requires), ...checkParams(view, actor, card, rule, target, input.params)];
  const lane = target === ARCHIVE ? null : laneColumn(view, board.id, target);
  const destination =
    target === ARCHIVE
      ? ({ kind: 'archive', archiveKind: rule.id === 'qa_passed' ? 'qa_passed' : 'discarded' } as const)
      : lane && from === ARCHIVE
        ? ({ kind: 'restore', columnId: lane.id } as const)
        : lane && ({ kind: 'column', columnId: lane.id } as const);
  const allowed = !missing.length && destination !== null;
  return {
    to: input.to,
    rule: rule.id,
    label: rule.label,
    allowed,
    missing,
    advisories: [],
    target: allowed ? destination : null,
    reopens: reopensFor(rule, from, target),
    params: rule.id === 'correction' ? correctionParams(view, card, target) : paramsFor(rule, actor),
    ...(allowed ? { effects: recorder(rule, target, input.params) } : {}),
  };
}

function laneColumn(view: BoardStateView, boardId: string, key: EvidenceLane): ColumnRow | null {
  return view.table('boardColumns').by('boardId', boardId).find((row) => row.columnKey === key) ?? null;
}

/**
 * Every move the card can take from where it is: the regular rules the actor's
 * role may take, judged on the card's state (parameters are listed, not
 * checked), then for managers and agents one correction per other active lane.
 */
function list(input: Omit<EvaluateInput, 'to' | 'params' | 'correction'>): TransitionEvaluation[] {
  const { view, board, card, column, actor } = input;
  const from: Location = card.archivedAt ? ARCHIVE : (column.columnKey as EvidenceLane);
  const role = ruleRole(actor);
  const out: TransitionEvaluation[] = [];
  for (const rule of TRANSITIONS) {
    if (!rule.from.includes(from) || !role || !rule.roles.includes(role)) continue;
    const missing = checkRequirements(view, card, rule.requires);
    out.push({
      to: rule.id === 'restore' ? RESTORE : rule.to,
      rule: rule.id,
      label: rule.label,
      allowed: missing.length === 0,
      missing,
      advisories: [],
      target: null,
      reopens: rule.reopens,
      params: paramsFor(rule, actor),
    });
  }
  if (role === 'manager' && from !== ARCHIVE)
    for (const lane of EVIDENCE_LANES) {
      if (lane === from || out.some((entry) => entry.to === lane)) continue;
      out.push({
        to: lane,
        rule: 'correction',
        label: `Correction to ${laneTitle(view, board.id, lane)}`,
        allowed: true,
        missing: [],
        advisories: [],
        target: null,
        reopens: PHASE[lane] <= 1 && PHASE[from] >= 2,
        params: correctionParams(view, card, lane),
      });
    }
  return out;
}

const roleNames = (roles: readonly RuleRole[]) => roles.flatMap((role) => ROLE_NAMES[role]);

function rules(columns: readonly ColumnRow[]): Json {
  const params = (list: readonly RuleParam[]) => list.map((spec) => ({ key: spec.key, required: spec.required, description: spec.description }));
  return {
    template: 'evidence',
    enforce_rules: true,
    lanes: [...columns]
      .sort((a, b) => a.position - b.position)
      .map((column) => ({ key: column.columnKey, title: column.title, meaning: column.meaning, kind: column.kind, user_writable: column.userWritable === 1, wip_limit: column.wipLimit })),
    transitions: TRANSITIONS.map((rule) => ({
      rule: rule.id,
      label: rule.label,
      from: [...rule.from],
      to: rule.id === 'restore' ? RESTORE : rule.to,
      roles: roleNames(rule.roles),
      requires: [...rule.requires],
      params: params(rule.params),
      reopens: rule.reopens,
      description: rule.description,
    })),
    correction: {
      rule: CORRECTION_RULE.id,
      roles: roleNames(CORRECTION_RULE.roles),
      params: params(CORRECTION_RULE.params),
      description: CORRECTION_RULE.description,
      usage: 'board_card_transition with correction: true and params.reason; only between active lanes that no regular rule connects.',
    },
    requirements: {
      type: 'The card type is set.',
      problem: 'Problem (current state) is not empty.',
      goal: 'Goal (target state) is not empty.',
      solution: 'Solution is not empty and was set for the current version.',
      verification:
        'Of the current version, the newest check of each kind is not failed, and at least one is passed or not_applicable with a reason.',
      current_release: 'A production confirmation of the current version.',
      current_acceptance: 'A customer acceptance of the current version and its release.',
      qa_passed: 'The newest QA result of the current version is passed.',
    },
    notes: [
      'Lanes, releases, acceptances and QA results change only through these transitions and board_evidence_add, never through board_card_update.',
      'To test means the change is live in production. A commit or a merge is no proof of production.',
      'A console user accepts for themselves. An agent records an acceptance only by quoting the customer feedback that actually exists in params.note. An acceptance is never generated.',
      'A reopen raises cycle: earlier releases, acceptances, QA results and verifications stay in the history but do not count for the new version.',
      'Questions is not a lane: a card with an open addressed question (question_ask) shows in the Questions lane until every recipient answered or the question is closed. Asking, answering, reading or closing never moves a card.',
      'next moves to the lane after the current one under its regular rule.',
    ],
  };
}

export const evidenceTemplate: BoardTemplate = {
  name: 'evidence',
  lanesEditable: false,
  seedColumns: () => SEED.map((lane) => ({ ...lane })),
  evaluate,
  list,
  rules,
};

registerEvidenceKind('qa', ['evidence'], addQaResult);
registerEvidenceKind('test_note', ['evidence'], addTestNote);
