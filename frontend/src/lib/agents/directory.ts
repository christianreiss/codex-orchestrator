/**
 * The Agents list's search and the snapshot clock (from the retired
 * portal/clients.ts). Pure, so `node --test` can load it.
 */
import type { Engine } from "../constants/engines";
import type { AgentSessionRow, AgentSessionsResponse } from "../api/agentSessions";

export type EngineFilter = "all" | Engine;

/** Age server timestamps using the server snapshot clock, then elapsed browser time. */
export function clientClock(snapshot: AgentSessionsResponse | undefined, updatedAt: number, now: number): number {
  const generated = snapshot?.generated_at ? Date.parse(snapshot.generated_at) : NaN;
  return Number.isFinite(generated) && updatedAt > 0 ? generated + Math.max(0, now - updatedAt) : now;
}

const COMMAND = { codex: "cdx", claude: "clx", grok: "cgx", kimi: "ckx" } as const;

/**
 * The rows matching the search box and the engine filter. Every term must
 * occur in the row's names, host, directory, work identity or wrapper command
 * (`cgx`, `ckx`, …). Order is left to the inbox, which sorts each section.
 */
export function matchingAgents(rows: readonly AgentSessionRow[], search: string, engine: EngineFilter): AgentSessionRow[] {
  const terms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (engine !== "all" && row.engine !== engine) return false;
    if (!terms.length) return true;
    const work = row.work;
    const text = [row.id, row.launch_name, row.session_name, row.task_title, row.preview?.summary, row.engine, COMMAND[row.engine as keyof typeof COMMAND], row.username, row.host, row.cwd, row.invocation_kind,
      work?.task, work?.branch, work?.target_branch, work?.worktree_path, work?.address, work?.address_alias, ...(work?.declared_paths ?? [])]
      .filter(Boolean).join(" ").toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
