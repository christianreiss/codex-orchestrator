/**
 * For sockets that do more than show something: a WebSocket handshake carries
 * cookies from any page, and a socket outlives the request that was checked.
 */
import type { FastifyRequest } from 'fastify';
import { resolveOwnerAdmin } from '../control-plane/state/admission.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { RouteContext } from '../routes/index.js';
import { roleHasCapability, type Capability } from '../security/capabilities.js';
import { sha256Hex } from '../security/hash.js';

/** The page's own origin has to match. */
export function sameOrigin(origin: string | undefined, host: string | undefined, publicBase: string | undefined): boolean {
  if (!origin) return false;
  try {
    const from = new URL(origin);
    if (publicBase && from.origin === new URL(publicBase).origin) return true;
    return Boolean(host) && from.host === host;
  } catch {
    return false;
  }
}

/**
 * Checks the session and the capability now, on every change of the owner state
 * and when the session runs out. `end` is called once they are gone; null means
 * they already were. The returned function stops the watch.
 */
export function whileSignedIn(ctx: RouteContext, req: FastifyRequest, capability: Capability, end: () => void, also: () => boolean = () => true): (() => void) | null {
  const runtime = ownerRuntimeFor(ctx.db), raw = req.cookies?.[ctx.env.ADMIN_SESSION_COOKIE], tokenHash = raw ? sha256Hex(raw) : null;
  let timer: ReturnType<typeof setTimeout> | undefined, unsubscribe = () => {}, over = false;
  const stop = () => {
    over = true;
    clearTimeout(timer);
    unsubscribe();
  };
  const check = (): boolean => {
    if (over) return false;
    let until = NaN;
    try {
      runtime.assertOwner();
      const admin = tokenHash ? resolveOwnerAdmin(ctx.db, tokenHash) : null;
      if (admin && roleHasCapability(admin.user.accessLevel, capability) && also()) until = Date.parse(admin.session.expiresAt);
    } catch { /* no longer the owner: over */ }
    if (!(until > Date.now())) {
      stop();
      end();
      return false;
    }
    clearTimeout(timer);
    timer = setTimeout(check, Math.min(2_147_483_647, Math.max(1, until - Date.now())));
    timer.unref?.();
    return true;
  };
  if (!check()) return null;
  unsubscribe = runtime.state.subscribe(() => void check());
  return stop;
}
