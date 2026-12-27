/**
 * The Hosts list's groups: Offline, then Online. A host lands in exactly one group, by its status.
 * There is no group of its own for hosts that need the operator: a waiting access request or a
 * host not installed yet stays a row in its status group, with the remedy and its button in the
 * Status cell, and sorts to the top of that group. A request expires, so the group that holds one
 * comes before the other. A host not installed yet has no connection, so it is filed under Offline.
 * The "Needs attention" filter and the verdict count still find them (`attentionCount`).
 *
 * Pure and import-free at runtime.
 */
import type { HostStatusKind } from "#lib/api/hosts.ts";
import type { AttentionItem } from "./hostAttention";

export type HostGroupId = "offline" | "online";

export const HOST_GROUPS: ReadonlyArray<{ id: HostGroupId; label: string }> = [
  { id: "offline", label: "Offline" },
  { id: "online", label: "Online" },
];

export function hostGroup(kind: HostStatusKind): HostGroupId {
  return kind === "offline" || kind === "not-installed" ? "offline" : "online";
}

/** Inside a group: a waiting access request first (it expires), then a host to install, then the rest. */
export function groupRank(items: readonly AttentionItem[]): number {
  if (items.some((item) => item.id === "access-request")) return 0;
  return items.length > 0 ? 1 : 2;
}

/** Group by group, the one with a waiting request first; inside a group what needs the operator, then the name. */
export function sortGrouped<T extends { items: readonly AttentionItem[]; group: HostGroupId; host: { fqdn: string } }>(rows: T[]): T[] {
  const urgent = new Set(rows.filter((row) => groupRank(row.items) === 0).map((row) => row.group));
  const order = (row: T) => HOST_GROUPS.findIndex((group) => group.id === row.group) - (urgent.has(row.group) ? HOST_GROUPS.length : 0);
  return rows.sort((a, b) => order(a) - order(b) || groupRank(a.items) - groupRank(b.items) || a.host.fqdn.localeCompare(b.host.fqdn));
}
