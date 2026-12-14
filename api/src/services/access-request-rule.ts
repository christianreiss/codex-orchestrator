/**
 * When an access request waits on the operator: the one rule behind every count of
 * "hosts asking for access" (Overview Needs you, the rail and phone menu alert, the Hosts
 * band and filter, the host detail, the auto-opening access box, Chatty's starters and the
 * `needs_operator` count of `GET /admin/insecure-approvals/pending`). The console's port is
 * frontend/src/lib/components/hosts/access-requests.ts and the Android app's `liveApproval` is
 * the same rule; api/test/fixtures/needs-you-parity.json holds the console and this module to it.
 *
 * A request counts while it is pending, its host is still polling for the answer (`live`),
 * and its auto-deny time has not passed. A request nobody waits on any more stays listed in
 * the access box ("Nobody is waiting on this one") but is not a call to action; the server
 * retires it within 30 seconds (audit OVERVIEW-04).
 */
export interface AccessRequestFacts {
  status?: string | null;
  live?: boolean | null;
  expires_at?: string | null;
}

export function isActionableRequest(request: AccessRequestFacts, now: number): boolean {
  if (request.status !== 'pending' || request.live !== true) return false;
  const end = request.expires_at ? Date.parse(request.expires_at) : NaN;
  return Number.isFinite(end) && end > now;
}

/** How many of `requests` wait on the operator now. */
export function actionableRequestCount(requests: readonly AccessRequestFacts[], now: number): number {
  return requests.filter((request) => isActionableRequest(request, now)).length;
}
