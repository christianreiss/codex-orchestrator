import type { RoomEvent } from "#lib/api/roomChats.ts";
import { dayKey, GROUP_GAP_MS } from "#lib/portal/grouping.ts";

const isMessage = (event: RoomEvent) => event.kind !== "membership";

/** Two entries of a room stand in one group: messages of the same author, close together, on the same day. */
export function sameGroup(a: RoomEvent | undefined, b: RoomEvent | undefined): boolean {
  return Boolean(a && b && isMessage(a) && isMessage(b) && a.actor === b.actor && a.name === b.name
    && dayKey(a.created_at) === dayKey(b.created_at) && Math.abs(Date.parse(b.created_at) - Date.parse(a.created_at)) < GROUP_GAP_MS);
}

/** A change of the membership as one sentence: "Ada removed Olga." */
export const membershipLine = (event: RoomEvent): string => `${event.name} ${event.content.charAt(0).toLowerCase()}${event.content.slice(1)}`;
