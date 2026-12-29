/** The user's phones, told about an answer like their browsers (push.ts): the title, which is the start of the question until it has a name, and the kind of event; never the answer. */
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { RouteContext } from '../../routes/index.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { DirectPush } from '../companion/direct-push.js';
import { pushDevice } from '../companion/push-owner.js';
import type { Notice } from './push.js';

/** Apps with Iris Chat announce push protocol 6; an older one never receives these. */
export const CHAT_PUSH_PROTOCOL = 6;
const KEEP_SECONDS = 24 * 3600;

export class ChatPhones {
  private readonly push: DirectPush;
  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>, private readonly log: Pick<FastifyBaseLogger, 'warn'>) {
    this.push = new DirectPush(ctx);
  }
  /** Never throws: a notification is an extra. */
  async notify(userId: number, notice: Notice): Promise<number> {
    try {
      if (!this.push.configured) return 0;
      const snapshot = ownerRuntimeFor(this.ctx.db).state.snapshot();
      const phones = snapshot.table('companionDevices').by('userId', userId)
        .filter((row) => Number(row.pushProtocol ?? 1) >= CHAT_PUSH_PROTOCOL && pushDevice(snapshot, row.id));
      return await this.push.send(phones, () => ({ kind: 'chat', notification_id: randomUUID(), conversation_id: notice.conversation_id, title: notice.title.slice(0, 200), event: notice.event }), KEEP_SECONDS, true);
    } catch (error) {
      this.log.warn({ err: error }, 'chat notification to a phone failed');
      return 0;
    }
  }
}
