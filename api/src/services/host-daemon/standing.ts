/**
 * Standing agents (migration 0182, docs/interface-api.md → Standing agents).
 *
 * A host-daemon session whose `standing_name` is set is a standing agent: an
 * operator-designated, single address that must stay reachable for days. The
 * daemon relay resumes the native transcript for every delivery anyway, so the
 * session row's resting state only gates whether the server hands the relay
 * work. For a standing agent every resting state is deliverable; for an
 * ordinary helper only idle/waiting are, as before.
 *
 * One exception (feedback d693ac89): a wake of a persistent schedule run also
 * resumes an ordinary helper whose last run ended `failed` or `unknown`.
 * `persistent: true` is the operator's explicit authorization to resume the
 * exact native transcript after a crash, hang or capacity failure; the relay
 * never starts a fresh session for a wake and holds the transcript's writer
 * lock. `closed` (an operator stop or the idle timeout) stays excluded, and all
 * other mail still waits for an operator. A persistent wake for a closed helper
 * would wait for that operator for good and hold its schedule (feedback
 * 146a7e8f): the schedule owner blocks such a run instead, visibly, with
 * `daemon_session_closed` (`daemonSessionClosedToWakes`), and the next due time
 * tries again.
 */
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';

/** Resting states in which any helper's address receives peer delivery. */
export const DAEMON_DELIVERABLE_STATUSES: readonly string[] = ['idle', 'waiting'];
/** Ended states a standing agent is woken from by the next delivery. */
export const STANDING_WAKEABLE_STATUSES: readonly string[] = ['closed', 'failed', 'unknown'];
/** Ended states an ordinary helper is resumed from by a persistent schedule wake. */
export const PERSISTENT_WAKE_STATUSES: readonly string[] = ['failed', 'unknown'];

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
 * message (or, from `failed`/`unknown`, a persistent schedule wake); other
 * delivery waits until then or until the message expires.
 */
export function daemonSessionNeedsOperator(session: StandingFields): boolean {
  return !isStanding(session) && STANDING_WAKEABLE_STATUSES.includes(session.status);
}

/** An ordinary helper that takes persistent schedule wakes and nothing else. */
export function daemonSessionWakeOnly(session: StandingFields): boolean {
  return !isStanding(session) && PERSISTENT_WAKE_STATUSES.includes(session.status);
}

/** An ordinary helper an operator stop or the idle timeout closed: no persistent wake reaches it. */
export function daemonSessionClosedToWakes(session: StandingFields): boolean {
  return !isStanding(session) && session.status === 'closed';
}

/**
 * True when the daemon relay may claim this message for the session's address.
 * `persistentRun` is the message's schedule run `persistent` flag (false for
 * any other message).
 */
export function daemonMessageDeliverable(
  session: StandingFields,
  message: { kind: string },
  persistentRun: boolean,
): boolean {
  return (
    daemonSessionDeliverable(session) ||
    (message.kind === 'schedule' && persistentRun && daemonSessionWakeOnly(session))
  );
}

/** Owner runtime: whether the address's daemon session, if it has one, would take this message. */
export function ownedDaemonTakes(
  snapshot: OwnerStateSnapshot,
  message: { id: string; kind: string; targetAddressId: string },
): boolean {
  const remote = snapshot.table('hostDaemonSessions').by('addressId', message.targetAddressId)[0];
  return (
    !remote ||
    daemonMessageDeliverable(
      remote,
      message,
      message.kind === 'schedule' &&
        snapshot.table('agentScheduleRuns').by('messageId', message.id)[0]?.persistent === 1,
    )
  );
}
