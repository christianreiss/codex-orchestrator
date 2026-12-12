import { bindOwnerHostPrincipal, ownerRuntimeFor, resolveOwnerHost } from '../../control-plane/state/admission.js';
import { assertHostNotExpired, recordHostContact } from '../../services/host-lifecycle.js';
import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { eq } from 'drizzle-orm';
import { hosts as hostsTable } from '../../db/schema.js';
import type { Database } from '../../db/client.js';
import type { Host } from '../../db/schema.js';
import { UnauthorizedError } from '../errors.js';
import type { Env } from '../../env.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { observeRequestApiLevel } from '../../services/communicator-api-version.js';
import { extractApiKey, hashApiKey } from '../../util/api-key-helpers.js';

declare module 'fastify' {
  interface FastifyRequest {
    authHost?: Host;
  }
  interface FastifyInstance {
    requireHost: preHandlerHookHandler;
    resolveHostFromKey(req: FastifyRequest): Promise<Host | null>;
    /** The host decision of `/auth` for an already identified host (`HostAuthService.admit`). */
    admitHost(req: FastifyRequest, host: Host): Promise<Host>;
  }
}

/**
 * cxx fetches its signed config and its own update below this prefix. A valid
 * key of an active host is enough there, whatever address it calls from and
 * with its window closed: a host that cannot update cannot be repaired.
 */
const SELF_UPDATE_PREFIX = '/wrapper/v2/';

export function makeAuthHostPlugin(db: Database, env: Env) {
  const hostAuth = createHostAuthService({ db, env });
  return fp(
    async function authHostPlugin(app: FastifyInstance) {
      app.decorate('resolveHostFromKey', async (req: FastifyRequest): Promise<Host | null> => {
        const key = extractApiKey(req.headers as Record<string, string | string[] | undefined>);
        if (!key) return null;
        const hash = hashApiKey(key);
        if (ownerRuntimeFor(db)) {
          const host = resolveOwnerHost(db, hash, key);
          if (host) assertHostNotExpired(host);
          return host;
        }
        const rows = await db.select().from(hostsTable).where(eq(hostsTable.apiKeyHash, hash)).limit(1);
        if (rows[0]) {
          assertHostNotExpired(rows[0]);
          return rows[0];
        }
        // Fall back to legacy plaintext api_key column for hosts not yet hashed.
        const legacy = await db.select().from(hostsTable).where(eq(hostsTable.apiKey, key)).limit(1);
        if (legacy[0]) assertHostNotExpired(legacy[0]);
        return legacy[0] ?? null;
      });

      app.decorate('admitHost', (req: FastifyRequest, host: Host) => hostAuth.admit(req, host));

      // The retention worker already prunes hosts independently of traffic.
      // A successful request must not scan the entire fleet on its way out.
      app.decorate('requireHost', async function requireHost(req: FastifyRequest) {
        let host = await app.resolveHostFromKey(req);
        if (!host) throw new UnauthorizedError('Invalid API key', 'invalid_api_key');
        if (host.status && host.status !== 'active') {
          throw new UnauthorizedError(`Host ${host.status}`, `host_${host.status}`);
        }
        if (!req.routeOptions.url?.startsWith(SELF_UPDATE_PREFIX)) host = await app.admitHost(req, host);
        req.authHost = req.method === 'DELETE' ? host : await recordHostContact(db, host, new Date(), true);
        if (ownerRuntimeFor(db)) bindOwnerHostPrincipal(db, req.authHost);
        observeRequestApiLevel(req.authHost.id, req.headers);
      });
    },
    { name: 'auth-host' },
  );
}
