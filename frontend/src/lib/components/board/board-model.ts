/**
 * The board console's rules, kept pure and import-free so `node --test` loads
 * them: the write retry, the words of a card tile, the badge count, the lane
 * grouping and the conflict and busy answers. The components only render what
 * these return; the server's answers (`allowed_actions`, `permissions`,
 * `waiting_for`, `my.waiting_for_me`) decide, the browser never re-derives a role.
 *
 * Words follow DESIGN.md C1: only what waits on the signed-in operator takes the
 * warning tone ("Waiting for you"); others' questions, lapsing leases, WIP over
 * the limit, unmet dependencies and dates are plain or muted words.
 */

// ─────────────────────────── writes ─────────────────────────────

/** One id per intent: a UUID, which the server's `^[A-Za-z0-9._:-]{8,64}$` accepts. */
export function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Sends one write, and once more with the same request id when the first try
 * failed in transport (no answer from the server): the server either did not
 * see it, or replays the stored result (`replayed: true`) without acting twice.
 * A server answer, refusal or not, is never retried.
 */
export async function sendWrite<T>(run: () => Promise<T>, isTransportError: (error: unknown) => boolean): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isTransportError(error)) throw error;
    return run();
  }
}

// ─────────────────────────── shapes this module reads ─────────────────────────────

interface FieldErrorLike {
  field: string;
  message: string;
  next_step?: string;
}
interface ErrorLike {
  code: string;
  message: string;
  field_errors?: FieldErrorLike[];
  retry_after?: number;
  details?: Record<string, unknown>;
}
interface LeaseLike {
  holder_id: string;
  connection_bound: boolean;
  disconnected_at: string | null;
  expires_at: string;
}
interface CardLike {
  id: string;
  number: number;
  column: string | null;
  prio: string;
  asking: boolean;
  waiting_for: string[];
  waits_on: number[];
  lease: LeaseLike | null;
}
interface MemberLike {
  id: string;
  name: string;
}
interface ColumnLike {
  key: string;
  title: string;
  wip_limit: number | null;
  count: number;
}

// ─────────────────────────── names ─────────────────────────────

/** The signed-in console user as a board principal (design D3: `admin:<admin_users.id>`). */
export function consolePrincipal(user: { id: number | string } | null | undefined): string | null {
  return user ? `admin:${user.id}` : null;
}

/** A principal's display name from the board members, else a short readable form of the id. */
export function principalName(id: string | null | undefined, members: readonly MemberLike[] | undefined, me?: string | null): string {
  if (!id) return "Unknown";
  if (me && id === me) return "You";
  const member = members?.find((entry) => entry.id === id);
  if (member) return member.name;
  if (id === "system") return "System";
  const [kind, rest = ""] = id.split(":");
  if (kind === "agent") return `Agent ${rest.slice(0, 8)}`;
  if (kind === "admin") return `Console user ${rest}`;
  if (kind === "legacy") return "Previous board";
  return id;
}

// ─────────────────────────── card tile words ─────────────────────────────

/** Only the prio that differs from normal is said; normal is no word at all. */
export function prioWord(prio: string): string | null {
  return prio === "urgent" ? "Urgent" : prio === "someday" ? "Someday" : null;
}

/** The questions marker: warning words only for the signed-in recipient (C1). `count`: how many of the card's questions wait for them, once the inbox is read. */
export function waitingWords(
  card: Pick<CardLike, "asking" | "waiting_for">,
  me: string | null,
  members?: readonly MemberLike[],
  count = 1,
): { text: string; mine: boolean } | null {
  if (!card.asking || !card.waiting_for.length) return null;
  if (me && card.waiting_for.includes(me)) return { text: count > 1 ? `${count} questions wait for you` : "Waiting for you", mine: true };
  const n = card.waiting_for.length;
  return { text: n === 1 ? `Waiting for ${principalName(card.waiting_for[0], members)}` : `Waiting for ${n}`, mine: false };
}

/** "Waits on #4, #7" (muted); nothing when every dependency is done. */
export function waitsOnWords(card: Pick<CardLike, "waits_on">): string | null {
  return card.waits_on.length ? `Waits on ${card.waits_on.map((n) => `#${n}`).join(", ")}` : null;
}

/**
 * The holder line: who holds the card and, while a connection-bound holder is
 * detached or the lease lives only by its timer, when it lapses. Never a warning.
 */
export function holderWords(
  lease: LeaseLike | null,
  members: readonly MemberLike[] | undefined,
  me: string | null,
): { text: string; lapsesAt: string | null; free: boolean } {
  if (!lease) return { text: "Free", lapsesAt: null, free: true };
  const lapses = !lease.connection_bound || lease.disconnected_at !== null;
  return { text: principalName(lease.holder_id, members, me), lapsesAt: lapses ? lease.expires_at : null, free: false };
}

/** "2 of 3", and over the limit "4 cards, limit 3": an advisory, never a tone. */
export function wipWords(column: ColumnLike): { text: string; over: boolean } | null {
  if (!column.wip_limit) return null;
  const over = column.count > column.wip_limit;
  return { text: over ? `${column.count} cards, limit ${column.wip_limit}` : `${column.count} of ${column.wip_limit}`, over };
}

// ─────────────────────────── grouping ─────────────────────────────

/**
 * The lanes as the board and the list show them: the derived Questions lane
 * first (its cards keep their real lane; what waits for `me` leads it), then
 * every lane in board order.
 */
export function groupCards<C extends CardLike>(columns: readonly { key: string }[], cards: readonly C[], me: string | null = null): { questions: C[]; lanes: Map<string, C[]> } {
  const lanes = new Map<string, C[]>(columns.map((column) => [column.key, [] as C[]]));
  const mine: C[] = [];
  const others: C[] = [];
  for (const card of cards) {
    if (card.asking) (me && card.waiting_for.includes(me) ? mine : others).push(card);
    else lanes.get(card.column ?? "")?.push(card);
  }
  return { questions: [...mine, ...others], lanes };
}

// ─────────────────────────── moves and history ─────────────────────────────

interface StepLike {
  to: string;
  reopens: boolean;
}

/**
 * The one move offered as a button: the step the lane names as its next, else the first that goes on
 * (an evidence board's rule that does not reopen the card; a free board's following lane). A finished or
 * blocked card has none. Every other move sits in the menu.
 */
export function nextStep<A extends StepLike & { rule: string }>(columns: readonly { key: string; kind: string; next: string | null }[], lane: string | null, possible: readonly A[]): A | null {
  const at = columns.findIndex((column) => column.key === lane);
  const here = columns[at];
  const named = here?.next ? possible.find((action) => action.to === here.next) : undefined;
  if (named) return named;
  const ruled = possible.find((action) => action.rule !== "move" && !action.reopens);
  if (ruled) return ruled;
  if (!here || here.kind === "terminal" || here.kind === "blocked") return null;
  const following = columns[at + 1];
  return (following && following.kind !== "blocked" && possible.find((action) => action.to === following.key)) || null;
}

/** Whether the board's own rules (`board_rules`) let somebody who only takes part move a card out of this lane at all. */
export function participantMayMove(rules: { transitions: readonly { from: string | readonly string[]; roles: readonly string[] }[] } | undefined, lane: string | null): boolean {
  return !!rules?.transitions.some(({ from, roles }) => roles.includes("participate") && [from].flat().some((key) => key === "*" || key === lane));
}

/** The lanes a manager may put this card in against the rules, with a reason: the server names each. */
export function correctionLanes<C extends { key: string }>(columns: readonly C[], actions: readonly { to: string; allowed: boolean; correction: boolean }[] | undefined): C[] {
  return columns.filter((column) => actions?.some((action) => action.correction && action.allowed && action.to === column.key));
}

/** The newest page of a history before what was already shown, each event once. */
export function withEarlier<E extends { id: number }>(newest: readonly E[], shown: readonly E[]): E[] {
  const ids = new Set(newest.map((event) => event.id));
  return [...newest, ...shown.filter((event) => !ids.has(event.id))];
}

const EVENT_WORDS: Record<string, string> = {
  "card.created": "created the card", "card.updated": "changed the card", "card.moved": "moved the card", "card.reordered": "reordered the card",
  "card.archived": "archived the card", "card.restored": "restored the card", "card.imported": "imported the card",
  "claim.acquired": "took the card", "claim.released": "gave the card back", "claim.expired": "lost the card: the hold ended", "claim.taken_over": "took the card over",
  "evidence.added": "recorded a check or a decision", "comment.added": "commented", "comment.edited": "edited a comment",
  "question.created": "asked a question", "question.answered": "answered a question", "question.replied": "replied to a question", "question.followup": "asked again",
  "question.message_edited": "edited an answer", "question.closed": "closed a question", "question.answer_handling_recorded": "worked on an answer", "question.answer_decision_recorded": "decided a point",
};

/** What an entry of the card's history says after the name of who did it. An event this console does not know keeps its own name. */
export function eventWords(event: { type: string; data: Record<string, unknown> }, columns: readonly { key: string; title: string }[]): string {
  if (event.type === "card.moved" && typeof event.data.to === "string") return `moved the card to ${columns.find((column) => column.key === event.data.to)?.title ?? event.data.to}`;
  return EVENT_WORDS[event.type] ?? event.type;
}

// ─────────────────────────── calls to action ─────────────────────────────

/** Per card, how many questions and decisions wait for the signed-in operator: the Board tab's number, card by card (BRD-1). */
export function waitingPerCard(inbox: { open_for_me?: InboxRef[]; decisions_for_me?: InboxRef[] } | undefined): ReadonlyMap<number, number> {
  const counts = new Map<number, number>();
  for (const { card } of [...(inbox?.open_for_me ?? []), ...(inbox?.decisions_for_me ?? [])]) if (card) counts.set(card.number, (counts.get(card.number) ?? 0) + 1);
  return counts;
}
type InboxRef = { card: { number: number } | null };

/**
 * The count a Board tab or Projects rail badge shows: questions and decision
 * points waiting for the signed-in operator (`counts.waiting_for_you`). `undefined` (no badge) at zero,
 * while the inbox has not answered, or when it failed: never "0" (NAV-4).
 */
export function waitingBadge(inbox: { counts?: { waiting_for_you?: number; open_for_me?: number } } | undefined, failed: boolean): number | undefined {
  if (failed || !inbox?.counts) return undefined;
  const n = inbox.counts.waiting_for_you ?? inbox.counts.open_for_me ?? 0;
  return n > 0 ? n : undefined;
}

// ─────────────────────────── refusals ─────────────────────────────

/** A `version_conflict`: who changed the card and when, for "Show their version" / "Keep mine". */
export function conflictOf(error: ErrorLike | null): { currentRevision: number; by: string | null; at: string | null } | null {
  if (!error || error.code !== "version_conflict") return null;
  const details = error.details ?? {};
  const current = typeof details.current_revision === "number" ? details.current_revision : null;
  if (current === null) return null;
  return {
    currentRevision: current,
    by: typeof details.updated_by === "string" ? details.updated_by : null,
    at: typeof details.updated_at === "string" ? details.updated_at : null,
  };
}

/** A `claim_busy`: who holds the card and when to try again. */
export function busyOf(error: ErrorLike | null): { holder: string | null; retryAfter: number | null; nextStep: string | null } | null {
  if (!error || error.code !== "claim_busy") return null;
  const claim = (error.details?.claim ?? null) as { holder_id?: unknown } | null;
  return {
    holder: typeof claim?.holder_id === "string" ? claim.holder_id : null,
    retryAfter: typeof error.retry_after === "number" ? error.retry_after : null,
    nextStep: typeof error.details?.next_step === "string" ? error.details.next_step : null,
  };
}

/**
 * Field errors keyed by the form field they belong to. A server path such as
 * `patch.goal` or `params.release_version` lands on `goal` / `release_version`.
 */
export function fieldErrorMap(errors: readonly FieldErrorLike[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const error of errors ?? []) {
    const key = error.field.replace(/^(patch|params)\./, "");
    const text = error.next_step ? `${error.message} ${error.next_step}` : error.message;
    out[key] = out[key] ? `${out[key]} ${text}` : text;
  }
  return out;
}

/** The sentence beside the control that caused a refusal (INT-5). */
export function refusalSentence(error: ErrorLike | null, names?: (id: string) => string): string | null {
  if (!error) return null;
  const busy = busyOf(error);
  if (busy) {
    const holder = busy.holder ? (names ? names(busy.holder) : busy.holder) : "Someone else";
    const later = busy.retryAfter ? ` Try again in ${busy.retryAfter < 120 ? `${busy.retryAfter} s` : `${Math.ceil(busy.retryAfter / 60)} min`}.` : "";
    return `${holder} is working on this card.${later}`;
  }
  return error.message;
}

// ─────────────────────────── questions ─────────────────────────────

/** The choices a question can be answered with: every one of them, the recommended one first, and none where it wants words. */
export function answerChoices<C extends { id: string }>(question: { answer_mode: string; choices: readonly C[]; recommended?: { choice_id: string } | null }): readonly C[] {
  if (question.answer_mode === "text") return [];
  const best = question.choices.filter((choice) => choice.id === question.recommended?.choice_id);
  return [...best, ...question.choices.filter((choice) => !best.includes(choice))];
}

/** The draft key of a reply composer, per question and signed-in principal. */
export function draftKey(questionId: string, me: string | null): string {
  return `board.reply.${me ?? "anon"}.${questionId}`;
}

// ─────────────────────────── card fields ─────────────────────────────

/** The card fields the console edits, in the server's order (`permissions.ts` FIELD_DEFS). */
export const CARD_FIELDS = [
  { key: "title", label: "Title", type: "text", max: 300 },
  { key: "description", label: "Description", type: "markdown", max: 32_000 },
  { key: "problem", label: "Problem", type: "markdown", max: 8_000 },
  { key: "goal", label: "Goal", type: "markdown", max: 8_000 },
  { key: "solution", label: "Solution", type: "markdown", max: 8_000 },
  { key: "repro_steps", label: "Steps to reproduce", type: "markdown", max: 8_000 },
  { key: "acceptance_criteria", label: "Acceptance criteria", type: "markdown", max: 8_000 },
  { key: "card_type", label: "Type", type: "card_type", max: null },
  { key: "prio", label: "Prio", type: "prio", max: null },
  { key: "affected_version", label: "Affected version", type: "text", max: 100 },
  { key: "fixed_in", label: "Fixed in", type: "text", max: 100 },
  { key: "manual_note", label: "Manual note", type: "markdown", max: 8_000 },
] as const;

/** The card types of the board (`constants.ts` CARD_TYPE_LABELS); "" sends null. */
export const CARD_TYPE_OPTIONS = [
  { value: "", label: "No type" },
  { value: "bug", label: "Bug" },
  { value: "feature", label: "Feature request" },
  { value: "improvement", label: "Improvement" },
  { value: "question", label: "Question about the domain" },
] as const;

export const PRIO_OPTIONS = [
  { value: "urgent", label: "Urgent" },
  { value: "normal", label: "Normal" },
  { value: "someday", label: "Someday" },
] as const;

/** The transition parameters the dialog asks for, in words. */
export const PARAM_FIELDS: Record<string, { label: string; type: "check" | "text" | "long"; hint?: string }> = {
  production_confirmed: { label: "Production confirmed", type: "check", hint: "The change is live in production; a commit is not enough." },
  release_version: { label: "Release version", type: "text" },
  feedback: { label: "Feedback", type: "long", hint: "The actual feedback, quoted; never invented." },
  finding: { label: "Finding", type: "long" },
  reason: { label: "Reason", type: "long" },
  note: { label: "Note", type: "long" },
};

/**
 * The patch of a form: only the fields whose text differs from the card, empty
 * text as null for optional fields. Unchanged fields are not sent, so a save
 * never overwrites what someone else changed in a field this form did not touch.
 */
export function changedFields(card: Record<string, unknown>, values: Record<string, string>): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(values)) {
    const before = card[key] === null || card[key] === undefined ? "" : String(card[key]);
    if (value === before) continue;
    patch[key] = value === "" && key !== "title" ? null : value;
  }
  return patch;
}

/** Card fields a refused transition names as missing; they are filled in the dialog and sent as its patch. */
export function missingCardFields(missing: readonly FieldErrorLike[]): string[] {
  const keys = new Set<string>(CARD_FIELDS.map((field) => field.key));
  return [...new Set(missing.map((error) => error.field.replace(/^patch\./, "")).filter((field) => keys.has(field)))];
}
