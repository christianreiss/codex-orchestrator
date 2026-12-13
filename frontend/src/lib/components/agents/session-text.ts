import type { AgentSessionRow } from "#lib/api/agentSessions.ts";

/** The name an operator knows the agent by. */
export function agentName(row: AgentSessionRow) {
  return row.launch_name || row.session_name || row.work.address_alias || `Session ${row.id.slice(0, 8)}`;
}

/** The open question or attention summary, else what the agent works on. */
export function sessionPreview(row: AgentSessionRow, ended: boolean) {
  const ask = row.pending_prompt?.question ?? (row.attention?.severity ? null : row.attention?.summary);
  if (ask && !ended) return ask;
  return row.preview?.summary || row.task_title || row.work.task?.split("\n")[0] || "No summary reported";
}
