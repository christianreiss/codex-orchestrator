/**
 * When an access request waits on the operator: the one rule behind every console count of
 * "hosts asking for access" (Overview Needs you and its in-place answer, the rail and phone
 * menu alert, the Hosts band and filter, the host detail, the auto-opening access box).
 *
 * A request counts while it is pending, its host is still polling for the answer (`live`), and
 * its auto-deny time has not passed. One nobody waits on any more stays listed in the access box
 * ("Nobody is waiting on this one") but is not a call to action; the server retires it within
 * 30 seconds (audit OVERVIEW-04).
 *
 * Port of api/src/services/access-request-rule.ts (the server's `needs_operator` count and
 * Chatty's starters; the Android app's `liveApproval` is the same rule), held to it by
 * api/test/fixtures/needs-you-parity.json. Pure and import-free so `node --test` can load it.
 */
export interface AccessRequestFacts {
  status?: string | null;
  live?: boolean | null;
  expires_at?: string | null;
}

export function isActionableRequest(request: AccessRequestFacts, now = Date.now()): boolean {
  if (request.status !== "pending" || request.live !== true) return false;
  const end = request.expires_at ? Date.parse(request.expires_at) : NaN;
  return Number.isFinite(end) && end > now;
}

/** The requests that wait on the operator now. */
export function actionableRequests<T extends AccessRequestFacts>(requests: readonly T[] | null | undefined, now = Date.now()): T[] {
  return (requests ?? []).filter((request) => isActionableRequest(request, now));
}
