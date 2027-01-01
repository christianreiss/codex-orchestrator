/**
 * Iris Chat for the Android app: the console's own routes (routes/admin/chat)
 * under `/companion/v1/chat`, opened by the paired device instead of a session.
 * There is one set of handlers; this file only says which of them the app gets
 * and who stands behind a request.
 *
 * Left out is what belongs to a browser or to an administrator: Web Push, the
 * import of another assistant's export, sharing a project with agents and the
 * switches of the module.
 */
import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler, RouteOptions } from 'fastify';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { ForbiddenError, ServiceUnavailableError } from '../../http/errors.js';
import { CompanionDevices } from '../../services/companion/devices.js';
import { SettingsService } from '../../services/settings.js';
import type { RouteContext } from '../index.js';

const CONSOLE = '/admin/chat', APP = '/companion/v1/chat';

/** Relative to both addresses. The voice session is a socket and registers itself for the app. */
export const APP_CHAT_ROUTES: ReadonlySet<string> = new Set([
  'GET /status',
  'GET /conversations', 'POST /conversations',
  'GET /conversations/:id', 'PATCH /conversations/:id', 'DELETE /conversations/:id',
  'POST /conversations/:id/messages', 'POST /conversations/:id/messages/:mid/retry', 'POST /conversations/:id/branch',
  'POST /conversations/:id/seen', 'GET /conversations/:id/export', 'GET /conversations/:id/files.zip',
  'GET /runs/:id/events', 'POST /runs/:id/stop',
  'POST /actions/:id/decision',
  'GET /search',
  'POST /files', 'GET /files/:id', 'DELETE /files/:id', 'GET /files/:id/preview', 'GET /files/:id/pages/:page',
  'GET /documents/:id', 'PUT /documents/:id', 'GET /documents/:id/view', 'GET /documents/:id/download',
  'POST /documents/:id/project', 'POST /documents/:id/handover', 'GET /agents',
  'GET /projects', 'POST /projects', 'GET /projects/:id', 'PATCH /projects/:id', 'DELETE /projects/:id', 'DELETE /projects/:id/files/:file',
  'GET /tasks', 'POST /tasks', 'PUT /tasks/:id', 'DELETE /tasks/:id', 'POST /tasks/:id/run', 'POST /tasks/preview',
  'GET /memories', 'POST /memories', 'PATCH /memories/:id', 'DELETE /memories/:id',
  'GET /recaps', 'DELETE /recaps/:id',
  'GET /settings', 'PUT /settings',
  'POST /voice/prepare',
]);

export interface AppCaller {
  userId: number;
  deviceId: string;
  /** Until when the pairing holds, in milliseconds; NaN once it is gone. */
  until(): number;
}
const callers = new WeakMap<FastifyRequest, AppCaller>();
/** Who asks through the app, or undefined on a request of the console. */
export const appCaller = (req: FastifyRequest): AppCaller | undefined => callers.get(req);

/** The gate of these routes: a paired device whose user may chat, and never a browser. */
export function appDoor(ctx: RouteContext): preHandlerAsyncHookHandler {
  const devices = new CompanionDevices(ctx), settings = new SettingsService(ctx.db);
  return async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (req.headers.origin || req.headers['sec-fetch-site']) throw new ForbiddenError('Native companion API only', 'native_only');
    if (await settings.getFlag('api_disabled', false)) throw new ServiceUnavailableError('API disabled by administrator', 'api_disabled');
    const { device, user } = await devices.authenticate(req.headers.authorization, 'chat.use');
    const { state } = ownerRuntimeFor(ctx.db);
    callers.set(req, {
      userId: user.id,
      deviceId: device.id,
      until: () => {
        const row = state.snapshot().table('companionDevices').get(device.id);
        return row && !row.revokedAt ? Date.parse(row.expiresAt) : NaN;
      },
    });
  };
}

/** From here on every chat route of the console that is listed above also exists for the app. `status` answers while the chat is off. */
export function mirrorChatForApp(app: FastifyInstance, door: preHandlerAsyncHookHandler, enabled: preHandlerAsyncHookHandler): void {
  app.addHook('onRoute', function (this: FastifyInstance, route: RouteOptions) {
    if (typeof route.method !== 'string' || !route.url.startsWith(`${CONSOLE}/`)) return;
    const path = route.url.slice(CONSOLE.length);
    if (!APP_CHAT_ROUTES.has(`${route.method} ${path}`)) return;
    this.route({
      method: route.method, url: APP + path, handler: route.handler,
      ...(route.bodyLimit === undefined ? {} : { bodyLimit: route.bodyLimit }),
      preHandler: path === '/status' ? door : [door, enabled],
    });
  });
}
