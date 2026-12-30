import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RouteContext } from '../../index.js';
import { ApiError } from '../../../http/errors.js';
import { createAgentMessagingService } from '../../../services/agent-messaging.js';
import { ApiKeyRequestsService, registerKeyRequestNotifier, type KeyApproval, type KeyRequestRow } from '../../../services/api-key-requests.js';
import '../../../services/api-key-requests/portal.js';
import { objectBody, parseExpiresAt, parseName, parseNewKeyRoute, providerOfKeys } from './gateway-keys.js';

/**
 * App keys agents ask for.
 *
 *   GET  /admin/api-key-requests              waiting requests, oldest first
 *   POST /admin/api-key-requests/:id/approve  {name?, expires_at?, backend_engine?, source?, fallback?, provider_key_id?}
 *   POST /admin/api-key-requests/:id/deny     {reason?}
 *
 * A row whose `replaces` is set exchanges an existing key: approve takes only `expires_at`.
 * An omitted field keeps what the agent asked for; the route fields are those of
 * `POST /admin/<surface>/keys`. No response carries the key: it is in the fleet
 * secret the answer names. A second answer is `409 api_key_request_decided`.
 */
export async function registerAdminKeyRequestRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const requests = new ApiKeyRequestsService({ db: ctx.db, keyring: ctx.keyring, publicBaseUrl: ctx.env.PUBLIC_BASE_URL });
  const bus = createAgentMessagingService(ctx.db, ctx.env, ctx.keyring);
  const stopNotices = registerKeyRequestNotifier(ctx.db, (ids, content, noticeId) => bus.noticeAddresses(ids, content, noticeId));
  app.addHook('onClose', async () => stopNotices());
  const decider = (req: FastifyRequest) => ({ id: req.admin!.user.id, via: 'console' as const });
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const answer = (row: KeyRequestRow) => ({ id: row.id, status: row.status, key_id: row.keyId, secret_slug: row.secretSlug });

  app.get('/admin/api-key-requests', { preHandler: [app.requireAdmin] }, async () => ({ requests: requests.listPending() }));

  app.post('/admin/api-key-requests/:id/approve', { preHandler: [app.requireAdmin] }, async (req) => {
    const body = objectBody(req.body);
    const row = requests.find(idOf(req));
    // An exchange keeps the key's name and who answers it; both are changed on the key itself.
    const fixed = row.replacesKeyId === null ? undefined : Object.keys(body).find((field) => field !== 'expires_at');
    if (fixed !== undefined)
      throw new ApiError('An exchanged key keeps its name and who answers it; only expires_at can be set here', { status: 400, code: 'invalid_request', type: 'invalid_request_error', param: fixed });
    const approval: KeyApproval = await parseNewKeyRoute(ctx.db, body, providerOfKeys(row.engine));
    if (body.name !== undefined) approval.name = parseName(body.name);
    if (body.expires_at !== undefined) approval.expiresAt = parseExpiresAt(body.expires_at);
    return answer(await requests.approve(row.id, decider(req), approval));
  });

  app.post('/admin/api-key-requests/:id/deny', { preHandler: [app.requireAdmin] }, async (req) => {
    const { reason } = objectBody(req.body);
    if (reason !== undefined && reason !== null && typeof reason !== 'string')
      throw new ApiError('reason must be text', { status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'reason' });
    return answer(await requests.deny(idOf(req), decider(req), reason));
  });
}
