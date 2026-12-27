/**
 * The project board's console client (card #3).
 *
 * Every board operation is one registry op on the server, reached through one
 * of three routes by the capability its tier needs (design §4.2):
 *
 *   POST /admin/board/op/read/:name         projects.read
 *   POST /admin/board/op/participate/:name  projects.participate
 *   POST /admin/board/op/manage/:name       projects.manage
 *
 * A route refuses an op of another tier with 404 `unknown_board_op`, so the
 * tier of each op is fixed here in one table (`OP_TIERS`). Writes carry a
 * `request_id` per intent and are retried once, with the same id, when the
 * network dropped the answer (`sendWrite` in `board-model.ts`): the server
 * replays the stored result instead of acting twice.
 *
 * The wire types mirror `api/src/services/board/views.ts` and the op results
 * in `api/src/services/board/ops/*`; `api/test/integration/board/board-console-fixture.test.ts`
 * holds the e2e fixture (`api/test/fixtures/board-console.json`) to the real
 * output, so a shape change on either side fails a suite. The question and
 * inbox shapes follow the original kanban board's question views, translated
 * to principals (design D3, D13); the questions package answers them.
 */
import { api, ApiError } from "./client";
import { newRequestId, sendWrite } from "#lib/components/board/board-model.ts";

// ─────────────────────────── op routing ─────────────────────────────

export type BoardTier = "read" | "participate" | "manage";

/** The console route of every op the console calls; the server's registry decides the same tier. */
export const OP_TIERS = {
  board_get: "read",
  board_rules: "read",
  board_members_list: "read",
  board_cards_search: "read",
  board_cards_get: "read",
  board_changes_since: "read",
  questions_list: "read",
  inbox_get: "read",
  board_exports_list: "manage",
  board_import_report: "manage",
  board_import_preview: "manage",
  board_card_create: "participate",
  board_card_update: "participate",
  board_card_transition: "participate",
  board_card_reorder: "participate",
  board_evidence_add: "participate",
  board_claim_acquire: "participate",
  board_claim_renew: "participate",
  board_claim_release: "participate",
  board_comment_add: "participate",
  board_comment_edit: "participate",
  question_ask: "participate",
  question_reply: "participate",
  question_answer_group: "participate",
  question_followup: "participate",
  question_close: "participate",
  question_message_edit: "participate",
  inbox_mark_read: "participate",
  inbox_record_handling: "participate",
  inbox_answer_decision: "participate",
  board_claim_takeover: "manage",
  board_create: "manage",
  board_settings_update: "manage",
  board_column_upsert: "manage",
  board_column_delete: "manage",
  board_label_define: "manage",
  board_import_execute: "manage",
  board_export_create: "manage",
} as const satisfies Record<string, BoardTier>;
export type BoardOpName = keyof typeof OP_TIERS;

/** The three routes, as path builders the route inventory test resolves. */
const OP_ROUTES = {
  read: (op: string) => `/admin/board/op/read/${op}`,
  participate: (op: string) => `/admin/board/op/participate/${op}`,
  manage: (op: string) => `/admin/board/op/manage/${op}`,
} as const;

/** A read op (no request id); the import preview and report and the export list read on the manage route. */
export function boardRead<T>(name: BoardOpName, input: Record<string, unknown>): Promise<T> {
  return api.post<T>(OP_ROUTES[OP_TIERS[name]](name), input);
}

export interface WriteOutcome<T> {
  result: T;
  replayed: boolean;
  dry_run: boolean;
  request_id: string | null;
  planned_events?: { type: string; card_id: string | null; data: Record<string, unknown> }[];
}

/**
 * One write intent. `requestId` is created by the caller once per intent and kept
 * while the same intent is retried (a "Try again" after an uncertain outcome).
 */
export function boardWrite<T>(name: BoardOpName, input: Record<string, unknown>, requestId: string = newRequestId()): Promise<WriteOutcome<T>> {
  return sendWrite(
    () => api.post<WriteOutcome<T>>(OP_ROUTES[OP_TIERS[name]](name), { ...input, request_id: requestId }),
    (error) => !(error instanceof ApiError),
  );
}

// ─────────────────────────── errors ─────────────────────────────

export type FieldReason = "required" | "format" | "max" | "min" | "missing_evidence" | "not_member" | "invalid_point" | "locked";
export interface FieldError {
  field: string;
  reason: FieldReason;
  message: string;
  next_step?: string;
}

/** A refused board call, as the envelope carries it (`BoardError.body()`). */
export interface BoardErrorBody {
  code: string;
  message: string;
  field_errors?: FieldError[];
  ids?: string[];
  retryable?: boolean;
  retry_after?: number;
  details?: Record<string, unknown>;
}

export function boardErrorOf(error: unknown): BoardErrorBody | null {
  if (!(error instanceof ApiError)) return null;
  const body = (error.body ?? {}) as Record<string, unknown>;
  return {
    code: error.code ?? "unknown",
    message: error.message,
    field_errors: Array.isArray(body.field_errors) ? (body.field_errors as FieldError[]) : undefined,
    ids: Array.isArray(body.ids) ? (body.ids as string[]) : undefined,
    retryable: body.retryable === true,
    retry_after: typeof body.retry_after === "number" ? body.retry_after : undefined,
    details: body.details && typeof body.details === "object" ? (body.details as Record<string, unknown>) : undefined,
  };
}

// ─────────────────────────── board and cards ─────────────────────────────

export type BoardTemplate = "free" | "evidence";
export type ColumnKind = "intake" | "work" | "terminal" | "blocked";
export type CardPrio = "urgent" | "normal" | "someday";

export interface BoardColumn {
  id: string;
  key: string;
  title: string;
  meaning: string | null;
  kind: ColumnKind;
  position: number;
  wip_limit: number | null;
  over_wip: boolean;
  allowed_roles: string[] | null;
  next: string | null;
  color: string | null;
  user_writable: boolean;
  template_locked: boolean;
  count: number;
}

export interface LeaseView {
  lease_id?: string;
  card_id: string;
  generation: number;
  holder_id: string;
  channel: string;
  role: string | null;
  connection_bound: boolean;
  connected: boolean;
  disconnected_at: string | null;
  acquired_at: string;
  renewed_at: string | null;
  expires_at: string;
  server_time: string;
}

/** `board_get`. */
export interface BoardView {
  board: { id: string; slug: string; title: string; project_id: number; revision: number; created_at: string; updated_at: string };
  template: BoardTemplate;
  preset: string | null;
  capabilities: { template: BoardTemplate; enforce_rules: boolean; leases: "fenced" };
  columns: BoardColumn[];
  derived_lanes: { key: "questions"; title: string; count: number }[];
  labels: { kind: "label" | "area"; name: string; color: string | null }[];
  settings: { lease_ttl_seconds: number; disconnect_grace_seconds: number };
  counts: { active: number; archived: number };
  my: { leases: LeaseView[]; waiting_for_me: number[] };
}

export interface CardLeaseSummary {
  holder_id: string;
  channel: string;
  role: string | null;
  connection_bound: boolean;
  disconnected_at: string | null;
  expires_at: string;
}

/** One card in a lane or list (`board_cards_search`). */
export interface CardSummary {
  id: string;
  number: number;
  title: string;
  column: string | null;
  column_title: string | null;
  prio: CardPrio;
  card_type: string | null;
  labels: string[];
  area: string | null;
  due_at: string | null;
  blocked_reason: string | null;
  position: number;
  revision: number;
  cycle: number;
  archived: boolean;
  updated_at: string;
  lease: CardLeaseSummary | null;
  /** In the Questions lane: an open question about the card still waits on someone. */
  asking: boolean;
  /** Who the open questions wait for (principal ids). */
  waiting_for: string[];
  /** Card numbers of unfinished dependencies. */
  waits_on: number[];
}

export interface CardSearch {
  cards: CardSummary[];
  next_cursor: string | null;
  total: number;
}

export interface ParamSpec {
  key: string;
  required: boolean | "agent_or_manager";
  description: string;
}

export interface AllowedAction {
  to: string;
  rule: string;
  label: string;
  allowed: boolean;
  missing: FieldError[];
  advisories: { code: string; message: string }[];
  params: ParamSpec[];
  /** A move to a new card version: older evidence stops counting. */
  reopens: boolean;
  /** A manager's or agent's move outside the rules: sent with `correction: true` and a reason. */
  correction: boolean;
}

export interface CardPermissions {
  editable_fields: string[];
  can_manage_labels: boolean;
  can_reorder: boolean;
  can_add_verification: boolean;
  can_add_decision: boolean;
  can_comment: boolean;
  can_ask_question: boolean;
  can_add_test_note: boolean;
  can_claim: boolean;
}

export interface EvidenceView {
  id: string;
  kind: string;
  cycle: number;
  result: string | null;
  verification_kind: string | null;
  basis: string | null;
  version: string | null;
  checked_ref: string | null;
  release_id: string | null;
  question_id: string | null;
  message_id: string | null;
  body_preview: string | null;
  body_length: number | null;
  created_by: string;
  channel: string;
  created_at: string;
  /** Evidence of the card's current version; older cycles stay in history. */
  current: boolean;
}

export interface CommentView {
  id: string;
  card_id: string;
  author_id: string;
  channel: string;
  revision: number;
  created_at: string;
  edited_at: string | null;
  body?: string;
  body_preview?: string | null;
}

export interface FeedEvent {
  id: number;
  seq: number;
  type: string;
  card_id: string | null;
  card_number: number | null;
  card_revision: number | null;
  actor_id: string | null;
  channel: string | null;
  created_at: string;
  data: Record<string, unknown>;
}

/** The card's own questions as `board_cards_get include:["questions"]` lists them. */
export interface CardQuestionSummary {
  id: string;
  kind: string;
  state: "open" | "closed";
  author_id: string;
  answer_mode: string;
  outcome: string | null;
  created_at: string;
  recipients: { id: string; status: string; round: number }[];
}

/** `board_cards_get` with every include. */
export interface CardDetail extends CardSummary {
  description: string | null;
  problem: string | null;
  goal: string | null;
  solution: string | null;
  solution_cycle: number | null;
  repro_steps: string | null;
  acceptance_criteria: string | null;
  affected_version: string | null;
  fixed_in: string | null;
  refs: { kind: string; ref: string; label?: string }[];
  manual_affected: string;
  manual_topics: string[];
  manual_note: string | null;
  lease_generation: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  entered_column_at: string | null;
  archived_at: string | null;
  archive_kind: string | null;
  archive_reason: string | null;
  depends_on: number[];
  source: { kind: string; id: string | null; number: number | null } | null;
  permissions: CardPermissions;
  lease_detail?: LeaseView | null;
  allowed_actions?: AllowedAction[];
  evidence?: EvidenceView[];
  questions?: CardQuestionSummary[];
  comments?: { comments: CommentView[]; next_cursor: string | null };
  history?: { events: FeedEvent[]; next_cursor: string | null };
  original?: Record<string, unknown> | null;
}

export interface BoardMember {
  id: string;
  kind: "agent" | "admin";
  name: string;
  engine?: string;
  host_id?: number;
  roles: string[];
}

// ─────────────────────────── questions and inbox ─────────────────────────────
// The questions package's views (`board/questions/ask.ts` questionView, `inbox.ts`).

export interface QuestionChoice {
  id: string;
  label: string;
}

export type HandlingStatus = "in_progress" | "resolved" | "waiting_on_other" | "needs_author_decision";
export interface HandlingPoint {
  id: string;
  status: HandlingStatus;
  summary: string;
  followup_message_id?: string;
  assignee_id?: string;
  answer?: string;
}

/** One message of a thread (`questions_list` only; the inbox carries the opening preview). */
export interface QuestionMessage {
  id: string;
  kind: "question" | "answer" | "reply" | "followup" | "close";
  author_id: string;
  via: string | null;
  body: string;
  choice_id: string | null;
  target_ids: string[];
  revision: number;
  created_at: string;
  edited_at: string | null;
  /** Only for the asker: an answer by someone else not yet marked read. */
  unread_for_me: boolean;
  handling: { revision: number; points: HandlingPoint[] } | null;
}

/** One question (`questions_list` adds `messages`). */
export interface QuestionView {
  id: string;
  project: string | null;
  project_id: number;
  board_id: string | null;
  card_id: string | null;
  card_number: number | null;
  subject: { kind: string; id: string };
  kind: "question" | "decision";
  answer_mode: "text" | "choice" | "choice_or_text";
  choices: QuestionChoice[];
  recommended: { choice_id: string; reason: string | null } | null;
  batch: { key: string; title: string | null } | null;
  state: "open" | "closed";
  blocking: boolean;
  waiting_for: string[];
  outcome: { kind: "answered" | "decided" | "closed"; choice_id: string | null; note: string | null; by_id: string | null } | null;
  author_id: string;
  via: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  closed_by_id: string | null;
  body_preview: string | null;
  recipients: { id: string; status: "pending" | "answered" | "closed"; round: number; requested_at: string; answered_at: string | null }[];
  pending_ids: string[];
  all_answered: boolean;
  open_decision_points: { message_id: string; message_revision: number; handling_revision: number; point_id: string; summary: string; assignee_id: string }[];
  me: { is_author: boolean; is_recipient: boolean; my_status: string | null; can_answer: boolean; can_reply: boolean; can_close: boolean; can_follow_up: boolean; can_decide: boolean };
  messages?: QuestionMessage[];
}

export interface InboxCardRef {
  id: string;
  number: number;
  title: string;
  column: string | null;
  archived: boolean;
}

export interface InboxEntry {
  card: InboxCardRef | null;
  question: QuestionView;
}

/** `inbox_get`: a pure read; nothing is marked read by it. */
export interface InboxView {
  counts: {
    /** Questions where this principal is a pending recipient. */
    open_for_me: number;
    /** Decision points assigned to this principal. */
    decisions_for_me: number;
    /** Both: the Needs-you row, the Projects badge and the Board tab count this. */
    waiting_for_you: number;
    new_answers: number;
  };
  open_for_me: InboxEntry[];
  decisions_for_me: (InboxEntry & { message_id: string; message_revision: number; handling_revision: number; point: HandlingPoint })[];
  new_answers: (InboxEntry & { unread_message_ids: string[]; unread_message_revisions: Record<string, number> })[];
  asked_by_me: InboxEntry[];
}

/** What waits for the signed-in principal: the count every badge and the Needs-you row shows. */
export const waitingForYou = (counts: Partial<InboxView["counts"]> | undefined) => counts?.waiting_for_you ?? counts?.open_for_me ?? 0;

// ─────────────────────────── administration ─────────────────────────────

/** `board_import_preview` (a read) and `board_import_execute`: what the import of the previous board does. */
export interface ImportReport {
  dry_run?: boolean;
  import_id?: string;
  kind: string;
  project: { id: number; slug: string };
  at: string;
  counts: {
    boards_created: number;
    columns_created: number;
    cards_created: number;
    cards_updated: number;
    cards_unchanged: number;
    conflicts: number;
    renumbered: number;
    deps_created: number;
    deps_removed: number;
    leases_created: number;
  };
  conflicts: { reason: string; card_id: string | null; number: number | null; board_id: string; message: string }[];
  renumbered: { card_id: string; old_number: number; new_number: number }[];
  leases: { card_id: string; number: number; lease_id: string; holder_id: string; connected: boolean; lapses_at: string | null }[];
}

export interface ExportRow {
  id: string;
  scope: "project" | "fleet";
  project: { id: number; slug: string } | null;
  counts: Record<string, number>;
  size_bytes: number;
  sha256: string;
  created_by_id: string;
  created_at: string;
  expires_at: string;
  download: string;
}

// ─────────────────────────── query keys ─────────────────────────────

/**
 * Board queries live under `["board"]`, the inbox under `["board-inbox"]`: the
 * live-update map (`ws/events.ts`) refreshes the first on any board change and
 * the second, with the Overview, on any question change.
 */
export const boardKeys = {
  all: ["board"] as const,
  board: (slug: string) => ["board", slug, "board"] as const,
  cards: (slug: string, filters: Record<string, unknown>) => ["board", slug, "cards", filters] as const,
  card: (slug: string, ref: string) => ["board", slug, "card", ref] as const,
  members: (slug: string) => ["board", slug, "members"] as const,
  rules: (slug: string) => ["board", slug, "rules"] as const,
  questions: (slug: string | null) => ["board-inbox", "questions", slug ?? "*"] as const,
  inbox: () => ["board-inbox", "inbox"] as const,
  exports: (slug: string) => ["board", slug, "exports"] as const,
};

// ─────────────────────────── reads ─────────────────────────────

export const fetchBoardView = (slug: string) => boardRead<BoardView>("board_get", { slug });
/** Who may take which move, and from where ("*" is any lane). */
export const fetchBoardRules = (slug: string) => boardRead<{ transitions: { from: string | string[]; roles: string[] }[] }>("board_rules", { slug });
export const fetchBoardMembers = (slug: string) => boardRead<{ members: BoardMember[] }>("board_members_list", { slug });
export const searchBoardCards = (slug: string, filters: Record<string, unknown>) =>
  boardRead<CardSearch>("board_cards_search", { slug, ...filters });

export const CARD_INCLUDES = ["allowed_actions", "questions", "evidence", "comments", "history", "lease", "original"] as const;
export async function fetchCardDetail(slug: string, ref: string | number): Promise<CardDetail | null> {
  const { cards } = await boardRead<{ cards: CardDetail[] }>("board_cards_get", { slug, cards: [ref], include: [...CARD_INCLUDES] });
  return cards[0] ?? null;
}
export const fetchCardHistory = (slug: string, ref: string | number, cursor: string) =>
  boardRead<{ cards: CardDetail[] }>("board_cards_get", { slug, cards: [ref], include: ["history"], history_cursor: cursor });

export const fetchQuestions = (input: { slug?: string; card?: string | number; question_id?: string; state?: "open" | "closed" }) =>
  boardRead<{ questions: QuestionView[]; next_cursor?: string | null }>("questions_list", input);
export const fetchInbox = (input: { slug?: string } = {}) => boardRead<InboxView>("inbox_get", input);
export const fetchExports = (slug: string) => boardRead<{ exports: ExportRow[] }>("board_exports_list", { slug });
export const previewImport = (slug: string) => boardRead<ImportReport>("board_import_preview", { slug });

/**
 * The signed-in operator's inbox, one query shared by the Needs-you row, the
 * Projects rail and Board tab badges and the Questions page. No polling: the
 * live-update map refreshes `["board-inbox"]` on every question change.
 */
export const inboxQueryOptions = (enabled: boolean) => ({
  queryKey: boardKeys.inbox(),
  queryFn: () => fetchInbox(),
  enabled,
  // A switched-off board module answers 503 `board_disabled`: not a failure to retry.
  retry: (count: number, error: unknown) => !(error instanceof ApiError && (error.status < 500 || error.code === "board_disabled")) && count < 2,
});

/** The same for one project: the count on its Board tab and what each card says. */
export const projectInboxOptions = (slug: string, enabled: boolean) => ({
  queryKey: [...boardKeys.inbox(), slug],
  queryFn: () => fetchInbox({ slug }),
  enabled: enabled && !!slug,
  retry: false,
});

/** The board module is switched off fleet-wide: a state to explain, not a failed read. */
export const boardDisabled = (error: unknown) => error instanceof ApiError && error.code === "board_disabled";

/** A write as a component reads it: the result, or the refusal or unconfirmed outcome beside its control. */
export type WriteResult<T> =
  | { ok: true; value: WriteOutcome<T> }
  | { ok: false; message: string; uncertain: boolean; error: BoardErrorBody | null };

/**
 * Runs one write intent and never throws. `uncertain`: the request may have
 * reached the server but no answer came back (INT-3); the caller keeps the
 * same request id so "Try again" cannot act twice.
 */
export async function runBoardWrite<T>(name: BoardOpName, input: Record<string, unknown>, requestId: string): Promise<WriteResult<T>> {
  try {
    return { ok: true, value: await boardWrite<T>(name, input, requestId) };
  } catch (error) {
    const body = boardErrorOf(error);
    if (body) return { ok: false, message: body.message, uncertain: error instanceof ApiError && error.status >= 500 && body.code !== "board_disabled", error: body };
    return { ok: false, message: "No answer from the server; the change may or may not have been made.", uncertain: true, error: null };
  }
}
