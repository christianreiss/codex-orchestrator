import { plainSnippet } from './annotations.js';
import type { Room, RoomEvent, RoomLastEvent, RoomMember } from './contracts.js';

/**
 * Statuses a room can still take a message in: `open`, and `adjourning` (a conference
 * draining its requested answers). `closed` (workflow group), `adjourned` and `disabled`
 * (scope rooms while coordination is off) are never live.
 */
const LIVE_STATUSES: ReadonlySet<string> = new Set(['open', 'adjourning']);
export const ROOM_SNIPPET_MAX = 120;

/** The operator's own server address is never a room participant for these counts. */
export const roomParticipants = (room: Room): RoomMember[] => room.members.filter((m) => m.engine !== 'server');

/**
 * `view=live`: the room takes messages, its deadline has not passed, and at least one
 * non-operator member is reachable (the same live-connection predicate as `members[].reachable`).
 * The built-in group `all` is always live while it is open: it is the operator's standing announcement channel.
 */
export function isLiveRoom(room: Room, now: string): boolean {
  return (
    LIVE_STATUSES.has(room.status) &&
    !(room.deadline_at && room.deadline_at <= now) &&
    (room.builtin !== undefined || roomParticipants(room).some((m) => m.reachable))
  );
}

/** `working` holds the session ids whose agent activity is `working` (the room_activity source). */
export function roomCounts(room: Room, working: ReadonlySet<string> | null) {
  const members = roomParticipants(room);
  return {
    member_count: members.length,
    online_count: members.filter((m) => m.reachable).length,
    ...(working
      ? {
          working_count: LIVE_STATUSES.has(room.status)
            ? members.filter((m) => m.session_id && working.has(m.session_id)).length
            : 0,
        }
      : {}),
  };
}

/** The slice of the agent portal the activity source needs. */
interface WorkingSource {
  isEnabled(): Promise<boolean>;
  listAgentsSnapshot(): Promise<{ sessions: Array<{ id?: unknown; activity?: unknown }> }>;
}

/**
 * Session ids whose activity is `working`: the same source as the live `room_activity` frame.
 * `null` when the source fails, so the directory never fails on it and `working_count` is absent.
 */
export async function workingSessionIds(portal: WorkingSource): Promise<ReadonlySet<string> | null> {
  try {
    if (!(await portal.isEnabled())) return new Set();
    return new Set(
      (await portal.listAgentsSnapshot()).sessions
        .filter((s) => (s.activity as { state?: string } | null)?.state === 'working')
        .map((s) => String(s.id)),
    );
  } catch {
    return null;
  }
}

export function lastEventView(event: RoomEvent | undefined, reveal: boolean): RoomLastEvent | null {
  if (!event) return null;
  const snippet = reveal ? plainSnippet(event.content ?? '', ROOM_SNIPPET_MAX) : '';
  return {
    id: event.id,
    at: event.created_at,
    author_name: event.name,
    kind: event.kind,
    ...(snippet ? { snippet } : {}),
  };
}
