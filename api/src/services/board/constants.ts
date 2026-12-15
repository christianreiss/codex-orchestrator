/**
 * Fixed vocabulary of the board. The templates own their lanes; these are the
 * values every board shares.
 */

/** The urgent cards first, the someday cards last; within a prio the manual position counts. */
export const CARD_PRIOS = ['urgent', 'normal', 'someday'] as const;
export type CardPrio = (typeof CARD_PRIOS)[number];
export const PRIO_ORDER: Readonly<Record<CardPrio, number>> = { urgent: 0, normal: 1, someday: 2 };
export const PRIO_LABELS: Readonly<Record<CardPrio, string>> = { urgent: 'Urgent', normal: 'Normal', someday: 'Someday' };

export const CARD_TYPES = ['bug', 'feature', 'improvement', 'question'] as const;
export type CardType = (typeof CARD_TYPES)[number];
export const CARD_TYPE_LABELS: Readonly<Record<CardType, string>> = {
  bug: 'Bug',
  feature: 'Feature request',
  improvement: 'Improvement',
  question: 'Question about the domain',
};

export const COLUMN_KINDS = ['intake', 'work', 'terminal', 'blocked'] as const;
export type ColumnKind = (typeof COLUMN_KINDS)[number];

export const TEMPLATES = ['free', 'evidence'] as const;
export type BoardTemplateName = (typeof TEMPLATES)[number];

/** Pseudo targets of a transition: the archive is a state, not a lane. */
export const ARCHIVE = 'archive' as const;
export const RESTORE = 'restore' as const;
export const NEXT = 'next' as const;

export const VERIFICATION_KINDS = ['automated', 'manual', 'device', 'review', 'other'] as const;
export const VERIFICATION_RESULTS = ['not_checked', 'passed', 'failed', 'not_applicable'] as const;
export const QA_RESULTS = ['passed', 'failed'] as const;
export const EVIDENCE_KINDS = [
  'verification',
  'release',
  'acceptance',
  'qa',
  'decision',
  'test_note',
  'test_return',
  'qa_finding',
  'abort_reason',
  'correction_reason',
  'discard_reason',
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const REF_KINDS = ['commit', 'pr', 'deploy', 'build', 'file', 'transfer', 'other'] as const;
export const MANUAL_AFFECTED = ['unknown', 'no', 'yes'] as const;

export const LEASE_CHANNELS = ['mcp', 'console', 'chatty', 'import'] as const;
export const RELEASE_REASONS = ['released', 'expired', 'taken_over', 'transitioned', 'console_short', 'import'] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

/** Lease timing (seconds). A board may override the TTL and the grace within these bounds. */
export const LEASE = {
  defaultTtl: 900,
  minTtl: 60,
  maxTtl: 86_400,
  defaultGrace: 3600,
  minGrace: 60,
  maxGrace: 7 * 86_400,
  /** A console edit's short lease: acquired, used and released in one command. */
  consoleShortTtl: 30,
} as const;

/** Bounds of one call. */
export const LIMITS = {
  batchItems: 25,
  cardsGetIds: 50,
  searchPageMax: 100,
  feedPageMax: 500,
  historyPageMax: 200,
  commentsPageMax: 200,
  recipientsMax: 20,
  titleMax: 300,
  descriptionMax: 32_000,
  /** problem, goal, solution, repro steps, acceptance criteria, manual note */
  textMax: 8_000,
  bodyMax: 50_000,
  labelsMax: 16,
  labelMax: 64,
  refsMax: 50,
  blockedReasonMax: 500,
  noteMax: 1_000,
  reasonMax: 500,
  versionMax: 100,
} as const;

/** Spacing of card positions; a reorder places a card halfway between its neighbours. */
export const POSITION_STEP = 1024;
