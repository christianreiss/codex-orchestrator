/** A resource claim in words: who holds it, what kind of thing it is, and which one. */
import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
import { hostShort } from "#lib/components/agents/inbox-text.ts";
import { agentName } from "#lib/components/agents/session-text.ts";

const KIND: Record<string, string> = { path: "Folder", git: "Repository", service: "Service", remote: "Remote service" };
const STATE: Record<string, string> = { active: "Held", waiting: "Waiting", uncertain: "Unclear", released: "Released" };

export function claimWord(state: string): string {
  return STATE[state] ?? state.charAt(0).toUpperCase() + state.slice(1).replaceAll("_", " ");
}

/** The holder, with its host unless the room is that host. One that has gone left the room, but its session is still listed. */
export function claimHolder(sessionId: string, sessions: AgentSessionRow[], roomKind: string): string {
  const row = sessions.find((session) => session.id === sessionId);
  if (!row) return "";
  return roomKind === "host" ? agentName(row) : `${agentName(row)} on ${hostShort(row.host) || `host ${row.host_id}`}`;
}

export function claimedThings(resources: unknown): { kind: string; target: string }[] {
  if (!Array.isArray(resources)) return [];
  return resources.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { kind, path, common_dir: repository, branch, service, fqdn } = entry as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    const target =
      kind === "git" ? [text(repository), text(branch)].filter(Boolean).join(", ")
      : kind === "remote" ? [text(service), text(fqdn)].filter(Boolean).join(" on ")
      : text(path) || text(service);
    return target ? [{ kind: KIND[text(kind)] ?? text(kind), target }] : [];
  });
}
