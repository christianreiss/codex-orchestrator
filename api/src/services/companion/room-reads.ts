import { randomUUID } from 'node:crypto';
import { companionNotifications } from '../../db/schema.js';
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import { isoOffsetSeconds, nowIso } from '../../util/timestamp.js';

/** The operator identity behind a room read position; `deviceId` is the device that read it. */
export interface RoomReader {
  adminId?: number;
  deviceId?: string;
}

/** Silent room read-sync job: lets sibling devices clear the same room's badge. No content. */
export function roomReadJob(deviceId: string, roomId: string, readAt: string) {
  const now = nowIso();
  return {
    id: randomUUID(),
    deviceId,
    sourceKey: `room_read:${roomId}:${readAt}`,
    kind: 'room_read',
    targetId: roomId,
    expiresAt: isoOffsetSeconds(3600),
    createdAt: now,
    nextAttemptAt: now,
    state: 'pending',
    attempts: 0,
  };
}

/** Owner mode: stage the same jobs in the read-position command. */
export function stageRoomReadSync(
  ctx: Pick<OwnerMutationContext, 'draft' | 'write'>,
  reader: RoomReader,
  roomId: string,
  readAt: string,
): void {
  if (!reader.adminId) return;
  for (const device of ctx.draft.table('companionDevices').by('userId', reader.adminId)) {
    if (
      device.id === reader.deviceId ||
      device.revokedAt ||
      device.expiresAt <= nowIso() ||
      device.readSyncProtocol !== 1 ||
      !device.notifications ||
      !device.pushTokenDigest
    )
      continue;
    const job = roomReadJob(device.id, roomId, readAt);
    if (ctx.draft.table('companionNotifications').all().some((j) => j.deviceId === device.id && j.sourceKey === job.sourceKey))
      continue;
    ctx.draft.upsert('companionNotifications', job);
    ctx.write(async (tx) => {
      await tx.insert(companionNotifications).values(job);
    });
  }
}
