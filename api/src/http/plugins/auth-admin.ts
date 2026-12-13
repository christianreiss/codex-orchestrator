import {installOwnerResponseBoundary} from './owner-response.js';
import { mutateOwnerState, ownerRuntimeFor, withOwnerRequestScope, setOwnerRequestPrincipal } from '../../control-plane/state/runtime.js';
import { resolveOwnerAdmin } from '../../control-plane/state/admission.js';
import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { eq } from 'drizzle-orm';
import { adminSessions } from '../../db/schema.js';
import type { AdminUser, AdminSession } from '../../db/schema.js';
import type { Database } from '../../db/client.js';
import type { Env } from '../../env.js';
import { UnauthorizedError, ForbiddenError } from '../errors.js';
import { adminSessionTtlSeconds } from '../../services/admin-auth.js';
import { sha256Hex } from '../../security/hash.js';

export interface AdminContext {
  user: Omit<AdminUser, 'passwordHash'> & { passwordHash?: string };
  session: AdminSession;
}

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminContext;
  }
  interface FastifyInstance {
    requireAdmin: preHandlerHookHandler;
    resolveAdmin(req: FastifyRequest): Promise<AdminContext | null>;
  }
}

export function makeAuthAdminPlugin(db: Database, env: Env) {
  const cookieName = env.ADMIN_SESSION_COOKIE;

  return fp(
    async function authAdminPlugin(app: FastifyInstance) {
      app.addHook('onRequest', (_req, _reply, done) => withOwnerRequestScope(done));
      const runtime=ownerRuntimeFor(db);installOwnerResponseBoundary(app,runtime);
      app.decorate('resolveAdmin', async (req: FastifyRequest): Promise<AdminContext | null> => {
        const raw = req.cookies?.[cookieName];
        if (!raw) return null;
        const tokenHash = sha256Hex(raw);
        const owner = ownerRuntimeFor(db);
        const current = resolveOwnerAdmin(db, tokenHash);
        if (!current) return null;
        setOwnerRequestPrincipal({ principal: `admin:${current.user.id}`, revalidate(snapshot) {
          const session = snapshot.adminSessions.by('tokenHash', tokenHash)[0];
          const user = session ? snapshot.table('adminUsers').get(session.userId) : undefined;
          if (!session || Date.parse(session.expiresAt) <= Date.now() || !user?.active || user.id !== current.user.id || user.accessLevel !== current.user.accessLevel) throw new UnauthorizedError('Admin authority changed', 'admin_required');
        } });
        const ttlMs = adminSessionTtlSeconds(env) * 1000;
        // Renew only when half the durable lifetime remains, on real use.
        // No heartbeat UPDATE and no loss of an acknowledged renewal on crash.
        if (Date.parse(current.session.expiresAt) - Date.now() <= ttlMs / 2) {
          await mutateOwnerState(owner, { kind: 'admin.session.renew', payload: { tokenHash }, prepare(ctx) {
            const session = ctx.draft.table('adminSessions').by('tokenHash', tokenHash)[0];
            const user = session ? ctx.draft.table('adminUsers').get(session.userId) : undefined;
            const now = new Date();
            if (!session || !user?.active || Date.parse(session.expiresAt) <= now.getTime()) return false;
            if (Date.parse(session.expiresAt) - now.getTime() > ttlMs / 2) return true;
            const patch = { lastSeenAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttlMs).toISOString() };
            ctx.draft.upsert('adminSessions', { ...session, ...patch });
            ctx.write(async tx => tx.update(adminSessions).set(patch).where(eq(adminSessions.id, session.id)));
            return true;
          } });
        }
        return resolveOwnerAdmin(db, tokenHash);
      });

      app.decorate('requireAdmin', async function requireAdmin(req: FastifyRequest) {
        const ctx = await app.resolveAdmin(req);
        if (!ctx) throw new UnauthorizedError('Admin session required', 'admin_required');
        if (!ctx.user.active) throw new ForbiddenError('Account disabled', 'admin_disabled');
        req.admin = ctx;
      });
    },
    { name: 'auth-admin' },
  );
}
