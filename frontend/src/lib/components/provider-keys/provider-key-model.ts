/**
 * Pure rules for the provider key tabs and the source switch: the order the
 * next request tries keys in (credit left by soonest reset, then sticky round
 * robin, then used-up credits), a key's monthly credit bar, the failover
 * consequence of removing a key, reordering and error wording. The "Answered by" labels live
 * in `api-keys/gateway-model.ts`.
 *
 * Import-free at runtime (type imports are erased) so `node --test` loads it
 * without the `#lib` alias or svelte-query.
 */
import type { ProviderKey, ProviderKeyCredit, ProviderKeyProvider, ProviderKeyVerificationState } from "../../api/types";

export type BadgeTone = "success" | "secondary" | "danger" | "warning" | "outline";

export const VERIFICATION: Record<ProviderKeyVerificationState, { label: string; tone: BadgeTone }> = {
  valid: { label: "Verified", tone: "success" },
  invalid: { label: "Rejected", tone: "danger" },
  unverified: { label: "Unchecked", tone: "outline" },
  error: { label: "Check failed", tone: "warning" },
};

/** A failover candidate: `active` and not rejected by the provider. */
export function isUsable(key: Pick<ProviderKey, "state" | "verification_state">): boolean {
  return key.state === "active" && key.verification_state !== "invalid";
}

/** One provider's keys in failover order (sort order, then id), as the server tries them. */
export function failoverOrder<K extends Pick<ProviderKey, "sort_order" | "id">>(keys: readonly K[]): K[] {
  return [...keys].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/**
 * The table order: keys with credit left by soonest reset, then keys without
 * a credit in their manual order, then used-up credits. It mirrors the server's
 * tiers but keeps every key (paused and rejected ones too) and does not rotate
 * to the key in use, so Move up/down moves a row where it is shown.
 */
export function displayOrder<K extends Pick<ProviderKey, "sort_order" | "id" | "credit">>(keys: readonly K[]): K[] {
  const manual = failoverOrder(keys);
  const left = manual
    .filter((key) => key.credit && !key.credit.exhausted)
    .sort((a, b) => Date.parse(a.credit!.next_reset_at) - Date.parse(b.credit!.next_reset_at));
  return [...left, ...manual.filter((key) => !key.credit), ...manual.filter((key) => key.credit?.exhausted)];
}

/**
 * The provider's complete manual order after moving `id` past its neighbour
 * among `subset` (the keys without a credit), or null when it cannot move. The
 * other keys keep their places; the server needs every id once.
 */
export function moveAmong(allIds: readonly number[], subset: readonly number[], id: number, delta: -1 | 1): number[] | null {
  const index = subset.indexOf(id);
  const neighbour = subset[index + delta];
  if (index < 0 || neighbour === undefined) return null;
  const next = [...allIds];
  const a = next.indexOf(id);
  const b = next.indexOf(neighbour);
  if (a < 0 || b < 0) return null;
  [next[a], next[b]] = [next[b]!, next[a]!];
  return next;
}

/** 1 → "1st", 2 → "2nd", 11 → "11th". */
export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

/**
 * The key in use and the one after it, wrapping around: the order the server
 * tries a provider's usable keys in (sticky round robin), ignoring cooldowns.
 */
export function rotationFrom<K extends Pick<ProviderKey, "sort_order" | "id" | "state" | "verification_state">>(
  keys: readonly K[],
  currentId: number | null,
): K[] {
  const usable = failoverOrder(keys).filter(isUsable);
  const start = Math.max(0, usable.findIndex((key) => key.id === currentId));
  return [...usable.slice(start), ...usable.slice(0, start)];
}

/**
 * The usable keys in the order the next request tries them: the server's
 * `key_order` when it sent one (credit tiers included), else the sticky
 * round robin from the key in use.
 */
export function tryOrder<K extends Pick<ProviderKey, "sort_order" | "id" | "state" | "verification_state">>(
  keys: readonly K[],
  provider: { key_order?: readonly number[]; current_key_id?: number | null },
): K[] {
  if (!provider.key_order) return rotationFrom(keys, provider.current_key_id ?? null);
  const byId = new Map(keys.map((key) => [key.id, key]));
  return provider.key_order.flatMap((id) => {
    const key = byId.get(id);
    return key && isUsable(key) ? [key] : [];
  });
}

/** Usable, with monthly credit left: the only keys an API that drains the credit asks. */
export const hasCreditLeft = (key: Pick<ProviderKey, "state" | "verification_state" | "credit">): boolean =>
  isUsable(key) && Boolean(key.credit) && !key.credit!.exhausted;

/** Whether the provider's API spends monthly credit only, then hands over to a subscription. */
export const drainsCredit = (provider: { source?: string; fallback?: string | null }): boolean =>
  provider.source === "upstream" && provider.fallback === "credit_drain";

/** The keys the provider's API asks, in order: `tryOrder`, or of it only the keys with credit left. */
export function apiOrder<K extends Pick<ProviderKey, "sort_order" | "id" | "state" | "verification_state" | "credit">>(
  keys: readonly K[],
  provider: { source?: string; fallback?: string | null; key_order?: readonly number[]; current_key_id?: number | null },
): K[] {
  const order = tryOrder(keys, provider);
  return drainsCredit(provider) ? order.filter(hasCreditLeft) : order;
}

/** The monthly credit of all usable keys together; null when none carries one. */
export function creditPool(keys: readonly ProviderKey[]): { keys: number; leftCents: number; amountCents: number; nextResetAt: string } | null {
  const credited = keys.filter((key) => isUsable(key) && key.credit);
  if (credited.length === 0) return null;
  const sum = (of: (credit: ProviderKeyCredit) => number) => credited.reduce((total, key) => total + of(key.credit!), 0);
  return {
    keys: credited.length,
    leftCents: sum((credit) => (credit.exhausted ? 0 : Math.max(0, credit.remaining_cents))),
    amountCents: sum((credit) => credit.amount_cents),
    nextResetAt: credited.map((key) => key.credit!.next_reset_at).sort((a, b) => Date.parse(a) - Date.parse(b))[0]!,
  };
}

/** Who answers an API that drains the monthly credit now, how much is left and when it renews. */
export function drainSummary(keys: readonly ProviderKey[], provider: Parameters<typeof apiOrder>[1] & { base_path: string | null }): string {
  const api = provider.base_path ?? "The API";
  const pool = creditPool(keys);
  if (!pool) return `No usable key carries a monthly credit, so a subscription answers ${api}.`;
  const [first] = apiOrder(keys, provider);
  const day = resetDay(pool.nextResetAt);
  const renews = pool.keys === 1 ? `It renews on ${day}` : `The next renewal is on ${day}`;
  if (!first) return `The monthly credit is used up: a subscription answers ${api} now. ${renews} (00:00 UTC); then the keys answer again.`;
  const across = pool.keys === 1 ? "" : ` across ${pool.keys} keys`;
  return `${formatCents(pool.leftCents)} of ${formatCents(pool.amountCents)} monthly credit left${across}. ${first.label} answers ${api} now; when the credit is used up, a subscription does. ${renews} (00:00 UTC).`;
}

/** Whole dollars from $10 up, cents below: "$143", "$9.50", "$0". */
export function formatCents(cents: number): string {
  const value = Math.max(0, cents) / 100;
  if (value >= 10 || Number.isInteger(value)) return `$${Math.floor(value).toLocaleString("en-US")}`;
  return `$${value.toFixed(2)}`;
}

/** The UTC calendar day of a reset, "12 Dec": the credit renews at 00:00 UTC. */
export function resetDay(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

export type CreditTone = "primary" | "warning" | "destructive";

/**
 * A key's monthly credit as a bar: full when nothing is spent, empty when it
 * is used up. `text` is the visible line ("$143 of $200 left · resets 12 Dec"),
 * `label` the accessible value text: the visible words, then whose figure it is. Under a tenth left is a warning; used up,
 * by the estimate or because the provider refused, is destructive and said in
 * words (VIS-4).
 */
export function creditBar(credit: ProviderKeyCredit): { percentLeft: number; tone: CreditTone; text: string; label: string; state: string } {
  const amount = Math.max(1, credit.amount_cents);
  const left = credit.exhausted ? 0 : Math.max(0, Math.min(credit.remaining_cents, amount));
  const percentLeft = Math.round((left / amount) * 100);
  const reset = resetDay(credit.next_reset_at);
  const resets = reset ? ` · resets ${reset}` : "";
  const state = credit.provider_refused_at ? "Used up (refused by provider)" : credit.exhausted ? "Used up" : "";
  const tone: CreditTone = credit.exhausted ? "destructive" : left < amount / 10 ? "warning" : "primary";
  const amountText = formatCents(credit.amount_cents);
  const text = `${formatCents(left)} of ${amountText} left${resets}`;
  return {
    percentLeft,
    tone,
    text,
    label: `${state ? `${state} · ` : ""}${text}${reset ? " (00:00 UTC)" : ""}, an estimate by this server`,
    state,
  };
}

/**
 * What the provider's own signals say about a credit, as tooltip sentences:
 * the estimate at the provider's refusal (and, for a cycle this server metered
 * from its start, how far off it was), the renewal check while refused, and a
 * renewal seen earlier. Empty when there is nothing to say.
 */
export function creditCalibrationNotes(credit: ProviderKeyCredit): string[] {
  const notes: string[] = [];
  if (credit.provider_refused_at) {
    if (credit.refused_estimate_cents !== null && credit.refused_estimate_cents !== undefined) {
      notes.push(`When the provider refused, this server had estimated ${formatCents(credit.refused_estimate_cents)} spent.`);
      const error = credit.estimate_error_percent;
      if (credit.fully_metered && error !== null && error !== undefined) {
        notes.push(
          error === 0
            ? "The estimate matched the credit."
            : `The estimate was ${Math.abs(error).toLocaleString("en-US", { maximumFractionDigits: 1 })} % ${error < 0 ? "below" : "above"} the credit.`,
        );
      } else {
        notes.push("This cycle did not start at a renewal this server saw, so the gap does not measure the estimate's accuracy.");
      }
    }
    notes.push("This server tries the key every 30 minutes; once it works again a new cycle starts and the reset day is taken from that date.");
  }
  if (credit.renewed_at) {
    const day = resetDay(credit.renewed_at);
    if (day) notes.push(`Renewal seen on ${day}; the reset day was taken from it.`);
  }
  return notes;
}

/** Dollars typed in a form ("200", "199.50", "$200") as whole cents, or null when it is not an amount. */
export function parseDollars(value: string): number | null {
  const text = value.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * What changes for traffic when `key` stops being a candidate (deleted or
 * paused). "The next key takes over" is only true while another usable key
 * exists; for the last one the answer depends on how the API is answered: a
 * fallback lets the subscription answer, without one the requests fail.
 */
export function removalConsequence(
  key: ProviderKey,
  siblings: readonly ProviderKey[],
  provider: Pick<ProviderKeyProvider, "label" | "base_path" | "source"> & { fallback?: string | null; current_key_id?: number | null; key_order?: readonly number[] },
): { text: string; lastUsable: boolean } {
  const api = provider.base_path ?? "the API";
  if (!isUsable(key)) {
    return { text: "It is not in the failover order now, so no request is answered differently.", lastUsable: false };
  }
  const draining = drainsCredit(provider);
  if (draining && !hasCreditLeft(key)) {
    return {
      text: `It has no monthly credit left, so ${api} does not use it now. Only gateway keys with their own choice of provider API key can still reach it.`,
      lastUsable: false,
    };
  }
  const rotation = apiOrder(siblings, provider);
  const others = rotation.filter((entry) => entry.id !== key.id);
  if (others.length > 0) {
    const inUse = rotation[0]?.id === key.id;
    return {
      text: inUse
        ? `It is the key in use. The next key, ${others[0]!.label}, takes over.`
        : `It is not the key in use, so requests still go to ${others[0]!.label}; it only leaves the failover order.`,
      lastUsable: false,
    };
  }
  if (draining) {
    return {
      text: `It is the last ${provider.label} key with monthly credit left, so a subscription answers ${api} from now on, spending subscription quota, until a credit renews or another key with credit is added.`,
      lastUsable: true,
    };
  }
  const last = `It is the last usable ${provider.label} key.`;
  if (provider.source !== "upstream") {
    return {
      text: `${last} ${api} is answered by Subscription, so only gateway keys pinned to a provider API key are affected: those pinned to Provider API key fail until another key is added, and those pinned to Provider API key, then subscription get a subscription answer instead.`,
      lastUsable: true,
    };
  }
  if (provider.fallback === "emulated") {
    return {
      text: `${last} ${api} is answered by Provider API key, then subscription, so a subscription answers its requests instead, spending subscription quota, until another key is added.`,
      lastUsable: true,
    };
  }
  return {
    text: `${last} ${api} is answered by Provider API key, so its requests fail (503) until another key is added or the API is answered by a subscription.`,
    lastUsable: true,
  };
}

/**
 * Where a key is pinned to go first: "/v1 and 2 gateway keys". Null when it is
 * pinned nowhere (or the server predates pins).
 */
export function pinnedWhere(key: Pick<ProviderKey, "pinned_by">, basePath: string | null): string | null {
  const parts: string[] = [];
  if (key.pinned_by?.surface) parts.push(basePath ?? "its API");
  const gateway = key.pinned_by?.gateway_keys ?? 0;
  if (gateway > 0) parts.push(`${gateway} gateway ${gateway === 1 ? "key" : "keys"}`);
  return parts.length ? parts.join(" and ") : null;
}

/** The delete dialog's note on the pins a delete clears; null when there are none. */
export function pinsClearedText(key: Pick<ProviderKey, "pinned_by">, basePath: string | null): string | null {
  const where = pinnedWhere(key, basePath);
  return where ? `It is pinned to go first for ${where}. Deleting it clears those pins: they use any key in failover order again.` : null;
}

/** The subset of `ApiError` the wording needs; duck-typed to stay import-free. */
export type KeyError = { message?: string; code?: string; status?: number } | null | undefined;

export type KeyField = "label" | "key" | "base_url" | "credit_cents" | "credit_reset_day";

/** The form field a server rejection belongs to, so it can be shown beside it (INT-2). */
export function errorField(error: KeyError): KeyField | null {
  if (!error) return null;
  if (error.code === "gateway_key_not_allowed" || error.code === "provider_key_duplicate") return "key";
  if (error.code === "invalid_base_url") return "base_url";
  if (error.code === "credit_not_supported") return "credit_cents";
  if (error.code === "invalid_request") {
    const message = error.message ?? "";
    if (/^credit_reset_day\b/i.test(message)) return "credit_reset_day";
    if (/^credit_cents\b/i.test(message)) return "credit_cents";
    if (/^label\b/i.test(message)) return "label";
    if (/^key\b/i.test(message)) return "key";
    if (/^base_url\b|base url/i.test(message)) return "base_url";
  }
  return null;
}

/** One sentence per documented failure, naming the next step. Never echoes a key. */
export function keyErrorText(error: KeyError, providerLabel = "provider", engineLabel = "Its engine"): string {
  if (!error) return "";
  switch (error.code) {
    case "gateway_key_not_allowed":
      return "This is a gateway key issued by this orchestrator, not a provider API key. Paste a key from your provider account.";
    case "provider_key_duplicate":
      return `This key is already stored for ${providerLabel}.`;
    case "invalid_base_url":
      return `Base URL refused: ${error.message ?? "not an allowed address"}.`;
    case "provider_key_not_found":
      return "This key no longer exists; it was probably deleted elsewhere. The list has been refreshed.";
    case "provider_key_not_usable":
      return "Only an active key the provider has not rejected can be the key in use. Resume or verify it first.";
    case "provider_key_credit_ordered":
      return "A key with a monthly credit is used in reset order, soonest reset first. Only a key without a credit can be chosen as the key in use.";
    case "provider_key_no_credit":
      return "This key has no monthly credit. Edit the key to enter one first.";
    case "credit_not_supported":
      return `A monthly credit can be tracked for OpenAI and Anthropic keys only; there is no price table for ${providerLabel}.`;
    case "provider_key_order_mismatch":
      return "The keys changed while you were reordering. The list has been refreshed; move the key again.";
    case "engine_disabled":
      return `${engineLabel} is switched off fleet-wide. Turn it back on under Engines to add, rotate or verify ${providerLabel} keys.`;
    case "provider_key_missing":
      return `No usable ${providerLabel} key is stored. Add one under ${providerLabel} keys before answering with a provider API key.`;
    default:
      return error.message || "The request failed.";
  }
}

/** Shape checks the server repeats; run at submission only (INT-2). */
export function validateKeyValue(value: string): string | null {
  const key = value.trim();
  if (!key) return "Paste the API key.";
  if (key.length < 16 || key.length > 1024) return "A provider key is 16 to 1,024 characters long.";
  if (/\s/.test(key)) return "The key must not contain spaces or line breaks.";
  return null;
}
