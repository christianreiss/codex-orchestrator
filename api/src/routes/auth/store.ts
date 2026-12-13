/** `/auth` store: accepts an upload through the canonical store and answers like a retrieve. */
import { ForbiddenError, ValidationError } from '../../http/errors.js';
import { recordAuthCall } from './owner.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../services/pooled-auth-store.js';
import { type FastifyInstance } from 'fastify';
import { type Host } from '../../db/schema.js';
import { type RouteContext } from '../index.js';
import { type Engine } from '../../util/engine.js';
import { extractAuthPayload } from '../../services/runner-validation.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { accountIdFrom } from './shared.js';
import { buildHostPayload } from './host-payload.js';
import { type RequestVersionProjector } from './request-versions.js';
import { readQuotaControls, readAuthQuotaSnapshots } from '../../services/auth-quota-view.js';

export async function handleStore(
  app: FastifyInstance,
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  authStore: ReturnType<typeof createCanonicalAuthStoreService>,
  projectVersions: RequestVersionProjector,
): Promise<Record<string, unknown>> {
  const incoming = extractAuthPayload(payload);
  const enroll = payload.enroll === true;
  // An explicit additional-account login never carries a lease or binding.
  if (enroll && (payload.session_id !== undefined || payload.account_id !== undefined))
    throw new ValidationError('enroll must not be combined with session_id or account_id', { param: 'enroll' });
  if (enroll && host.secure !== 1)
    throw new ForbiddenError('Insecure hosts may not enroll provider accounts', 'account_enroll_insecure_host');
  let stored;
  try {
    stored = await authStore.storeCandidate({
      auth: incoming,
      accountId: accountIdFrom(payload.account_id),
      accountHint: payload.session_id === undefined,
      enrollAccount: enroll,
      autoEnroll: host.secure === 1,
      engine,
      sourceHostId: host.id,
      requireLastRefresh: true,
      logAction: 'auth.store',
      sourceKind: 'host',
      baseCanonicalGeneration:
        typeof payload.base_canonical_generation === 'number' ? payload.base_canonical_generation : null,
    });
  } catch (err) {
    app.log.warn({ err, host: host.fqdn, engine }, 'auth store failed');
    throw err;
  }
  // Atomic SQL increment — avoids lost updates from concurrent requests
  // reading the same stale `host.apiCalls` snapshot.
  const apiCalls = await recordAuthCall(ctx.db, host);

  const summary = await projectVersions(engine);
  const quota = await readQuotaControls(ctx, host.vip === 1, engine, stored.account_id);

  const response: Record<string, unknown> = {
    ...stored,
    account_pool: true,
    api_calls: apiCalls,
    versions: summary,
    ...quota,
    cdx_silent: summary.cdx_silent,
    host: buildHostPayload(host, await readFleetEngineState(ctx.db)),
  };
  Object.assign(response, await readAuthQuotaSnapshots(
    ctx, host, engine, stored.account_id, quota.quota_unlimited,
  ));
  return response;
}
