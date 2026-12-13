import { OwnerCompanionPush } from './push-owner.js';
import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../../routes/index.js';

export function startCompanionPush(app: FastifyInstance, ctx: RouteContext) {
  const worker = new OwnerCompanionPush(ctx).start(error => app.log.error({ err: error }, 'Companion push obligation failed'));
  app.addHook('onClose', async () => { await worker.close(); });
  return;
}
