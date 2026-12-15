/** JSON Schema fragments shared by the board operations. */
import type { JsonSchema } from './types.js';
import { CARD_PRIOS, CARD_TYPES, LIMITS, MANUAL_AFFECTED, REF_KINDS, VERIFICATION_KINDS, VERIFICATION_RESULTS } from '../constants.js';
import { PROJECT_BOARD_ROLES } from '../../project-board-roles.js';

export const S = {
  slug: { type: 'string', minLength: 1, maxLength: 255, description: 'The project slug.' },
  board: { type: 'string', minLength: 1, maxLength: 64, description: "Board slug; the project's default board when omitted." },
  card: { type: ['string', 'integer'], description: 'Card number (17 or "#17") or card UUID.' },
  request_id: {
    type: 'string',
    pattern: '^[A-Za-z0-9._:-]{8,64}$',
    description: 'Idempotency key, unique per intent (a UUID). Retry an uncertain call with the same value.',
  },
  dry_run: { type: 'boolean', description: 'Check rights, rules and inputs without writing anything.' },
  expected_revision: { type: 'integer', minimum: 1, description: 'The card revision you read.' },
  lease: {
    type: 'object',
    description: 'Lease proof from board_claim_acquire.',
    properties: { lease_id: { type: 'string' }, generation: { type: 'integer', minimum: 1 } },
    required: ['lease_id', 'generation'],
    additionalProperties: false,
  },
  text: (max: number, description?: string) => ({ type: ['string', 'null'], maxLength: max, ...(description ? { description } : {}) }),
  names: { type: 'array', items: { type: 'string', maxLength: LIMITS.labelMax }, maxItems: LIMITS.labelsMax },
  cardRefs: { type: 'array', items: { type: ['string', 'integer'] }, maxItems: 50 },
  prio: { type: 'string', enum: [...CARD_PRIOS] },
  cardType: { type: ['string', 'null'], enum: [...CARD_TYPES, null] },
  refs: {
    type: 'array',
    maxItems: LIMITS.refsMax,
    items: {
      type: 'object',
      properties: { kind: { type: 'string', enum: [...REF_KINDS] }, ref: { type: 'string', maxLength: 255 }, label: { type: 'string', maxLength: 255 } },
      required: ['kind', 'ref'],
      additionalProperties: false,
    },
  },
  manualAffected: { type: 'string', enum: [...MANUAL_AFFECTED] },
  verificationResult: { type: 'string', enum: [...VERIFICATION_RESULTS] },
  verificationKind: { type: 'string', enum: [...VERIFICATION_KINDS] },
  role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
  ttl: { type: 'integer', minimum: 60, maximum: 86_400, description: 'Lease lifetime in seconds; the board default when omitted.' },
} as const;

export function object(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

/** A write's input: its own fields plus request_id and dry_run. */
export function writeInput(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return object({ ...properties, request_id: S.request_id, dry_run: S.dry_run }, ['request_id', ...required]);
}

/** The card fields a patch may name. */
export const PATCH_SCHEMA = object({
  title: { type: 'string', minLength: 1, maxLength: LIMITS.titleMax },
  description: S.text(LIMITS.descriptionMax),
  problem: S.text(LIMITS.textMax),
  goal: S.text(LIMITS.textMax),
  solution: S.text(LIMITS.textMax),
  repro_steps: S.text(LIMITS.textMax),
  acceptance_criteria: S.text(LIMITS.textMax),
  card_type: S.cardType,
  prio: S.prio,
  area: S.text(LIMITS.labelMax),
  affected_version: S.text(LIMITS.versionMax),
  fixed_in: S.text(LIMITS.versionMax),
  refs: S.refs,
  manual_affected: S.manualAffected,
  manual_topics: S.names,
  manual_note: S.text(LIMITS.textMax),
  labels: S.names,
  labels_add: S.names,
  labels_remove: S.names,
  depends_on: { ...S.cardRefs, type: ['array', 'null'] },
  due_at: { type: ['string', 'null'], description: 'RFC3339 instant, or null to clear.' },
  blocked_reason: S.text(LIMITS.blockedReasonMax),
});
