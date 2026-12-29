/**
 * Pushes that go straight to Firebase and not through `companion_notifications`:
 * those are kept, retried after half a minute and sent one after the other. For
 * what is worth telling only now: a call that rings, an answer of Iris Chat.
 */
import { eq } from 'drizzle-orm';
import type { RouteContext } from '../../routes/index.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { companionDevices } from '../../db/schema.js';
import { decrypt } from '../../security/secret-box.js';
import { FcmSendError, FcmTransport } from './fcm.js';

const RETRY_MS = 1500;

export class DirectPush {
  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>, private readonly transport = new FcmTransport(ctx.env)) {}

  get configured(): boolean {
    return this.transport.configured;
  }
  /** Sends to all of these devices at once and says how many Google took. */
  async send<D extends { id: string }>(devices: readonly D[], data: (device: D) => Record<string, string>, seconds: number): Promise<number> {
    const sent = await Promise.all(devices.map((device) => this.one(device.id, data(device), seconds)));
    return sent.filter(Boolean).length;
  }
  private async one(id: string, data: Record<string, string>, seconds: number, again = true): Promise<boolean> {
    const owner = ownerRuntimeFor(this.ctx.db);
    const [row] = await this.ctx.db.select({ token: companionDevices.fcmTokenEnc }).from(companionDevices).where(eq(companionDevices.id, id));
    if (!row?.token) return false;
    try {
      const result = await this.transport.send(decrypt(row.token, this.ctx.keyring), { ...data, device_id: id }, seconds, () => owner.assertOwner());
      return result === 'sent';
    } catch (error) {
      // Not known whether it arrived, for example after a timeout: the phone may be ringing.
      if (!(error instanceof FcmSendError && error.definitelyNotSent)) return true;
      if (!again) return false;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      return this.one(id, data, seconds, false);
    }
  }
}
