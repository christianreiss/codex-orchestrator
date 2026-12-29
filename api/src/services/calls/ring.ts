/** Makes phones ring: which ones, and the pushes that do it (companion/direct-push.ts). */
import type { RouteContext } from '../../routes/index.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { roleHasCapability } from '../../security/capabilities.js';
import { DirectPush } from '../companion/direct-push.js';
import type { FcmTransport } from '../companion/fcm.js';
import { VOICE_ENABLED_FLAG } from '../chat/contracts.js';
import { isTruthyFlagValue } from '../settings.js';
import { conversationTarget, conversationVisible, pushDevice } from '../companion/push-owner.js';

/** Apps that can be called announce push protocol 5; an older one never receives a call. */
export const CALL_PUSH_PROTOCOL = 5;

/** Fleet switch, default on: without a phone that can be called nothing shows anyway. */
export const CALLS_ENABLED_FLAG = 'agent_calls_enabled';

/** The switches: calls, the voice that speaks in them, and the portal they belong to. */
export function callsEnabled(snapshot: OwnerStateSnapshot): boolean {
  return isTruthyFlagValue(snapshot.setting(CALLS_ENABLED_FLAG), true) &&
    isTruthyFlagValue(snapshot.setting(VOICE_ENABLED_FLAG), true) &&
    isTruthyFlagValue(snapshot.setting('agent_portal_enabled'));
}
/** A phone whose app can take a call and that takes pushes now. */
function callable(snapshot: OwnerStateSnapshot): Array<{ id: string; userId: number }> {
  return snapshot.table('companionDevices').all()
    .filter((row) => Number(row.pushProtocol ?? 1) >= CALL_PUSH_PROTOCOL && pushDevice(snapshot, row.id) && roleHasCapability(snapshot.table('adminUsers').get(row.userId)!.accessLevel, 'agent_portal.manage'));
}
/** Whether agents hear about calls at all: they are on, and there is a phone to ring. */
export const callsAvailable = (snapshot: OwnerStateSnapshot): boolean => callsEnabled(snapshot) && callable(snapshot).length > 0;

export interface Phone {
  id: string;
  userId: number;
  target: string;
}

/** May this user of the app talk to this agent? Like answering its questions, which they could do instead. */
function mayTalk(snapshot: OwnerStateSnapshot, userId: number, sessionId: string): boolean {
  const user = snapshot.table('adminUsers').get(userId);
  return !!user?.active &&
    roleHasCapability(user.accessLevel, 'agent_portal.manage') &&
    roleHasCapability(user.accessLevel, 'agent_portal.reveal_transcript') &&
    conversationVisible(snapshot, conversationTarget(snapshot, sessionId, userId), userId);
}
/** A phone that is in a call needs no push any more, only its pairing and its rights. */
export function stillAllowed(snapshot: OwnerStateSnapshot, deviceId: string, sessionId: string): boolean {
  const device = snapshot.table('companionDevices').get(deviceId);
  return !!device && !device.revokedAt && Date.parse(device.expiresAt) > Date.now() && mayTalk(snapshot, device.userId, sessionId);
}

export class Ring {
  private readonly push: DirectPush;
  constructor(ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>, transport?: FcmTransport) {
    this.push = new DirectPush(ctx, transport);
  }

  /** The phones that ring for this agent. */
  phones(snapshot: OwnerStateSnapshot, sessionId: string): Phone[] {
    if (!this.push.configured) return [];
    return callable(snapshot).filter(({ userId }) => mayTalk(snapshot, userId, sessionId))
      .map(({ id, userId }) => ({ id, userId, target: conversationTarget(snapshot, sessionId, userId) }));
  }
  /** How many phones could be called at all. */
  count(snapshot: OwnerStateSnapshot): number {
    return this.push.configured ? callable(snapshot).length : 0;
  }

  /** Sends to all of them at once and says how many Google took. */
  send(phones: readonly Phone[], data: (phone: Phone) => Record<string, string>, seconds: number): Promise<number> {
    return this.push.send(phones, data, seconds);
  }
}
