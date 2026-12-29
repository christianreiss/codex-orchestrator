/**
 * For sockets that do more than show something: a WebSocket handshake carries
 * cookies from any page, and a socket outlives the request that was checked.
 */
import type { FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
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

/** `whileValid` for a browser: its session and the capability. */
export function whileSignedIn(ctx: RouteContext, req: FastifyRequest, capability: Capability, end: () => void, also: () => boolean = () => true): (() => void) | null {
  const raw = req.cookies?.[ctx.env.ADMIN_SESSION_COOKIE], tokenHash = raw ? sha256Hex(raw) : null;
  return whileValid(ctx, () => {
    const admin = tokenHash ? resolveOwnerAdmin(ctx.db, tokenHash) : null;
    return admin && roleHasCapability(admin.user.accessLevel, capability) && also() ? Date.parse(admin.session.expiresAt) : NaN;
  }, end);
}

/**
 * Asks `until` now, on every change of the owner state and when that time has
 * come. `end` is called once it lies in the past or is NaN; null means it
 * already did. The returned function stops the watch.
 */
export function whileValid(ctx: Pick<RouteContext, 'db'>, until: () => number, end: () => void): (() => void) | null {
  const runtime = ownerRuntimeFor(ctx.db);
  let timer: ReturnType<typeof setTimeout> | undefined, unsubscribe = () => {}, over = false;
  const stop = () => {
    over = true;
    clearTimeout(timer);
    unsubscribe();
  };
  const check = (): boolean => {
    if (over) return false;
    let last = NaN;
    try {
      runtime.assertOwner();
      last = until();
    } catch { /* no longer the owner: over */ }
    if (!(last > Date.now())) {
      stop();
      end();
      return false;
    }
    clearTimeout(timer);
    timer = setTimeout(check, Math.min(2_147_483_647, Math.max(1, last - Date.now())));
    timer.unref?.();
    return true;
  };
  if (!check()) return null;
  unsubscribe = runtime.state.subscribe(() => void check());
  return stop;
}

const PING_MS = 10_000;
/**
 * A phone that loses its network closes nothing, and TCP takes a quarter of an hour to notice. Whoever sends nothing and
 * does not answer a ping before the next one is gone: `end` is called and the socket cut. The returned function stops it.
 */
export function whileThere(socket: Pick<WebSocket, 'ping' | 'terminate' | 'on'>, end: () => void): () => void {
  let there = true;
  const heard = () => { there = true; };
  socket.on('pong', heard);
  socket.on('message', heard);
  const timer = setInterval(() => {
    if (there) {
      there = false;
      try { socket.ping(); } catch { /* closing already */ }
      return;
    }
    clearInterval(timer);
    end();
    socket.terminate();
  }, PING_MS);
  timer.unref();
  return () => clearInterval(timer);
}
