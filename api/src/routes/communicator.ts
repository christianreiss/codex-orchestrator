import { reconcileHostTransport } from '../services/host-lifecycle.js';
import { communicatorRouteStats } from '../services/topology/communicator-route-stats.js';
import { wireUtcDateTime } from '../util/wire-datetime.js';
import { recordOwnedNativeReceipt } from '../control-plane/streams/native-control.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import {
  ControlStateStreams,
  CONTROL_STATE_CAPABILITY,
  COMMUNICATOR_STATE_LIVENESS_CAPABILITY,
} from '../control-plane/protocol.js';
import { OwnerStateProvider } from '../control-plane/streams/provider.js';
import { StreamAuthorization } from '../control-plane/streams/authorization.js';
import { ownerPresence } from '../control-plane/presence.js';
import { McpSessionService } from '../services/mcp-session.js';
import { hashApiKey, parseBearer } from '../util/api-key-helpers.js';
import { isEngine } from '../util/engine.js';
import { EventEmitter } from 'node:events';
import { attachHostDaemonSocket, type DaemonSocket } from './host-daemon.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createHostAuthService } from '../services/host-auth.js';
import { registerWebsocketTransport } from '../ws/transport.js';
import { wsPublisher } from '../ws/publisher.js';
import { ApiError, ForbiddenError, UnauthorizedError } from '../http/errors.js';
import { communicatorRegistry, connections } from '../services/topology/communicator-registry.js';
import type { RouteContext } from './index.js';
import { join, resolve } from 'node:path';
import { createWrapperBinRegistry } from '../services/wrapper-bin-registry.js';
import { startWrapperPublishWatch } from '../services/wrapper-publish-watch.js';
import { SettingsService } from '../services/settings.js';
import { trafficCensus } from '../observability/traffic-census.js';
import {
  apiLevelTracker,
  parseClientApiLevel,
  readCommunicatorApiLevels,
} from '../services/communicator-api-version.js';

// HTTP envelopes retain the existing route authorization, validation, audit and
// response contracts. Neither arbitrary URLs nor admin/provider routes are tunnelled.
// The API router ignores trailing slashes, so every check (and the MCP
// credential pinning) must see the pathname the router will dispatch.
export function communicatorPathname(path: string): string {
  return path.split('?')[0]!.replace(/(.)\/+$/, '$1');
}

export function communicatorPathAllowed(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || /[%\\#\r\n]/.test(path.split('?')[0]!)) return false;
  const pathname = communicatorPathname(path);
  if (pathname.split('/').some((p) => p === '.' || p === '..')) return false;
  if (
    pathname.startsWith('/host/communicator') ||
    pathname.endsWith('/connect') ||
    pathname.endsWith('/stream')
  )
    return false;
  // Transfers never belong on the control socket: the wrapper's owner sends them over
  // their own HTTPS stream. Refusing them before dispatch means the router never
  // buffers (and base64-encodes) a binary or attachment for a frame, whatever a caller
  // sends. This is the exact predicate the owner applies (server.go ServeHTTP).
  if (
    pathname.startsWith('/wrapper/v2/bin/') ||
    pathname.startsWith('/wrapper/v2/download') ||
    pathname.startsWith('/wrapper/download') ||
    pathname.includes('/download') ||
    pathname.includes('/attachments/')
  )
    return false;
  return /^(?:\/auth(?:\/accounts|\/sessions(?:\/(?:heartbeat|release|switch|switch-request|pause))?)?|\/versions|\/skills(?:\/[^?]*)?|\/sync\/(?:bootstrap|status|cache)|\/cron\/(?:check|report)|\/mcp(?:\/[^?]*)?|\/host\/[^?]+|\/wrapper\/(?:v2\/)?[^?]+|\/claude\/usage\/report|\/claude\/banked-resets\/report)$/.test(
    pathname,
  );
}

// cxx 0.9.71–0.9.74 owners send the self-update download (the canonical bakery URL)
// as a control frame, because its path carries none of their transfer markers, and
// have no fallback when it is refused — so those hosts could never update. Their
// updater follows redirects through the same owner, which sends any path containing
// "/download" over its own HTTPS stream. Answer exactly that GET with a 307 to the
// version- and platform-exact /wrapper/v2/download alias; the binary itself never
// enters a frame. The Location is relative to the request URL so it stays on the
// same host (the updater keeps X-API-Key) and under any base-URL path prefix.
const legacyBinPath =
  /^\/wrapper\/v2\/bin\/(cxx\/[a-z0-9]+-[a-z0-9]+\/v[A-Za-z0-9][A-Za-z0-9._+-]*\/cxx)$/;
export function legacyBinaryRedirect(frame: { method?: unknown; path?: unknown }): string | null {
  if (frame.method !== 'GET' || typeof frame.path !== 'string') return null;
  const artifact = legacyBinPath.exec(frame.path)?.[1];
  return artifact ? `../../../../download/${artifact}` : null;
}

// Frame parsers on this connection drop fields they do not know and validate the
// rest. One connection carries a whole host, so a wrapper that is newer than the
// server must never lose it over an additional field.
const requestSchema = z
  .object({
    id: z.guid(),
    type: z.literal('request'),
    // cxx 0.9.125 embeds an empty state-stream identifier in ordinary requests.
    stream_id: z.literal('').optional(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']),
    path: z.string().max(8192).refine(communicatorPathAllowed),
    headers: z.record(z.string(), z.string().max(16384)).default({}),
    body: z.string().max(900_000).default(''),
  });
// Base64 of a body above this size would exceed the wrapper's 16 MiB frame cap.
// That request gets a small correlated failure and the socket stays up.
const MAX_RESPONSE_BYTES = 11 * 1024 * 1024;
// The wrapper rejects a control frame above 16 MiB. The payload cap above keeps
// the common case cheap; this one measures the encoded frame as it will travel
// (base64 body + headers + JSON), with a 1 MiB margin.
const MAX_FRAME_BYTES = 15 * 1024 * 1024;
/** How long a refused connection waits for replies already dispatched before it closes. */
const CLOSE_DRAIN_MS = 15_000;

// A lost result is retryable only when the operation itself was a known read.
// In particular, bootstrap may carry auth or admit a native session. Keep this
// aligned with the wrapper's byte-identical content-read contract.
export function communicatorResponseMayRepeat(frame: {
  method: string;
  path: string;
  body: string;
}): boolean {
  if (frame.method === 'GET' || frame.method === 'HEAD') return true;
  if (frame.method !== 'POST') return false;
  const pathname = communicatorPathname(frame.path);
  if (pathname !== '/sync/bootstrap') return false;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(frame.body, 'base64').toString());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const fields = parsed as Record<string, unknown>;
    return (
      fields.include_auth === false &&
      !Object.hasOwn(fields, 'auth_candidate') &&
      !Object.hasOwn(fields, 'session_id')
    );
  } catch {
    return false;
  }
}

const allowedHeaders = new Set([
  'authorization',
  'content-type',
  'accept',
  'user-agent',
  'x-engine',
  'x-agent-bridge-token',
  'x-agent-session-id',
  'x-agent-relay-token',
  'x-wrapper-platform',
  'x-wrapper-version',
  'x-cxx-version',
  'x-cxx-unattended',
  'x-cxx-api',
  'if-none-match',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

export async function registerCommunicatorRoutes(app: FastifyInstance, ctx: RouteContext) {
  await registerWebsocketTransport(app);
  // Push-triggered updater: owners that see `wrapper_update` in ready.control
  // receive payload-free `update_available` triggers and read the target from
  // their signed config and /cron/check, never from the frame.
  const updateEnabled = Boolean(ctx.env.CXX_COMMUNICATOR_ENABLED && ctx.env.CXX_COMMUNICATOR_UPDATE_ENABLED);
  if (updateEnabled) {
    const binRoot = ctx.env.DATA_ROOT
      ? join(ctx.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
      : resolve(import.meta.dirname, '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
    const stopWatch = startWrapperPublishWatch(createWrapperBinRegistry({ binRoot }), {
      binRoot,
      error: (err) => {
        app.log.error({ err }, 'wrapper publication event stream lost');
        void app.close();
      },
    });
    app.addHook('onClose', async () => stopWatch());
  }
  const auth = createHostAuthService(ctx);
  const apiSettings = new SettingsService(ctx.db);
  const mcpSessions = new McpSessionService(ctx.db);
  const authorize = async (req: FastifyRequest) => {
    if (!ctx.env.CXX_COMMUNICATOR_ENABLED)
      throw new ForbiddenError('Communicator is disabled', 'communicator_disabled');
    return auth.authenticate(req, { checkApiDisabled: true });
  };
  app.post('/host/native-control/receipt', async (req) => {
    const host = await authorize(req);
    const runtime = ownerRuntimeFor(ctx.db);
    const input = z
      .object({
        session_id: z.guid(),
        binding_generation: z.number().int().nonnegative(),
        native_instance_id: z.guid(),
        request_id: z.guid(),
        result: z.enum(['accepted', 'exited', 'refused']),
      })
      .strict()
      .parse(req.body);
    const guard = new StreamAuthorization(runtime, host.id, host);
    return recordOwnedNativeReceipt(runtime, host.id, input, (snapshot) => {
      guard.host(snapshot);
    });
  });
  // Tunneled requests per route; the proxy never sees them (see communicator-route-stats.ts).
  app.get('/admin/communicators/routes', { preHandler: app.requireAdmin }, async () => communicatorRouteStats.snapshot());
  app.get('/admin/communicators', { preHandler: app.requireAdmin }, async () => ({
    enabled: ctx.env.CXX_COMMUNICATOR_ENABLED,
    protocol: 1,
    connections: [...connections.values()],
  }));
  app.get(
    '/host/communicator/connect',
    {
      websocket: true,
      preValidation: async (req) => {
        await authorize(req);
      },
    },
    (socket, req) => {
      const connectionID = randomUUID();
      const owner = ownerRuntimeFor(ctx.db);
      let stateStreams: ControlStateStreams | undefined;
      let stateAuthorization: StreamAuthorization | undefined;
      let stopAuthorization: (() => void) | undefined;
      let authorizationDeadline: ReturnType<typeof setTimeout> | undefined;
      let lastFrameAt = Date.now();
      const checkAuthorization = async () => {
        if (stateAuthorization) {
          stateAuthorization.transport();
          return;
        }
        await authorize(req);
      };
      // A refused or revoked connection must leave a trace: from 2026-10-24 to
      // 2026-11-04 every insecure host's socket closed with 1008 after hello and
      // nothing in the API log said so. Only the stable code and host id are
      // logged, never the frame, a key or a message from the client.
      const closeRefused = (reason: string, err: unknown) => {
        const code =
          err instanceof ApiError
            ? err.code
            : err instanceof z.ZodError
              ? 'invalid_frame'
              : err instanceof SyntaxError
                ? 'invalid_json'
                : 'internal_error';
        if (closing) return;
        closing = reason;
        if (!closed)
          req.log.warn(
            { code, host_id: hostId || req.authHost?.id || null, connection_id: connectionID, greeted },
            `Communicator connection closed (1008): ${reason}`,
          );
        // Replies already dispatched still travel before the close: each one
        // passed its route's own response-authority check, and a committed
        // host uninstall revokes the very host whose connection carries its
        // answer. Dropping it turned a done delete into an unknown outcome.
        if (inFlight > 0 && !closed) {
          drainDeadline = setTimeout(() => socket.close(1008, reason), CLOSE_DRAIN_MS);
          drainDeadline.unref();
          return;
        }
        socket.close(1008, reason);
      };
      const finishClosing = () => {
        if (closing === undefined || inFlight > 0) return;
        clearTimeout(drainDeadline);
        socket.close(1008, closing);
      };
      const watchAuthorization = () => {
        clearTimeout(authorizationDeadline);
        try {
          const result = stateAuthorization?.transport();
          if (result?.deadline != null) {
            authorizationDeadline = setTimeout(
              watchAuthorization,
              Math.min(2147483647, Math.max(0, result.deadline - Date.now())),
            );
            authorizationDeadline.unref();
          }
        } catch (err) {
          closeRefused('Authorization changed', err);
        }
      };
      let closing: string | undefined,
        drainDeadline: ReturnType<typeof setTimeout> | undefined;
      let closed = false,
        inFlight = 0,
        greeting = false,
        greeted = false,
        hostId = 0;
      const sendText = (text: string) => {
        if (closed) return;
        if (socket.bufferedAmount > 8 * 1024 * 1024) {
          socket.close(1013, 'Slow consumer');
          return;
        }
        socket.send(text);
      };
      const send = (frame: unknown) => {
        const type = (frame as { type?: unknown } | null)?.type;
        trafficCensus.wsOut('communicator', typeof type === 'string' ? type : 'response');
        sendText(JSON.stringify(frame));
      };
      // What a reply that cannot travel, or a failure after dispatch, tells the caller.
      // A read may be repeated; anything that may have changed state is reported as
      // unknown (409) so no caller replays it.
      const uncertainReply = (
        id: string,
        frame: { method: string; path: string; body: string },
        why: 'oversize' | 'fault',
      ) => {
        const mayRepeat = communicatorResponseMayRepeat(frame);
        const code = mayRepeat
          ? why === 'oversize'
            ? 'communicator_response_too_large'
            : 'communicator_invalid_request'
          : 'communicator_outcome_unknown';
        const message = mayRepeat
          ? why === 'oversize'
            ? 'Response exceeds the communicator frame limit'
            : 'Request could not be completed'
          : 'The operation may have completed but its reply could not be delivered; verify the result before retrying';
        return {
          id,
          status: mayRepeat ? (why === 'oversize' ? 502 : 500) : 409,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ code, message })).toString('base64'),
        };
      };
      const daemonEvents = new EventEmitter();
      let daemonAttached = false;
      const daemonSocket = Object.assign(daemonEvents, {
        send: (data: string) => send({ type: 'daemon_event', payload: JSON.parse(data) }),
        close: () => {
          daemonEvents.emit('close');
          daemonEvents.removeAllListeners();
          daemonAttached = false;
          send({ type: 'daemon_closed' });
        },
      }) as DaemonSocket;
      // Only an invalidation is broadcast, never administrative event payloads.
      let dirty = false;
      const dirtyScopes = new Set<string>();
      let authDirty = false;
      // Engines whose /auth alone changed (`quota.pace.updated`, about once a
      // minute per engine with leases): `auth_changed` names the engine, so
      // the other engines' scopes on the host do not refetch.
      const authDirtyEngines = new Set<string>();
      let updateDirty = false;
      const knownAccounts = new Map<string, number>();
      const authChanges = new Map<string, { engine: string; account_id: number; generation: number }>();
      let invalidationTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleInvalidation = () => {
        if (!invalidationTimer && !closed)
          invalidationTimer = setTimeout(() => {
            invalidationTimer = undefined;
            flushInvalidations();
          }, 0);
      };
      const unsubscribe = wsPublisher.subscribe((event) => {
        try {
          const payload = event.payload as Record<string, unknown> | null;
          // A pending account switch for one of this host's scopes: the wrapper
          // heartbeats immediately and receives the directive there.
          if (event.type === 'provider.scope.switch' && payload?.host_id === hostId && greeted) {
            send({ type: 'account_switch', engine: payload.engine, scope_id: payload.scope_id });
          }
          // The server wants the login this host may have renewed by itself: an engine-only
          // `auth_changed` runs the host's auth pass, which uploads a newer login (account-refresh-spend.ts).
          if (event.type === 'provider.login.wanted') {
            if (Array.isArray(payload?.host_ids) && payload.host_ids.includes(hostId) && typeof payload.engine === 'string' && isEngine(payload.engine))
              authDirtyEngines.add(payload.engine);
            return;
          }
          if (event.type === 'auth.canonical') {
            const engine = payload?.engine;
            const account = payload?.account_id;
            const generation = payload?.generation;
            const key = `${engine}:${account}`;
            if (
              typeof engine === 'string' &&
              typeof account === 'number' &&
              typeof generation === 'number' &&
              (knownAccounts.get(key) ?? 0) > Date.now()
            ) {
              authChanges.set(key, { engine, account_id: account, generation });
            } else {
              authDirty = true;
            }
            return;
          }
          // An engine's pace rides only that engine's /auth (pool extras). cxx
          // honours an engine-only `auth_changed` since 0.9.73.
          if (event.type === 'quota.pace.updated' && typeof payload?.engine === 'string' && isEngine(payload.engine)) {
            authDirtyEngines.add(payload.engine);
            return;
          }
          // Quota readings and policy ride the /auth response, so they invalidate it
          // too. cxx 0.9.121 re-runs an unpushed auth job only every 5 minutes.
          if (/^(auth\.|accounts\.|quota\.|chatgpt\.usage\.|claude\.usage\.)/.test(event.type)) {
            authDirty = true;
            return;
          }
          // Config retrieval and daemon liveness also emit host events. They must
          // not trigger another sync and create an invalidation feedback loop.
          if (
            event.type === 'host.updated' &&
            (payload?.config_version !== undefined ||
              payload?.source === 'cron_report' ||
              payload?.source === 'daemon_window')
          )
            return;
          if (/^host\.daemon\.(?:changed|start_requested|stop_requested)$/.test(event.type)) return;
          // A named host event changes only that host. Another host's lane change or
          // admin edit must not make this connection resynchronize. An event with no
          // numeric id still reaches every connection.
          if (event.type.startsWith('host.')) {
            const named = payload?.id ?? payload?.host_id;
            if (typeof named === 'number' && Number.isInteger(named) && hostId !== 0 && named !== hostId)
              return;
          }
          if (
            /^(skill\.|agents\.|config\.|auth\.|accounts\.|host\.|engine\.|version|settings\.|claude_artifact\.|shared_memory\.|memory\.|project\.)/.test(
              event.type,
            )
          ) {
            dirty = true;
            dirtyScopes.add(
              event.type.startsWith('skill.')
                ? 'skills'
                : event.type.startsWith('agents.')
                  ? 'agents'
                  : event.type.startsWith('config.')
                    ? 'config'
                    : /^(shared_memory\.|memory\.)/.test(event.type)
                      ? 'knowledge'
                      : event.type.startsWith('project.')
                        ? 'projects'
                        : 'policy',
            );
          }
          // A release, rollout step, host version policy or fleet setting may
          // change this host's update target.
          if (/^(version|settings\.changed$|host\.updated$)/.test(event.type)) updateDirty = true;
        } finally {
          if (dirty || authDirty || updateDirty || authChanges.size || authDirtyEngines.size) scheduleInvalidation();
        }
      });
      const flushInvalidations = () => {
        if (greeted && authChanges.size > 0) {
          for (const change of authChanges.values()) send({ type: 'auth_changed', ...change });
          authChanges.clear();
        }
        if (authDirty && greeted) {
          authDirty = false;
          authDirtyEngines.clear();
          send({ type: 'auth_changed' });
        }
        if (authDirtyEngines.size && greeted) {
          for (const engine of authDirtyEngines) send({ type: 'auth_changed', engine });
          authDirtyEngines.clear();
        }
        if (dirty && greeted) {
          dirty = false;
          send({ type: 'invalidate', revision: randomUUID(), cache_scopes: [...dirtyScopes] });
          dirtyScopes.clear();
        }
        if (updateDirty && greeted && updateEnabled) {
          updateDirty = false;
          send({ type: 'update_available' });
        }
      };
      const timer = setInterval(() => trafficCensus.tick('communicator-auth-recheck', () => {
        if (stateAuthorization) {
          if (Date.now() - lastFrameAt >= 45000) socket.close(1008, 'Communicator transport timeout');
          return;
        }
        void authorize(req)
          .then(() => {
            /* Authorization is rechecked independently of content invalidations. */
          })
          .catch((err) => closeRefused('Authorization changed', err));
      }), 15000);
      socket.on('message', (raw: { toString(): string }) => {
        // Set once a greeted request frame names a valid id: its own malformed
        // contents then fail only that request, never the shared connection.
        let rejectable: string | undefined;
        let rejectStatus = 400;
        // Set the moment the request is handed to the router: from then on a fault
        // cannot be taken to mean "nothing happened".
        let dispatched: { method: string; path: string; body: string } | undefined;
        void trafficCensus.run('ws', 'ws communicator frame', async () => {
          const parsed = JSON.parse(raw.toString());
          const frameType = typeof parsed?.type === 'string' ? parsed.type.slice(0, 40) : 'unknown';
          trafficCensus.wsIn('communicator', frameType);
          trafficCensus.relabel(`ws communicator ${frameType}`);
          if (closing !== undefined) {
            // Draining in-flight replies: nothing new is dispatched, and a
            // request is told so, so its caller may send it again.
            if (parsed.type === 'request' && z.guid().safeParse(parsed.id).success)
              send({
                id: parsed.id,
                status: 503,
                headers: { 'content-type': 'application/json' },
                body: Buffer.from(
                  JSON.stringify({ code: 'communicator_unavailable', message: 'Connection is closing; request not dispatched' }),
                ).toString('base64'),
              });
            return;
          }
          if (parsed.type === 'hello') {
            const hello = z
              .object({
                type: z.literal('hello'),
                protocol: z.literal(1),
                username: z.string().min(1).max(128),
                version: z.string().max(64),
                // Communicator API level of the owner. Lenient on purpose: a value
                // this server cannot read is "unstated", never a refused handshake.
                api_version: z.unknown().optional(),
              })
              .parse(parsed);
            if (greeting || greeted) throw new Error('Duplicate communicator handshake');
            greeting = true;
            const host = await authorize(req);
            const apiLevels = await readCommunicatorApiLevels(apiSettings);
            if (closed) return;
            hostId = host.id;
            // Admission and API-level negotiation await I/O. A key rotation there
            // must not bind this old request to the replacement fingerprint.
            if (owner.state.snapshot().hosts.get(host.id)?.credentialLookupHash !== hashApiKey(host.apiKey))
              throw new UnauthorizedError('Communicator authorization changed', 'state_host_revoked');
            stateAuthorization = new StreamAuthorization(owner, host.id, host);
            stateAuthorization.transport();
            stateStreams = new ControlStateStreams(
              new OwnerStateProvider(owner, stateAuthorization, connectionID, hello.username),
              {
                send,
                bufferedBytes: () => socket.bufferedAmount,
                error: (error) => req.log.debug({ err: error }, 'Control state rejected'),
              },
            );
            stopAuthorization = owner.state.subscribe(watchAuthorization);
            watchAuthorization();
            const clientApi = parseClientApiLevel(hello.api_version);
            if (clientApi !== null) apiLevelTracker.observe(host.id, clientApi);
            communicatorRegistry.register(
              {
                id: connectionID,
                host_id: host.id,
                username: hello.username,
                version: hello.version,
                connected_at: new Date().toISOString(),
                sessions: 0,
                requests: 0,
                synced_at: null,
                api_version: clientApi,
              },
              {
                close: (code, reason) => socket.close(code, reason),
                terminate: () => socket.terminate(),
                send,
                remoteAddress: req.clientIp || req.socket.remoteAddress || null,
              },
            );
            // The first lasting transport for a permanent host is restart-safe before ready.
            await reconcileHostTransport(owner, host.id);
            if (closed) return;
            stateAuthorization?.transport();
            wsPublisher.publish('communicator.updated', { host_id: host.id });
            greeted = true;
            scheduleInvalidation();
            // `control` offers the owner remote termination (see services/topology);
            // an owner that does not know the field ignores it and is never asked.
            // `owner_identity` says this server accepts the owner's process identity
            // in `capabilities` and aims a stop at exactly one process: an owner that
            // sees `terminate` without it sends only the legacy fields.
            send({
              type: 'ready',
              protocol: 1,
              // Additive: owners that do not know the fields ignore them.
              ...apiLevels,
              control: [
                'terminate',
                'owner_identity',
                ...(updateEnabled ? ['wrapper_update'] : []),
                ...(stateStreams ? [CONTROL_STATE_CAPABILITY, COMMUNICATOR_STATE_LIVENESS_CAPABILITY] : []),
              ],
            });
            return;
          }
          if (!greeted) throw new Error('Handshake required');
          lastFrameAt = Date.now();
          if (stateAuthorization) stateAuthorization.transport();
          if (typeof parsed.type === 'string' && parsed.type.startsWith('state_')) {
            if (!stateStreams) throw new Error('Connection state is unavailable');
            await stateStreams.receive(parsed);
            return;
          }
          if (parsed.type === 'ping') {
            await checkAuthorization();
            send({ type: 'pong', ...(await readCommunicatorApiLevels(apiSettings)) });
            return;
          }
          communicatorRegistry.touch(connectionID);
          if (parsed.type === 'capabilities') {
            const caps = z
              .object({
                type: z.literal('capabilities'),
                terminate: z.boolean(),
                pid: z
                  .number()
                  .int()
                  .positive()
                  .max(2 ** 31),
                started_at: z.string().max(40),
                // Optional: an owner that predates identity sends neither.
                instance_id: z.string().max(64).optional(),
                runtime_id: z.string().max(64).optional(),
                state_liveness: z.literal('communicator').optional(),
                api_version: z.unknown().optional(),
              })
              .parse(parsed);
            communicatorRegistry.setCapabilities(connectionID, {
              terminate: caps.terminate,
              pid: caps.pid,
              started_at: caps.started_at,
              instance_id: caps.instance_id ?? null,
              runtime_id: caps.runtime_id ?? null,
            });
            const capsApi = parseClientApiLevel(caps.api_version);
            if (capsApi !== null) {
              const view = connections.get(connectionID);
              if (view) view.api_version = capsApi;
              apiLevelTracker.observe(hostId, capsApi);
            }
            if (caps.state_liveness === 'communicator' && stateStreams) {
              stateStreams.delegateTransportLiveness();
              send({ type: 'state_liveness_ready', protocol: 1 });
            }
            wsPublisher.publish('communicator.updated', { host_id: hostId });
            return;
          }
          if (parsed.type === 'terminate_ack') {
            const ack = z
              .object({
                type: z.literal('terminate_ack'),
                request_id: z.guid(),
                accepted: z.boolean(),
                pid: z
                  .number()
                  .int()
                  .positive()
                  .max(2 ** 31)
                  .optional(),
                reason: z.string().max(64).optional(),
                instance_id: z.string().max(64).optional(),
              })
              .parse(parsed);
            communicatorRegistry.acknowledgeTerminate(connectionID, ack.request_id, {
              accepted: ack.accepted,
              pid: ack.pid ?? null,
              reason: ack.reason || null,
              instance_id: ack.instance_id ?? null,
            });
            return;
          }
          if (parsed.type === 'daemon_disconnect') {
            daemonEvents.emit('close');
            daemonEvents.removeAllListeners();
            daemonAttached = false;
            communicatorRegistry.setDaemonAttached(connectionID, false);
            return;
          }
          if (parsed.type === 'daemon') {
            await checkAuthorization();
            if (!daemonAttached) {
              attachHostDaemonSocket(daemonSocket, req, ctx);
              daemonAttached = true;
              communicatorRegistry.setDaemonAttached(connectionID, true);
            }
            const data = JSON.stringify(parsed.payload);
            if (data.length > 256_000) throw new Error('Daemon frame too large');
            daemonEvents.emit('message', data);
            return;
          }
          if (parsed.type === 'heartbeat') {
            const heartbeat = z
              .object({
                type: z.literal('heartbeat'),
                sessions: z.number().int().min(0).max(10000),
                transport_leases: z.number().int().min(0).max(10000).optional(),
                managed_sessions: z.number().int().min(0).max(10000).nullable().optional(),
                anonymous_transport_leases: z.number().int().min(0).max(10000).optional(),
                synced_at: wireUtcDateTime.nullable().default(null),
                api_version: z.unknown().optional(),
                sync_scopes: z
                  .array(
                    z
                      .object({
                        scope: z.string().max(100),
                        running: z.boolean(),
                        content_error: z.string().max(128),
                        // Whether the scope holds current content (warm-cache launches).
                        primed: z.boolean().optional(),
                        auth: z
                          .object({
                            type: z.literal('auth_state'),
                            scope: z.string().max(100),
                            engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
                            account_id: z.number().int().positive().optional(),
                            generation: z.string().max(128).optional(),
                            state: z.string().max(32),
                            native_adoption: z.string().max(32),
                            updated_at: z.string().max(40).optional(),
                            host_status: z.string().max(40).optional(),
                            error: z.string().max(160).optional(),
                            host_secure: z.boolean().optional(),
                            fatal: z.boolean().optional(),
                            // Pushed account_switch frames per scope (cxx 0.9.208).
                            switch_signal: z.number().int().nonnegative().optional(),
                          }),
                      }),
                  )
                  .max(1000)
                  .optional(),
              })
              .parse(parsed);
            await checkAuthorization();
            const view = connections.get(connectionID)!;
            view.sessions = heartbeat.sessions; // Legacy wire field counts transport leases.
            view.transport_leases = heartbeat.transport_leases;
            view.managed_sessions = heartbeat.managed_sessions;
            view.anonymous_transport_leases = heartbeat.anonymous_transport_leases;
            view.synced_at = heartbeat.synced_at;
            const heartbeatApi = parseClientApiLevel(heartbeat.api_version);
            if (heartbeatApi !== null) {
              view.api_version = heartbeatApi;
              apiLevelTracker.observe(view.host_id, heartbeatApi);
            }
            view.sync_scopes = heartbeat.sync_scopes;
            communicatorRegistry.heartbeat(connectionID);
            wsPublisher.publish('communicator.updated', { host_id: view.host_id });
            send({ type: 'heartbeat', ...(await readCommunicatorApiLevels(apiSettings)) });
            return;
          }
          if (parsed.type === 'request' && z.guid().safeParse(parsed.id).success)
            rejectable = parsed.id;
          const legacyBin = rejectable ? legacyBinaryRedirect(parsed) : null;
          if (legacyBin) {
            await checkAuthorization();
            send({ id: parsed.id, status: 307, headers: { location: legacyBin }, body: '' });
            return;
          }
          const frame = requestSchema.parse(parsed);
          if (inFlight >= 128) {
            // Refused before authorization and dispatch, so any request may be
            // sent again. Owners before cxx 0.9.234 read only `error`; newer ones
            // pass the body and Retry-After on to the caller.
            send({
              id: frame.id,
              status: 429,
              headers: { 'content-type': 'application/json', 'retry-after': '1' },
              body: Buffer.from(
                JSON.stringify({ code: 'communicator_busy', message: 'Too many requests in flight on this connection; not dispatched' }),
              ).toString('base64'),
              error: 'communicator_busy',
            });
            return;
          }
          inFlight++;
          try {
            rejectable = undefined;
            await checkAuthorization();
            rejectable = frame.id;
            rejectStatus = 500;
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(frame.headers)) {
              if (
                allowedHeaders.has(name.toLowerCase()) &&
                (name.toLowerCase() !== 'authorization' || communicatorPathname(frame.path) === '/mcp')
              )
                headers[name.toLowerCase()] = value;
            }
            // Host key and remote IP are bound to the authenticated connection.
            // Never accept forwarding headers, cookies or another host key in a frame.
            headers['x-api-key'] = String(req.headers['x-api-key'] ?? '');
            if (communicatorPathname(frame.path) === '/mcp') {
              const bearer = parseBearer(headers.authorization);
              if (bearer !== headers['x-api-key']) {
                const tokenHost = bearer ? await mcpSessions.verify(bearer) : null;
                if (!tokenHost || tokenHost.id !== req.authHost?.id) {
                  send({
                    id: frame.id,
                    status: 401,
                    headers: { 'content-type': 'application/json' },
                    body: Buffer.from(
                      JSON.stringify({
                        code: 'communicator_mcp_host_mismatch',
                        message: 'MCP credential does not belong to this connection',
                      }),
                    ).toString('base64'),
                  });
                  return;
                }
              }
            }

            dispatched = { method: frame.method, path: frame.path, body: frame.body };
            const response = await app.inject({
              method: frame.method,
              url: frame.path,
              headers,
              remoteAddress: req.clientIp || req.socket.remoteAddress,
              ...(frame.body ? { payload: Buffer.from(frame.body, 'base64') } : {}),
            });
            if (
              response.statusCode < 400 &&
              ['/auth', '/sync/bootstrap'].includes(communicatorPathname(frame.path))
            ) {
              try {
                let result = JSON.parse(response.rawPayload.toString());
                result = result.data ?? result;
                if (communicatorPathname(frame.path) === '/sync/bootstrap') result = result.auth;
                if (
                  result?.verification_state === 'verified' &&
                  typeof result.account_id === 'number' &&
                  ['codex', 'claude', 'grok', 'kimi'].includes(result.engine)
                ) {
                  knownAccounts.set(`${result.engine}:${result.account_id}`, Date.now() + 60_000);
                }
              } catch {
                /* A non-JSON/error response grants no subscription. */
              }
            }
            communicatorRouteStats.count(frame.method, frame.path, response.statusCode);
            const view = connections.get(connectionID);
            if (view) view.requests++;
            try {
              communicatorRegistry.observeDispatch(
                connectionID,
                frame.method,
                communicatorPathname(frame.path),
                response.statusCode,
                response.rawPayload,
              );
            } catch {
              /* Topology bookkeeping must never replace the reply of a request that already ran. */
            }
            if ((response.rawPayload?.length ?? 0) > MAX_RESPONSE_BYTES) {
              send(uncertainReply(frame.id, frame, 'oversize'));
              return;
            }
            const replyHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(response.headers)) {
              if (
                value !== undefined &&
                !['connection', 'transfer-encoding', 'content-length', 'set-cookie'].includes(key)
              )
                replyHeaders[key] = String(value);
            }
            const encoded = JSON.stringify({
              id: frame.id,
              status: response.statusCode,
              headers: replyHeaders,
              body: response.rawPayload.toString('base64'),
            });
            if (Buffer.byteLength(encoded) > MAX_FRAME_BYTES) {
              send(uncertainReply(frame.id, frame, 'oversize'));
              return;
            }
            trafficCensus.wsOut('communicator', 'response');
            sendText(encoded);
          } finally {
            inFlight--;
          }
        }).catch((err) => {
          if (rejectable && dispatched && !closed) {
            send(uncertainReply(rejectable, dispatched, 'fault'));
            return;
          }
          if (rejectable && !closed) {
            send({
              id: rejectable,
              status: rejectStatus,
              headers: { 'content-type': 'application/json' },
              body: Buffer.from(
                JSON.stringify({ code: 'communicator_invalid_request', message: 'Request frame rejected' }),
              ).toString('base64'),
            });
            return;
          }
          closeRefused('Invalid or unauthorized communicator request', err);
        }).finally(finishClosing);
      });
      socket.on('close', () => {
        closed = true;
        clearInterval(timer);
        clearTimeout(invalidationTimer);
        clearTimeout(authorizationDeadline);
        clearTimeout(drainDeadline);
        stopAuthorization?.();
        stateStreams?.close('transport_lost');
        try {
          ownerPresence(owner).disconnect(connectionID);
        } catch {
          /* owner already lost */
        }
        unsubscribe();
        daemonEvents.emit('close');
        communicatorRegistry.unregister(connectionID);
        wsPublisher.publish('communicator.updated', {});
      });
      socket.on('error', () => socket.close());
    },
  );
}
