import { sql, type SQL } from 'drizzle-orm';

export const SERVER_RETENTION_SECONDS = 86400;
export const RETENTION_BATCH_SIZE = 100;
export const RETENTION_BATCH_YIELD_MS = 1000;

/**
 * Only an explicit future/paused job or unfinished delivery can pin an identity.
 * `live` leaves out settled-uncertain messages (`ambiguous`, task result
 * `unknown`): they keep their addresses and conversations, but not every
 * session that ever used those addresses.
 */
function addressHold(id: SQL, live: boolean): SQL {
  id = sql`${id} COLLATE utf8mb4_unicode_ci`;
  const bus = live
    ? sql`m.status IN ('queued','leased','accepted','reboot_hold','batched')`
    : sql`(m.status IN ('queued','leased','accepted','reboot_hold','batched','ambiguous') OR m.task_result_status='unknown')`;
  return sql`(
    EXISTS (SELECT 1 FROM agent_schedules j WHERE j.target_address_id = ${id} AND j.deleted_at IS NULL)
    OR EXISTS (SELECT 1 FROM agent_work_states w WHERE w.address_id = ${id} AND (w.state IN ('working','waiting_agent','waiting_user') OR w.escalation IS NOT NULL))
    OR EXISTS (SELECT 1 FROM agent_work_dependencies d WHERE (d.waiter_address_id = ${id} OR d.dependency_address_id = ${id}) AND d.status IN ('waiting','attention'))
    OR EXISTS (SELECT 1 FROM agent_watchdogs w WHERE w.target_address_id = ${id} AND w.status IN ('watching','recovering','capacity_wait'))
    OR EXISTS (SELECT 1 FROM agent_reboot_handoffs r WHERE r.address_id = ${id} AND r.status IN ('prepared','armed','resuming'))
    OR EXISTS (SELECT 1 FROM agent_role_proposals p WHERE (p.author_address_id = ${id} OR p.reviewer_address_id = ${id}) AND p.status NOT IN ('applied','rejected','withdrawn','superseded'))
    OR EXISTS (SELECT 1 FROM agent_bus_messages m WHERE (m.target_address_id = ${id} OR m.sender_address_id = ${id}) AND ${bus})
  )`;
}

export function protectedAddress(id: SQL): SQL {
  return addressHold(id, false);
}

/** Use contact history, not updated_at: retention itself writes updated_at. */
export function addressActiveSince(id: SQL, cutoff: string): SQL {
  id = sql`${id} COLLATE utf8mb4_unicode_ci`;
  return sql`EXISTS (SELECT 1 FROM agent_bus_addresses retention_contact WHERE retention_contact.id = ${id} AND (
    retention_contact.last_seen_at > ${cutoff}
    OR EXISTS (SELECT 1 FROM agent_sessions s WHERE s.agent_bus_address_id = retention_contact.id COLLATE utf8mb4_unicode_ci AND (s.ended_at IS NULL OR s.heartbeat_at > ${cutoff}))
  ))`;
}

export function protectedSession(id: SQL, addressId: SQL): SQL {
  id = sql`${id} COLLATE utf8mb4_unicode_ci`;
  // No delivery-session pin here: delivery_session_id has no SQL index, and
  // this legacy path only runs without an owner (the RAM path keeps it).
  return sql`(${addressHold(addressId, true)}
    OR EXISTS (SELECT 1 FROM agent_reboot_handoffs r WHERE (r.old_session_id = ${id} OR r.new_session_id = ${id}) AND r.status IN ('prepared','armed','resuming'))
    OR EXISTS (SELECT 1 FROM agent_messages m WHERE m.session_id = ${id} AND m.status IN ('queued','leased','accepted','reboot_hold','ambiguous'))
    OR EXISTS (SELECT 1 FROM agent_resource_claims c WHERE c.session_id = ${id} AND c.state IN ('active','waiting','uncertain'))
  )`;
}
