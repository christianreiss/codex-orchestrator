/**
 * Engine destroy progress as live steps, one compact row per host, and the
 * grouping that keeps a large fleet readable: failed and in-flight hosts are
 * listed, finished ones collapse into a count.
 *
 * The server knows four host states (`pending|running|done|failed`, see
 * docs/interface-api.md → Engine destroy) and two times: when the request was
 * made and when the host last reported. `pending` means the host has not
 * picked the request up yet, so it never reads as running.
 */
import type { LiveStep } from "#lib/components/page/live-steps.ts";
import type { EngineDestroyProgress } from "#lib/api/settings.ts";

export type DestroyHost = EngineDestroyProgress["hosts"][number];

const WAITS_FOR_SYNC = "at the host's next sync";

/** The three steps of one host: requested, picked up by the host, removed (or not). */
export function destroyHostSteps(host: Pick<DestroyHost, "status" | "reported_at">): LiveStep[] {
  const requested: LiveStep = { id: "requested", label: "Requested", state: "done" };
  const at = host.reported_at;
  switch (host.status) {
    case "running":
      return [requested, { id: "started", label: "Picked up", state: "done", at }, { id: "removed", label: "Removing", state: "active" }];
    case "done":
      return [requested, { id: "started", label: "Picked up", state: "done" }, { id: "removed", label: "Removed", state: "done", at }];
    case "failed":
      return [requested, { id: "started", label: "Picked up", state: "done" }, { id: "removed", label: "Not removed", state: "failed", at }];
    case "pending":
      return [requested, { id: "started", label: "Picked up", state: "active", detail: WAITS_FOR_SYNC }, { id: "removed", label: "Removed", state: "pending" }];
    default:
      // A status this console does not know: say what the host reported, claim nothing more.
      return [requested, { id: "started", label: "Picked up", state: "active", detail: `host reported “${host.status}”`, at }, { id: "removed", label: "Removed", state: "pending" }];
  }
}

const ORDER: Record<string, number> = { failed: 0, running: 1, pending: 2 };

export interface DestroyGroups {
  /** Failed hosts first, then running, then waiting (and unknown) ones, each by name. */
  open: DestroyHost[];
  /** Hosts that finished cleanly, collapsed into a count. */
  done: DestroyHost[];
}

export function destroyGroups(hosts: readonly DestroyHost[]): DestroyGroups {
  const byName = (a: DestroyHost, b: DestroyHost) => a.fqdn.localeCompare(b.fqdn);
  const open = hosts
    .filter((h) => h.status !== "done")
    .sort((a, b) => (ORDER[a.status] ?? 3) - (ORDER[b.status] ?? 3) || byName(a, b));
  const done = hosts.filter((h) => h.status === "done").sort(byName);
  return { open, done };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * One sentence over the whole request: "3 of 10 hosts removed · 2 removing ·
 * 4 waiting for their next sync · 1 failed". Zero counts are left out.
 */
export function destroySummary(counts: EngineDestroyProgress["counts"]): string {
  const total = counts.pending + counts.running + counts.done + counts.failed;
  if (total === 0) return "No host carries this engine.";
  const parts = [`${counts.done} of ${plural(total, "host", "hosts")} removed`];
  if (counts.running) parts.push(`${counts.running} removing`);
  if (counts.pending) parts.push(`${counts.pending} waiting for ${counts.pending === 1 ? "its" : "their"} next sync`);
  if (counts.failed) parts.push(`${counts.failed} failed`);
  return parts.join(" · ");
}

/** What a purge took from the server; the request itself stays open and looks as before. */
export type PurgeResult = { accounts: number; hosts_unassigned: number };
export function purgeSummary({ accounts, hosts_unassigned: hosts }: PurgeResult, engine: string): string {
  const deleted = accounts ? `${plural(accounts, `${engine} account`, `${engine} accounts`)} deleted on the server` : `No ${engine} account was left on the server`;
  return hosts ? `${deleted} · taken off ${plural(hosts, "host", "hosts")}` : deleted;
}
