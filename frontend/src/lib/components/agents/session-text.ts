import type { AgentSessionRow } from "#lib/api/agentSessions.ts";

/** The name an operator knows the agent by. */
export function agentName(row: AgentSessionRow) {
  return row.launch_name || row.session_name || row.work.address_alias || `Session ${row.id.slice(0, 8)}`;
}
