/**
 * The single-work rule of the peer claim gate, shared by the claim decision
 * (`owned-claim.ts`), its explicit-acceptance diagnostics and send receipts.
 * Only one work item per address is in flight at a time (docs/smart-queue.md).
 */
interface GateRow {
  id: string;
  kind: string;
  workKind?: string | null;
  status: string;
}

export const isWorkMessage = (row: Pick<GateRow, 'kind' | 'workKind'>): boolean =>
  !!row.workKind || ['request', 'task', 'schedule'].includes(row.kind);
export const isInFlightMessage = (row: Pick<GateRow, 'status'>): boolean =>
  ['leased', 'accepted', 'reboot_hold'].includes(row.status);

/** The oldest in-flight work row among `rows` other than `excludeId`. */
export function heldWorkRow<T extends GateRow & { acceptedAt?: string | null; presentedAt?: string | null; updatedAt: string }>(
  rows: readonly T[],
  excludeId: string,
): T | undefined {
  return rows
    .filter((row) => row.id !== excludeId && isWorkMessage(row) && isInFlightMessage(row))
    .sort((a, b) => heldSince(a).localeCompare(heldSince(b)))[0];
}

export function heldSince(row: { acceptedAt?: string | null; presentedAt?: string | null; updatedAt: string }): string {
  return row.acceptedAt ?? row.presentedAt ?? row.updatedAt;
}

/** Receipt evidence that a new work message queues behind work its recipient already holds (feedback 9af50590). */
export interface HeldWorkEvidence {
  seconds: number;
  sameSender: boolean;
  /** Only the sender's own held message is ever named. */
  messageId?: string;
}

export function heldWorkEvidence<
  T extends GateRow & { senderAddressId: string; acceptedAt?: string | null; presentedAt?: string | null; updatedAt: string },
>(
  rows: readonly T[],
  message: GateRow & { senderAddressId: string } | undefined,
  nowMs = Date.now(),
): HeldWorkEvidence | undefined {
  if (!message || message.status !== 'queued' || !isWorkMessage(message)) return undefined;
  const held = heldWorkRow(rows, message.id);
  if (!held) return undefined;
  const sameSender = held.senderAddressId === message.senderAddressId;
  return {
    seconds: Math.max(0, Math.floor((nowMs - Date.parse(heldSince(held))) / 1000)),
    sameSender,
    ...(sameSender ? { messageId: held.id } : {}),
  };
}
