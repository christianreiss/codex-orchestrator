/**
 * Standing agents (migration 0182, docs/interface-api.md → Standing agents).
 *
 * A host-daemon session whose `standing_name` is set is a standing agent: an
 * operator-designated, single address that must stay reachable for days. The
 * daemon relay resumes the native transcript for every delivery anyway, so the
 * session row's resting state only gates whether the server hands the relay
 * work. For a standing agent every resting state is deliverable; for an
 * ordinary helper only idle/waiting are, as before.
 */

/** Resting states in which any helper's address receives peer delivery. */
export const DAEMON_DELIVERABLE_STATUSES: readonly string[] = ['idle', 'waiting'];
/** Ended states a standing agent is woken from by the next delivery. */
export const STANDING_WAKEABLE_STATUSES: readonly string[] = ['closed', 'failed', 'unknown'];

export interface StandingFields {
  status: string;
  standingName?: string | null;
}

export function isStanding(session: { standingName?: string | null } | null | undefined): boolean {
  return !!session?.standingName;
}

/** True when the daemon relay may claim work for this session's address. */
export function daemonSessionDeliverable(session: StandingFields): boolean {
  return (
    DAEMON_DELIVERABLE_STATUSES.includes(session.status) ||
    (isStanding(session) && STANDING_WAKEABLE_STATUSES.includes(session.status))
  );
}

/**
 * An ordinary helper whose session ended can only be revived by an operator
 * message; delivery waits until then or until the message expires.
 */
export function daemonSessionNeedsOperator(session: StandingFields): boolean {
  return !isStanding(session) && STANDING_WAKEABLE_STATUSES.includes(session.status);
}
