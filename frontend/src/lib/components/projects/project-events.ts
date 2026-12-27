/**
 * A project's event log in words. The server records a type, an action and a payload ("note" "update");
 * this says what that was. An event without words of its own still reads as "Something updated", and the
 * opened entry always shows the recorded name. No Svelte, so it is unit-testable.
 */

export type EventPart = string | { text: string; mono?: boolean; /** A card's id: the text is a link to it. */ card?: string };
export interface EventLike { eventType?: string | null; action: string; entityType?: string | null; entityId?: string | number | null; payloadJson?: Record<string, unknown> | null; cardId?: string | null }
export interface EventNames { card: (id: string) => string | undefined; lane: (key: string) => string | undefined }

/** What the board records. `{card}` is the card, `{on}` the same with its preposition: a question need not belong to one. */
const BOARD: Record<string, string> = {
  "board.created": "Board created", "board.settings_changed": "Board settings changed", "board.imported": "Cards imported",
  "card.created": "{card} created", "card.updated": "{card} edited", "card.moved": "{card} moved to {lane}", "card.reordered": "{card} reordered", "card.archived": "{card} archived", "card.restored": "{card} restored",
  "claim.acquired": "{card} taken", "claim.released": "{card} given back", "claim.expired": "The lease on {card} lapsed", "claim.taken_over": "{card} taken over",
  "comment.added": "Comment{on}", "comment.edited": "Comment{on} edited", "evidence.added": "Check or decision recorded{on}",
  "question.created": "Question asked{on}", "question.answered": "Question{on} answered", "question.replied": "Reply to a question{on}", "question.followup": "Asked again{on}",
  "question.message_edited": "Answer{on} edited", "question.closed": "Question{on} closed", "question.answer_handling_recorded": "Answer{on} worked on", "question.answer_decision_recorded": "Decision made{on}",
};
/** The first board stored its events under shorter names. */
const EARLIER: Record<string, string> = {
  create: "card.created", move: "card.moved", update: "card.updated", archive: "card.archived", delete: "card.archived",
  claim: "claim.acquired", claim_renew: "claim.acquired", claim_recovered: "claim.acquired", claim_expired: "claim.expired", release: "claim.released", reclaim: "claim.released", force_release: "claim.taken_over",
};
/** Everything else: what it is called, the payload field with its name, and whether that name is an identifier. */
const THINGS: Record<string, readonly [name: string, field?: string, mono?: boolean]> = {
  note: ["Note", "header"], file: ["File", "stored_name", true], feedback: ["Report", "title"], changelog: ["Changelog entry", "title"], memory: ["Memory", "key", true],
  todo: ["To-do", "title"], project: ["Project"], about: ["Project details"], roster: ["Roster"],
};
const VERBS: Record<string, string> = {
  create: "added", created: "added", update: "updated", updated: "updated", delete: "deleted", deleted: "deleted", archive: "archived", unarchive: "reopened", done: "done", undone: "reopened",
};

const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");
const spaced = (value: string): string => value.replace(/[._]+/g, " ").trim();
const capital = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

/** The recorded name, e.g. "note.update"; a board event already carries its own ("card.moved"). */
export const recordedName = (event: EventLike): string => (event.eventType && !(event.eventType === "board" && event.action.includes(".")) ? `${event.eventType}.${event.action}` : event.action);

export const plainEvent = (parts: readonly EventPart[]): string => parts.map((part) => (typeof part === "string" ? part : part.text)).join("");

export function eventSentence(event: EventLike, names: EventNames): EventPart[] {
  const data = event.payloadJson ?? {};
  const onBoard = event.eventType === "board" || (event.eventType === "card" && event.entityType === "card");
  const template = onBoard ? BOARD[event.eventType === "board" ? event.action : (EARLIER[event.action] ?? event.action)] : undefined;
  if (template) {
    const id = event.cardId || (event.entityType === "card" ? text(event.entityId) : "");
    const number = text(data.card_number) || text(data.number);
    const known = (id && names.card(id)) || [number && `#${number}`, text(data.title)].filter(Boolean).join(" ");
    const card: EventPart = known ? { text: known, ...(id ? { card: id } : {}) } : id ? { text: "a card", card: id } : "a card";
    const parts = template.split(/(\{\w+\})/).flatMap((piece): EventPart[] => {
      if (piece === "{card}") return [card];
      if (piece === "{on}") return id || known ? [" on ", card] : [];
      if (piece === "{lane}") return [names.lane(text(data.to)) ?? (text(data.to) || "another lane")];
      return piece ? [piece] : [];
    });
    const [first] = parts;
    if (typeof first === "string") parts[0] = capital(first);
    else if (first) parts[0] = { ...first, text: capital(first.text) };
    return parts;
  }
  const verb = VERBS[event.action] ?? (spaced(event.action) || "changed");
  const [name, field, mono] = THINGS[event.eventType ?? ""] ?? [capital(spaced(event.eventType || event.entityType || "Something"))];
  const called = (field && text(data[field])) || (field && event.eventType !== "note" && text(event.entityId) ? `#${text(event.entityId)}` : "");
  return called ? [`${name} `, { text: called, ...(mono ? { mono } : {}) }, ` ${verb}`] : [`${name} ${verb}`];
}
