/**
 * The one-tap answer to an access request, and the request's own countdown.
 *
 * `ACCESS_ALLOW_MINUTES` is `access.allow.default_minutes` in docs/contracts/status-terms.json:
 * the console's "Allow for 8 hours" and the Android app's Needs you row and sheet say and send the
 * same duration (review 2, P1-10). The server's approval window when no duration is sent is the
 * same 480 minutes.
 *
 * The countdown is the request's own: how long a request waits before the server denies it comes
 * from its `requested_at` and `expires_at`, never a constant (P2-1).
 */
import terms from "../../../../../docs/contracts/status-terms.json" with { type: "json" };

export const ACCESS_ALLOW_MINUTES: number = terms.groups.access.allow.default_minutes;

/** "8 hours", "1 hour", "45 minutes", "1 hour 30 minutes": a duration as the Allow button says it. */
export function durationWords(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hours = h === 0 ? "" : h === 1 ? "1 hour" : `${h} hours`;
  const mins = m === 0 ? "" : m === 1 ? "1 minute" : `${m} minutes`;
  return [hours, mins].filter(Boolean).join(" ") || "0 minutes";
}

/** "Deny access": the contract's `access.deny`, the same words on the console and the Android app. */
export const ACCESS_DENY_LABEL: string = terms.groups.access.deny.en;

/**
 * Open access as a fact with its end (C-12, C-13): the contract's `access.open` ("Open access until
 * 18:15") for one host and `access.open_fleet` ("Open access for all hosts until 18:15") for the
 * fleet window, the same words as the Android app. The countdown is the title, never the words.
 */
export const accessOpenText = (time: string): string => terms.groups.access.open.en.replace("{time}", time);
export const fleetOpenText = (time: string): string => terms.groups.access.open_fleet.en.replace("{time}", time);

/** "Allow for 8 hours". */
export const ACCESS_ALLOW_LABEL = `Allow for ${durationWords(ACCESS_ALLOW_MINUTES)}`;

/**
 * The "Allow domain" control on a request names what it opens and for how long (C-5): the trigger
 * "Allow *.example.net for 8 hours…" (the popover lets the operator change the duration first), the
 * confirm button the chosen duration, or that it never ends.
 */
export function domainAllowLabel(domain: string | null, covered = 1, minutes = ACCESS_ALLOW_MINUTES): string {
  const scope = domain ? `Allow *.${domain} for ${durationWords(minutes)}…` : "Allow domain…";
  return covered > 1 ? `${scope} (${covered})` : scope;
}

export function domainConfirmLabel(minutes: number, permanent: boolean): string {
  return permanent ? "Allow with no end" : `Allow for ${durationWords(minutes)}`;
}

export interface RequestTimes { requested_at?: string | null; expires_at?: string | null }

/**
 * How long this request waits in all, from its own timestamps; `fallbackMs` (the server's pending
 * TTL) only when one is missing or they do not make a span.
 */
export function requestSpanMs(r: RequestTimes, fallbackMs: number): number {
  const asked = r.requested_at ? Date.parse(r.requested_at) : NaN;
  const ends = r.expires_at ? Date.parse(r.expires_at) : NaN;
  const span = ends - asked;
  return Number.isFinite(span) && span > 0 ? span : fallbackMs;
}

/** Share of the wait still left, 0–1, for the bar under a request. */
export function remainingFraction(expiresMs: number | null, spanMs: number, now: number): number {
  if (expiresMs === null || spanMs <= 0) return 1;
  return Math.min(1, Math.max(0, (expiresMs - now) / spanMs));
}

/**
 * The dialog's sentence about unanswered requests: the wait in minutes when every listed request
 * waits the same, otherwise the countdown each row shows.
 */
export function unansweredSentence(spansMs: readonly number[]): string {
  const minutes = [...new Set(spansMs.map((ms) => Math.round(ms / 60_000)))];
  if (minutes.length === 1 && minutes[0]! > 0) {
    return `Requests nobody answers are denied after ${minutes[0] === 1 ? "1 minute" : `${minutes[0]} minutes`}.`;
  }
  return "Requests nobody answers are denied when their countdown runs out.";
}
