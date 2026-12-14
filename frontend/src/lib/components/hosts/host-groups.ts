/**
 * The Hosts list's groups: Needs attention, Offline, Online, like the Android Hosts screen. A host
 * lands in exactly one group.
 *
 * - Needs attention: the host has a call to action (`hostAttention`: a waiting access request, or a
 *   never-contacted host whose next step is the install command). The group counts exactly what the
 *   status filter, the sort and the verdict count (`attentionCount`), so the page has one number.
 * - Offline: seen before and offline now. Plain status; the host repairs itself when it returns.
 * - Online: the rest.
 *
 * Pure and import-free at runtime.
 */
import type { HostStatusKind } from "#lib/api/hosts.ts";
import type { AttentionItem } from "./hostAttention";

export type HostGroupId = "attention" | "offline" | "online";

export const HOST_GROUPS: ReadonlyArray<{ id: HostGroupId; label: string }> = [
  { id: "attention", label: "Needs attention" },
  { id: "offline", label: "Offline" },
  { id: "online", label: "Online" },
];

export function hostGroup(items: readonly AttentionItem[], kind: HostStatusKind): HostGroupId {
  if (items.length > 0) return "attention";
  return kind === "offline" ? "offline" : "online";
}

/** Inside Needs attention a waiting access request comes first: it expires. */
export function groupRank(items: readonly AttentionItem[]): number {
  return items.some((item) => item.id === "access-request") ? 0 : 1;
}

/** Group order, then the request first, then the name. */
export function compareGrouped<T extends { items: readonly AttentionItem[]; group: HostGroupId; name: string }>(a: T, b: T): number {
  const order = (row: T) => HOST_GROUPS.findIndex((group) => group.id === row.group);
  return order(a) - order(b) || groupRank(a.items) - groupRank(b.items) || a.name.localeCompare(b.name);
}
