/**
 * Validation of card field values. Every check collects its field errors, so a
 * caller learns everything that is wrong at once, and nothing here writes.
 */
import { isoOffsetSeconds } from '../../util/timestamp.js';
import { fieldError, type FieldError } from './errors.js';
import { CARD_PRIOS, CARD_TYPES, LIMITS, MANUAL_AFFECTED, REF_KINDS } from './constants.js';
import { FIELD_DEFS } from './permissions.js';
import type { BoardStateView } from './model.js';

/** A card field value as stored (camelCase column) and as named on the wire. */
export const FIELD_COLUMNS: Readonly<Record<string, string>> = {
  title: 'title',
  description: 'description',
  problem: 'problem',
  goal: 'goal',
  solution: 'solution',
  repro_steps: 'reproSteps',
  acceptance_criteria: 'acceptanceCriteria',
  card_type: 'cardType',
  prio: 'prio',
  area: 'area',
  affected_version: 'affectedVersion',
  fixed_in: 'fixedIn',
  refs: 'refs',
  manual_affected: 'manualAffected',
  manual_topics: 'manualTopics',
  manual_note: 'manualNote',
};

export interface Ref {
  kind: string;
  ref: string;
  label?: string;
}

const text = (value: unknown) => (typeof value === 'string' ? value : null);

/** One field value, normalized, or a field error. `undefined` input is not a change. */
export function normalizeField(
  view: BoardStateView,
  boardId: string,
  key: string,
  value: unknown,
  errors: FieldError[],
): unknown {
  const def = FIELD_DEFS.find((field) => field.key === key);
  if (!def) {
    errors.push(fieldError(key, 'format', `"${key}" is not a card field.`));
    return undefined;
  }
  if (value === null) {
    if (def.nonEmpty || key === 'prio' || key === 'manual_affected') {
      errors.push(fieldError(key, 'required', `${def.label} cannot be cleared.`));
      return undefined;
    }
    return key === 'refs' || key === 'manual_topics' ? [] : null;
  }
  switch (def.type) {
    case 'text':
    case 'markdown': {
      const raw = text(value);
      if (raw === null) {
        errors.push(fieldError(key, 'format', `${def.label} is text.`));
        return undefined;
      }
      const normalized = def.type === 'text' ? raw.trim() : raw;
      if (def.nonEmpty && !normalized.trim()) {
        errors.push(fieldError(key, 'required', `${def.label} cannot be empty.`));
        return undefined;
      }
      if (def.maxLength && normalized.length > def.maxLength) {
        errors.push(fieldError(key, 'max', `${def.label} is longer than ${def.maxLength} characters.`));
        return undefined;
      }
      return normalized === '' ? null : normalized;
    }
    case 'enum': {
      const allowed: readonly string[] =
        key === 'prio' ? CARD_PRIOS : key === 'card_type' ? CARD_TYPES : MANUAL_AFFECTED;
      if (typeof value !== 'string' || !allowed.includes(value)) {
        errors.push(fieldError(key, 'format', `${def.label} is one of ${allowed.join(', ')}.`));
        return undefined;
      }
      return value;
    }
    case 'area': {
      const raw = text(value)?.trim();
      if (!raw || raw.length > LIMITS.labelMax) {
        errors.push(fieldError(key, 'format', `${def.label} is a name of at most ${LIMITS.labelMax} characters.`));
        return undefined;
      }
      const areas = view
        .table('boardLabels')
        .by('boardId', boardId)
        .filter((row) => row.kind === 'area' && !row.archivedAt);
      if (areas.length && !areas.some((row) => row.name === raw)) {
        errors.push(
          fieldError(key, 'format', `"${raw}" is not an area of this board.`, `Use one of: ${areas.map((row) => row.name).join(', ')}.`),
        );
        return undefined;
      }
      return raw;
    }
    case 'refs': {
      if (!Array.isArray(value) || value.length > LIMITS.refsMax) {
        errors.push(fieldError(key, 'format', `refs is a list of at most ${LIMITS.refsMax} references.`));
        return undefined;
      }
      const refs: Ref[] = [];
      for (const [index, entry] of value.entries()) {
        const item = entry as { kind?: unknown; ref?: unknown; label?: unknown };
        if (
          !item ||
          typeof item !== 'object' ||
          typeof item.kind !== 'string' ||
          !(REF_KINDS as readonly string[]).includes(item.kind) ||
          typeof item.ref !== 'string' ||
          !item.ref.trim() ||
          item.ref.length > 255 ||
          (item.label !== undefined && (typeof item.label !== 'string' || item.label.length > 255))
        ) {
          errors.push(
            fieldError(`refs.${index}`, 'format', `A reference is {kind: ${REF_KINDS.join('|')}, ref, label?}, each text at most 255 characters.`),
          );
          continue;
        }
        refs.push({ kind: item.kind, ref: item.ref.trim(), ...(item.label ? { label: item.label } : {}) });
      }
      return refs;
    }
    case 'string_list': {
      if (!Array.isArray(value)) {
        errors.push(fieldError(key, 'format', `${def.label} is a list of names.`));
        return undefined;
      }
      return normalizeNames(key, value, errors);
    }
  }
}

/** Trimmed, deduplicated names of at most 64 characters, at most 16 of them. */
export function normalizeNames(field: string, value: unknown, errors: FieldError[]): string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(fieldError(field, 'format', `${field} is a list of names.`));
    return undefined;
  }
  const out: string[] = [];
  for (const entry of value) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if (!name) continue;
    if (name.length > LIMITS.labelMax) {
      errors.push(fieldError(field, 'max', `A name is at most ${LIMITS.labelMax} characters.`));
      return undefined;
    }
    if (!out.includes(name)) out.push(name);
  }
  if (out.length > LIMITS.labelsMax) {
    errors.push(fieldError(field, 'max', `At most ${LIMITS.labelsMax} names.`));
    return undefined;
  }
  return out;
}

/** An RFC3339 instant in the schema's spelling, or null to clear it. */
export function normalizeDue(value: unknown, errors: FieldError[]): string | null | undefined {
  if (value === null || value === '') return null;
  const parsed = typeof value === 'string' ? Date.parse(value.trim()) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    errors.push(fieldError('due_at', 'format', 'due_at is an RFC3339 timestamp, or null to clear it.'));
    return undefined;
  }
  return isoOffsetSeconds(0, new Date(parsed));
}

export function normalizeBlockedReason(value: unknown, errors: FieldError[]): string | null | undefined {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > LIMITS.blockedReasonMax) {
    errors.push(fieldError('blocked_reason', 'max', `blocked_reason is text of at most ${LIMITS.blockedReasonMax} characters.`));
    return undefined;
  }
  return value.trim() || null;
}

export function optionalText(field: string, value: unknown, max: number, errors: FieldError[], required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) errors.push(fieldError(field, 'required', `${field} is required.`));
    return null;
  }
  if (typeof value !== 'string') {
    errors.push(fieldError(field, 'format', `${field} is text.`));
    return null;
  }
  if (value.length > max) {
    errors.push(fieldError(field, 'max', `${field} is longer than ${max} characters.`));
    return null;
  }
  if (required && !value.trim()) errors.push(fieldError(field, 'required', `${field} cannot be empty.`));
  return value;
}
