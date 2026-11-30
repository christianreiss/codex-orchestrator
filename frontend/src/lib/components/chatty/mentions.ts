/**
 * `@` mentions in the Chatty composer. Pure (no runtime imports) so `node
 * --test` can load it. The picker offers objects the console already lists;
 * the message carries only `{kind, id}`, and the API reads each one with the
 * operator's own read permission (it drops and counts the rest).
 */

export type MentionKind = "host" | "account" | "project" | "workflow" | "skill";
/** `detail` tells similar names apart in the list (a host's status, an account's engine). */
export interface MentionCandidate { kind: MentionKind; id: string; label: string; detail?: string }
export interface Mention { kind: MentionKind; id: string }
/** The API takes at most five. */
export const MAX_MENTIONS = 5;
export const MENTION_KIND_LABEL: Record<MentionKind, string> = { host: "Host", account: "Account", project: "Project", workflow: "Workflow", skill: "Skill" };

/** The `@query` the caret is in: an `@` at the start or after whitespace, then no whitespace. */
export function mentionToken(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([^\s@]{0,60})$/.exec(before);
  if (!match) return null;
  return { start: before.length - match[2]!.length - 1, query: match[2]! };
}

/** Best matches first: a name that starts with the query, then one containing it; shorter names first. */
export function mentionMatches(query: string, candidates: readonly MentionCandidate[], limit = 8): { items: MentionCandidate[]; more: number } {
  const q = query.toLocaleLowerCase();
  const scored = candidates
    .map((c) => {
      const label = c.label.toLocaleLowerCase();
      const rank = !q ? 1 : label.startsWith(q) ? 0 : label.includes(q) ? 1 : -1;
      return { c, rank };
    })
    .filter((s) => s.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.c.label.length - b.c.label.length || a.c.label.localeCompare(b.c.label));
  return { items: scored.slice(0, limit).map((s) => s.c), more: Math.max(0, scored.length - limit) };
}

/** Replaces the `@query` token with `@label ` and returns the new text and caret. */
export function insertMention(text: string, token: { start: number; query: string }, label: string): { text: string; caret: number } {
  const end = token.start + 1 + token.query.length;
  const inserted = `@${label} `;
  const rest = text.slice(end).replace(/^ /, "");
  return { text: text.slice(0, token.start) + inserted + rest, caret: token.start + inserted.length };
}

/** Chosen mentions still written in the draft, without duplicates, at most five. */
export function activeMentions(text: string, chosen: readonly MentionCandidate[]): MentionCandidate[] {
  const seen = new Set<string>();
  return chosen.filter((m) => {
    const key = `${m.kind}:${m.id}`;
    if (seen.has(key) || !text.includes(`@${m.label}`)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_MENTIONS);
}

/** Removes one mention's `@label` from the draft (the chip's remove button). */
export function removeMention(text: string, mention: MentionCandidate): string {
  return text.replace(`@${mention.label} `, "").replace(`@${mention.label}`, "").replace(/ {2,}/g, " ");
}

/** What the message sends. */
export const mentionPayload = (mentions: readonly MentionCandidate[]): Mention[] => mentions.map(({ kind, id }) => ({ kind, id }));
