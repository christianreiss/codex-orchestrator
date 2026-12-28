/**
 * App keys whose requests this server refused itself, by the last answer it gave them (`refusal` on a key,
 * set by the server for a day and gone once such a request is answered again). The API keys page and the
 * Overview's Needs you read the same rule; the API ports it for Chatty's starters (api/src/services/
 * chatty/needs-you.ts `keysSignal`).
 *
 * Import-free at runtime so `node --test` loads it.
 */
import type { AdminApiKey, KeyRefusal } from "../../api/types";

type KeyState = Pick<AdminApiKey, "is_active" | "expires_at" | "refusal">;

/** The refusal that stands: a key that is off or expired is refused on purpose and waits for nobody. */
export function standingRefusal(key: KeyState, now: number = Date.now()): KeyRefusal | null {
  if (!key.refusal || !key.is_active) return null;
  return key.expires_at && Date.parse(key.expires_at) <= now ? null : key.refusal;
}

/** How many app keys are refused, and the name when it is only one. */
export function keysSignal(keys: readonly (KeyState & Pick<AdminApiKey, "name">)[], now: number = Date.now()): { refused: number; name: string | null } {
  const refused = keys.filter((key) => standingRefusal(key, now));
  return { refused: refused.length, name: refused.length === 1 ? refused[0]!.name : null };
}
