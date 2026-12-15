/**
 * Role and field rights: the ONE place that decides who may change which card
 * field, comment, ask, claim or answer. Every transport and the batch path
 * call only these functions (design D4).
 *
 * - `manage` and `agent` may do every card action on active cards; archived
 *   cards are read-only until restored, except comments (kept for the record).
 * - `participate` may correct their own intake cards (title, description,
 *   repro steps, affected version, prio), comment and ask in lanes marked
 *   `user_writable`, and accept or return work in the test lane.
 * - Everyone who may write at all may answer a question addressed to them, in
 *   any lane and in the archive; that grants nothing else.
 * - `read` writes nothing.
 * - Board administration (lanes, template, labels and areas, import, export,
 *   settings) and the takeover of a lease whose holder is still attached are
 *   `manage` only.
 */
import type { BoardActor } from './principal.js';
import { actsAsManager } from './principal.js';

export interface CardAccess {
  readonly columnKey: string;
  /** The lane's kind: intake, work, terminal or blocked. */
  readonly columnKind: string;
  /** Participants may comment and ask in this lane. */
  readonly userWritable: boolean;
  readonly createdById: string | null;
  readonly archivedAt: string | null;
}

export type FieldType = 'text' | 'markdown' | 'enum' | 'area' | 'refs' | 'string_list';

export interface FieldDef {
  readonly key: string;
  readonly label: string;
  readonly type: FieldType;
  /** A participant may change it on their own intake cards. */
  readonly userEditable: boolean;
  readonly nonEmpty?: boolean;
  readonly maxLength?: number;
}

/**
 * The patchable card fields. Lane, order, labels, dependencies, releases,
 * acceptances, QA, the archive and evidence are deliberately absent: they
 * change only through their own operations.
 */
export const FIELD_DEFS: readonly FieldDef[] = [
  { key: 'title', label: 'Title', type: 'text', userEditable: true, nonEmpty: true, maxLength: 300 },
  { key: 'description', label: 'Description', type: 'markdown', userEditable: true, maxLength: 32_000 },
  { key: 'problem', label: 'Problem (current state)', type: 'markdown', userEditable: false, maxLength: 8_000 },
  { key: 'goal', label: 'Goal (target state)', type: 'markdown', userEditable: false, maxLength: 8_000 },
  { key: 'solution', label: 'Solution (what was done)', type: 'markdown', userEditable: false, maxLength: 8_000 },
  { key: 'repro_steps', label: 'Steps to reproduce', type: 'markdown', userEditable: true, maxLength: 8_000 },
  { key: 'acceptance_criteria', label: 'Acceptance criteria', type: 'markdown', userEditable: false, maxLength: 8_000 },
  { key: 'card_type', label: 'Type', type: 'enum', userEditable: false },
  { key: 'prio', label: 'Prio', type: 'enum', userEditable: true },
  { key: 'area', label: 'Area', type: 'area', userEditable: false },
  { key: 'affected_version', label: 'Affected version', type: 'text', userEditable: true, maxLength: 100 },
  { key: 'fixed_in', label: 'Fixed in', type: 'text', userEditable: false, maxLength: 100 },
  { key: 'refs', label: 'Commit, PR, deploy and file references', type: 'refs', userEditable: false },
  { key: 'manual_affected', label: 'Manual affected', type: 'enum', userEditable: false },
  { key: 'manual_topics', label: 'Manual topics', type: 'string_list', userEditable: false },
  { key: 'manual_note', label: 'Manual note', type: 'markdown', userEditable: false, maxLength: 8_000 },
];
export const FIELD_KEYS: readonly string[] = FIELD_DEFS.map((field) => field.key);

const writes = (actor: BoardActor) => actor.role !== 'read';
const isArchived = (card: CardAccess) => Boolean(card.archivedAt);
const ownIntake = (actor: BoardActor, card: CardAccess) =>
  card.createdById === actor.principalId && card.columnKind === 'intake';

export function canEditField(actor: BoardActor, card: CardAccess, field: string): boolean {
  const def = FIELD_DEFS.find((candidate) => candidate.key === field);
  if (!def || isArchived(card) || !writes(actor)) return false;
  if (actsAsManager(actor)) return true;
  return def.userEditable && ownIntake(actor, card);
}

export function editableFields(actor: BoardActor, card: CardAccess): string[] {
  return FIELD_KEYS.filter((key) => canEditField(actor, card, key));
}

/** Labels, dependencies, due dates, order, verifications, decisions: managers and agents, active cards. */
export function canManageCard(actor: BoardActor, card: CardAccess): boolean {
  return actsAsManager(actor) && !isArchived(card);
}

/** Free comments on the card. */
export function canComment(actor: BoardActor, card: CardAccess): boolean {
  if (!writes(actor)) return false;
  if (actsAsManager(actor)) return true;
  return !isArchived(card) && card.userWritable;
}

/** A new addressed question on the card. */
export function canAskQuestion(actor: BoardActor, card: CardAccess): boolean {
  if (!writes(actor) || isArchived(card)) return false;
  return actsAsManager(actor) || card.userWritable;
}

/** A test note (no lane change), in the test lane only. */
export function canAddTestNote(actor: BoardActor, card: CardAccess): boolean {
  return writes(actor) && !isArchived(card) && card.columnKey === 'to_test';
}

/** A lease needs some right to change the card. */
export function canClaim(actor: BoardActor, card: CardAccess): boolean {
  if (!writes(actor) || isArchived(card)) return actsAsManager(actor) && writes(actor);
  if (actsAsManager(actor)) return true;
  if (card.columnKey === 'to_test') return true;
  return editableFields(actor, card).length > 0;
}

/** A card in this lane: managers and agents anywhere, participants only in intake lanes. */
export function canCreateCardIn(actor: BoardActor, columnKind: string): boolean {
  if (!writes(actor)) return false;
  return actsAsManager(actor) || columnKind === 'intake';
}

/** A post in a thread by someone it was not addressed to; it never satisfies anyone's pending answer. */
export function canReplyAsNonRecipient(actor: BoardActor, card: CardAccess): boolean {
  return actsAsManager(actor) || canComment(actor, card);
}

export function canCloseOrFollowUp(actor: BoardActor, questionAuthorId: string): boolean {
  return writes(actor) && (actor.role === 'manage' || actor.role === 'agent' || questionAuthorId === actor.principalId);
}

/** Taking over a lease whose holder is still attached; a detached holder's lease any manager-like role may take. */
export function canTakeOverLiveLease(actor: BoardActor): boolean {
  return actor.role === 'manage';
}

export function canTakeOverDetachedLease(actor: BoardActor): boolean {
  return actsAsManager(actor);
}

/** Lanes, template settings, labels and areas, import and export. */
export function canAdministerBoard(actor: BoardActor): boolean {
  return actor.role === 'manage';
}

export function permissionSummary(actor: BoardActor, card: CardAccess) {
  return {
    editable_fields: editableFields(actor, card),
    can_manage_labels: canManageCard(actor, card),
    can_reorder: canManageCard(actor, card),
    can_add_verification: canManageCard(actor, card),
    can_add_decision: canManageCard(actor, card),
    can_comment: canComment(actor, card),
    can_ask_question: canAskQuestion(actor, card),
    can_add_test_note: canAddTestNote(actor, card),
    can_claim: canClaim(actor, card),
  };
}
