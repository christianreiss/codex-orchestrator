/**
 * What becomes of an answer that arrives while its document is open in an editor (DESIGN.md INT-3): a draft
 * nobody changed follows it; a changed one is never replaced, the two stand against each other until the
 * operator has chosen.
 */
import { ApiError } from "#lib/api/client.ts";

/** `revision` names this state: a save sends it back, so that it replaces no later one. */
export type Stored<T> = { value: T; revision?: string | null };

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `same`: the state that was opened or saved here, whatever the server made of its spelling.
 * `keep`: a later state with the words of the draft, or with those it started from; only the revision moves.
 */
export function arrival<T>(draft: T, base: Stored<T> | null, next: Stored<T>): "adopt" | "keep" | "same" | "conflict" {
  if (!base) return "adopt";
  if (next.revision != null && next.revision === base.revision) return "same";
  if (sameValue(next.value, base.value) || sameValue(next.value, draft)) return "keep";
  return sameValue(draft, base.value) ? "adopt" : "conflict";
}

/** The save was refused because somebody else stored first. */
export const isStaleSave = (error: unknown): boolean => error instanceof ApiError && ["revision_conflict", "already_exists", "memory_conflict"].includes(error.code ?? "");
