/**
 * `/admin/browser/display`: the browser's screen for the console, RFB over
 * WebSocket, passed through frame by frame.
 *
 * Whoever holds this socket in `control` mode types into every signed-in site,
 * so it is checked harder than a read: same origin, a live session, the
 * capability, and all of that again on every change of the owner state while
 * the socket is open.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { parseBrowserInput, type BrowserService } from '../../../services/browser.js';
import { resolveOwnerAdmin } from '../../../control-plane/state/admission.js';
import { ownerRuntimeFor } from '../../../control-plane/state/runtime.js';
import { ForbiddenError } from '../../../http/errors.js';
import { roleHasCapability } from '../../../security/capabilities.js';
import { sha256Hex } from '../../../security/hash.js';
import { registerWebsocketTransport } from '../../../ws/transport.js';

const query = z.object({
  mode: z.enum(['view', 'control']).default('view'),
  task: z.uuid().optional(),
  takeover: z.string().min(1).max(128).optional(),
});
/** Above this much unsent data the browser's side pauses, so a slow phone cannot fill the server's memory. */
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

/** A WebSocket handshake carries cookies from any page, so the page's own origin has to match. */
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

export async function registerBrowserDisplay(app: FastifyInstance, ctx: RouteContext, browser: BrowserService): Promise<void> {
  await registerWebsocketTransport(app);
  app.get('/admin/browser/display', {
    websocket: true,
    preHandler: [app.requireAdmin, async (req: FastifyRequest) => {
      if (!sameOrigin(req.headers.origin, req.headers.host, ctx.env.PUBLIC_BASE_URL)) throw new ForbiddenError('Origin not allowed', 'origin_not_allowed');
      parseBrowserInput(query, req.query);
    }],
  }, (socket: WebSocket, req: FastifyRequest) => {
    const input = parseBrowserInput(query, req.query);
    const runtime = ownerRuntimeFor(ctx.db);
    const raw = req.cookies?.[ctx.env.ADMIN_SESSION_COOKIE];
    const tokenHash = raw ? sha256Hex(raw) : null;
    let upstream: WebSocket | null = null;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drain: ReturnType<typeof setInterval> | undefined;
    let unsubscribe = () => {};
    // Input that arrives before the browser's side is open: the client's greeting.
    const early: Buffer[] = [];

    const end = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearInterval(drain);
      unsubscribe();
      // Reserved codes cannot be sent on; 4002 is Neo's "the takeover was given back".
      const safe = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011;
      try { socket.close(safe, reason.slice(0, 120)); } catch { /* already gone */ }
      if (upstream) {
        if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        else upstream.close(1000);
      }
    };
    const allowed = (): boolean => {
      if (closed) return false;
      try {
        runtime.assertOwner();
        const admin = tokenHash ? resolveOwnerAdmin(ctx.db, tokenHash) : null;
        const until = admin ? Date.parse(admin.session.expiresAt) : NaN;
        if (!admin || !(until > Date.now()) || !roleHasCapability(admin.user.accessLevel, 'browser.control')) {
          end(4001, 'signed out');
          return false;
        }
        clearTimeout(timer);
        timer = setTimeout(allowed, Math.min(2_147_483_647, Math.max(1, until - Date.now())));
        timer.unref?.();
        return true;
      } catch {
        end(4001, 'signed out');
        return false;
      }
    };

    socket.on('close', () => end());
    socket.on('error', () => end());
    socket.on('message', (data: Buffer, binary: boolean) => {
      if (!binary) return end(1003, 'binary only');
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(data, { binary: true });
      else if (early.length < 8) early.push(data);
    });
    if (!allowed()) return;
    unsubscribe = runtime.state.subscribe(() => { allowed(); });

    void browser.openDisplay(input, req.admin!.user.id).then((opened) => {
      // First of all: ending a socket that still connects emits an error, and one nobody hears ends the process.
      opened.on('error', () => end(1011, 'browser unreachable'));
      upstream = opened;
      if (closed) return opened.terminate();
      opened.on('open', () => {
        for (const data of early.splice(0)) opened.send(data, { binary: true });
      });
      opened.on('message', (data: Buffer) => {
        if (closed) return;
        socket.send(data, { binary: true });
        if (socket.bufferedAmount > HIGH_WATER && !drain) {
          opened.pause();
          drain = setInterval(() => {
            if (socket.bufferedAmount > LOW_WATER) return;
            clearInterval(drain);
            drain = undefined;
            opened.resume();
          }, 50);
        }
      });
      opened.on('close', (code: number, reason: Buffer) => end(code, reason.toString()));
    }, () => end(1011, 'browser unreachable'));
  });
}
