import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RouteContext } from '../index.js';
import { isEngine, parseEngine, ENGINE_COMMANDS, type Engine } from '../../util/engine.js';
import { resolveWrapperPlatform } from '../../util/wrapper-platform.js';
import { hostWithCallerWrapper } from '../../services/host-wrapper-capabilities.js';
import { ServiceUnavailableError, NotFoundError, ValidationError } from '../../http/errors.js';
import {
  createWrapperBinRegistry,
  BinaryNotFoundError,
  CXX_ARTIFACT,
  type WrapperArtifact,
  type WrapperBinRegistry,
} from '../../services/wrapper-bin-registry.js';
import {
  createWrapperSigningKeyService,
  type WrapperSigningKeyService,
} from '../../services/wrapper-signing-key.js';
import {
  createWrapperConfigService,
  createWrapperConfigSettingsLoader,
  canonicalStringify,
  WrapperBinaryUnavailableError,
  WrapperSigningUnavailableError,
  type ConfigSignerSignature,
} from '../../services/wrapper-config.js';
import { createWrapperDownloadService } from '../../services/wrapper-download.js';
import { publishHostEvent } from '../../services/ws-bridge.js';
import { withSpan } from '../../observability/tracing.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { assertHostEngineAssigned, assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { loadWrapperRollout, readRolloutEnabled } from '../../services/wrapper-rollout.js';

/**
 * Wrapper bakery v2 endpoints.
 *
 *   GET  /wrapper/v2/config              → signed per-host config JSON
 *   GET  /wrapper/v2/bin/:artifact/:plat/v:version/:binary → static binary
 *   GET  /wrapper/v2/download/:artifact/:plat/v:version/:binary → same, legacy-owner alias
 *
 * Every endpoint is host-authenticated via `app.requireHost`.
 *
 * For wrapper binaries and signed configuration, engine gating is the host *assignment* only. An engine switched off
 * fleet-wide (engine-switch.ts) still gets a 200 signed config — carrying
 * `host.fleet_disabled_engines` and no messaging — because a 403
 * `engine_disabled` here makes the wrapper coordinator delete that engine's
 * alias and config, and a host whose every engine is suspended could then
 * never recover without a reinstall. The binaries are the shared `cxx`
 * wrapper, not engine use, so they stay downloadable too. Native pfSense packages
 * require Codex enabled on both the host and the fleet.
 *
 * When the active wrapper signing key is absent every endpoint returns a
 * 503 with the standard envelope: `{ status: 'error', code:
 * 'wrapper_v2_unavailable', message: 'wrapper v2 signing key not
 * configured' }`. The route honours that even for endpoints that don't
 * actually sign anything — the absence indicates the bakery is intentionally
 * disabled, so binary serving should fail closed too.
 */

export interface WrapperV2RouteOptions {
  /** Override the directory containing `bin/<engine>/<os>-<arch>/...`. */
  binRoot?: string;
  /** Override the public base URL (default: `request.protocol://request.host`). */
  publicBaseUrl?: string;
  /** Pre-built registry — primarily for tests. */
  binRegistry?: WrapperBinRegistry;
  /** Pre-built signing service — deterministic test seam. */
  signingService?: WrapperSigningKeyService;
  /** Optional installation id (otherwise falls back to env.INSTALLATION_ID). */
  installationId?: string;
}

export async function registerWrapperV2Routes(
  app: FastifyInstance,
  ctx: RouteContext,
  opts: WrapperV2RouteOptions = {},
): Promise<void> {
  const binRoot = opts.binRoot ?? resolveBinRoot(ctx);
  const binaries = opts.binRegistry ?? createWrapperBinRegistry({ binRoot });
  const signing =
    opts.signingService ?? createWrapperSigningKeyService({ db: ctx.db, keyring: ctx.keyring });
  const installationId = opts.installationId ?? ctx.env.INSTALLATION_ID ?? '';
  const configService = createWrapperConfigService({
    db: ctx.db,
    keyring: ctx.keyring,
    settings: createWrapperConfigSettingsLoader(ctx.db),
    binaries,
    signing,
    installationId,
    communicatorEnabled: ctx.env.CXX_COMMUNICATOR_ENABLED,
    communicatorSyncEnabled: ctx.env.CXX_COMMUNICATOR_SYNC_ENABLED,
    communicatorRuntimeEnabled: ctx.env.CXX_COMMUNICATOR_RUNTIME_ENABLED,
    communicatorUpdateEnabled: ctx.env.CXX_COMMUNICATOR_UPDATE_ENABLED,
    // The switch is the kill switch: off ignores any stored rollout entirely. It is read per
    // request, so an operator toggle takes effect without a restart.
    wrapperRollout: async () => ((await readRolloutEnabled(ctx.db, ctx.env)).enabled ? loadWrapperRollout(ctx.db) : null),
  });
  const download = createWrapperDownloadService({ binaries });

  async function unavailableGuard(): Promise<void> {
    if (await signing.available()) return;
    throw new ServiceUnavailableError(
      'wrapper v2 signing key not configured',
      'wrapper_v2_unavailable',
    );
  }

  function resolvePublicBaseUrl(req: FastifyRequest): string {
    if (opts.publicBaseUrl) return opts.publicBaseUrl;
    if (ctx.env.PUBLIC_BASE_URL) return ctx.env.PUBLIC_BASE_URL;
    const proto = headerString(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'http';
    const host =
      headerString(req.headers['x-forwarded-host']) ?? headerString(req.headers.host) ?? 'localhost';
    return `${proto}://${host}`;
  }

  function engineFromQuery(req: FastifyRequest): Engine {
    const q = (req.query ?? {}) as { engine?: string };
    return parseEngine(q.engine, 'codex');
  }

  // GET /wrapper/v2/config — signed per-host config JSON.
  // With `?sig=1` returns just the detached base64 signature value as
  // text/plain (matches the legacy `config.json.sig` file shape), for the
  // primary key or — with `&kid=` / `&fingerprint=` — for a named active key.
  app.get('/wrapper/v2/config', { preHandler: [app.requireHost] }, async (req, reply) =>
    // Trace root for the request. `http.request_id` is the same value the
    // request-id plugin echoes in `x-request-id` and pino stamps on every log
    // line for this request, so a trace and its logs join on it.
    withSpan(
      'GET /wrapper/v2/config',
      {
        'http.request.method': 'GET',
        'http.route': '/wrapper/v2/config',
        'http.request_id': typeof req.id === 'string' ? req.id : String(req.id),
      },
      async (span) => {
        await unavailableGuard();
        const host = req.authHost;
        if (!host)
          throw new ServiceUnavailableError('host context missing', 'host_context_missing');
        const engine = engineFromQuery(req);
        assertHostEngineAssigned(host, engine);
        span.setAttribute('wrapper.host_id', host.id);
        span.setAttribute('wrapper.engine', engine);
        const baseUrl = resolvePublicBaseUrl(req);
        const query = req.query as { sig?: string; kid?: string; fingerprint?: string };
        const sigOnly = isTruthyFlag(query.sig);
        const selector = readSignatureSelector(query);
        // Checked before the bake: baking bumps `hosts.config_version`, and a
        // malformed request should not move server state.
        if (selector && !sigOnly) {
          throw new ValidationError(
            'kid/fingerprint select a detached signature and require sig=1; the full response body already lists every active signature under `signatures`',
            { param: selector.param },
          );
        }
        const platform = resolveWrapperPlatform(req.headers);

        let result;
        try {
          result = await configService.bakeForHost(hostWithCallerWrapper(host, engine, req.headers['x-wrapper-version']), engine, baseUrl, platform);
        } catch (err) {
          if (err instanceof WrapperSigningUnavailableError) {
            throw new ServiceUnavailableError(
              'wrapper v2 signing key not configured',
              'wrapper_v2_unavailable',
            );
          }
          if (err instanceof WrapperBinaryUnavailableError) {
            throw new ServiceUnavailableError(err.message, 'wrapper_binary_unavailable');
          }
          throw err;
        }

        if (result.bumped) {
          publishHostEvent('host.updated', host.id, { config_version: result.configVersion });
        }
        span.setAttribute('wrapper.config_version', result.configVersion);

        // The signature actually being served. Without a selector this is the
        // primary — byte-identical to `result.signature` — so the default response
        // is unchanged for every deployed binary.
        const served = selectSignature(result.signatures, selector);

        reply.envelopeRaw = true;
        reply.header('cache-control', 'no-store');
        reply.header('etag', `"${result.payload.etag}"`);
        reply.header('x-sha256', result.payload.etag);
        reply.header('x-config-version', String(result.configVersion));
        // The `x-signature*` headers always describe the bytes this response
        // serves, so a `?sig=1&kid=` reply can never disagree with its own body.
        reply.header('x-signature-algo', served.algo);
        reply.header('x-signature-kid', served.kid);
        reply.header('x-signature', served.value);
        reply.header('x-signature-fingerprint', served.fingerprint);

        if (sigOnly) {
          reply.header('content-type', 'text/plain; charset=utf-8');
          reply.header('content-length', Buffer.byteLength(served.value));
          return served.value;
        }

        reply.header('content-type', 'application/json');
        // `signatures` is additive and sits beside the envelope, never inside the
        // signed `payload`: `payload` and `signature` keep the exact bytes they had
        // before multi-sign existed, and the Go client decodes into a struct that
        // reads only those two keys with no `DisallowUnknownFields` anywhere, so an
        // already-deployed wrapper ignores the new key.
        const body = canonicalStringify({
          payload: result.payload,
          signature: result.signature,
          signatures: result.signatures,
        });
        reply.header('content-length', Buffer.byteLength(body));
        return body;
      },
    ),
  );

  // GET /wrapper/v2/bin/:artifact/:platform/v:version/:binary
  type BinRoute = {
    Params: { artifact: string; platform: string; version: string; binary: string };
  };
  const binHandler = async (req: FastifyRequest<BinRoute>, reply: FastifyReply) => {
    await unavailableGuard();
    const { artifact, platform, version, binary } = req.params;
    const host = req.authHost;
    if (!host)
      throw new ServiceUnavailableError('host context missing', 'host_context_missing');
    const m = /^([a-z0-9]+)-([a-z0-9]+)$/.exec(platform);
    if (!m || !m[1] || !m[2])
      throw new ValidationError('bad platform', { param: 'platform' });

    if (artifact === CXX_ARTIFACT) {
      if (binary !== CXX_ARTIFACT)
        throw new NotFoundError('binary mismatch', 'binary_mismatch');
      return streamBinary(req, reply, CXX_ARTIFACT, m[1], m[2], version);
    }

    if (!isEngine(artifact)) throw new NotFoundError('unknown engine', 'unknown_engine');
    assertHostEngineAssigned(host, artifact);
    const expectedName = ENGINE_COMMANDS[artifact];
    if (binary !== expectedName) throw new NotFoundError('binary mismatch', 'binary_mismatch');
    return streamBinary(req, reply, artifact, m[1], m[2], version);
  };
  app.get<BinRoute>(
    '/wrapper/v2/bin/:artifact/:platform/v:version/:binary',
    { preHandler: [app.requireHost] },
    binHandler,
  );
  // The same exact-version artifact under a path cxx 0.9.71–0.9.74 owners fetch over
  // direct HTTPS; the communicator 307s their control-frame bakery request here.
  app.get<BinRoute>(
    '/wrapper/v2/download/:artifact/:platform/v:version/:binary',
    { preHandler: [app.requireHost] },
    binHandler,
  );

  app.get<{ Params: { sha256: string } }>(
    '/wrapper/v2/ports/pfsense/:sha256.pkg',
    { preHandler: [app.requireHost] },
    async (req, reply) => {
      await unavailableGuard();
      const host = req.authHost;
      if (!host) throw new ServiceUnavailableError('host context missing', 'host_context_missing');
      assertHostEngineEnabled(host, 'codex', await readFleetEngineState(ctx.db));
      const { sha256 } = req.params;
      if (!/^[a-f0-9]{64}$/.test(sha256)) throw new NotFoundError('unknown package', 'package_not_found');
      const path = resolve(binRoot, '..', 'ports', 'pfsense', `${sha256}.pkg`);
      const file = await open(path, 'r').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') throw new NotFoundError('Package missing from the pfSense bakery; seed the accepted archives as documented in docs/pfsense-codex-pilot.md', 'package_not_found');
        throw err;
      });
      try {
        const { size } = await file.stat();
        reply.envelopeRaw = true;
        reply.type('application/octet-stream');
        reply.header('content-length', size);
        reply.header('etag', `"${sha256}"`);
        reply.header('cache-control', 'private, max-age=86400, immutable');
        return reply.send(file.createReadStream());
      } catch (error) {
        await file.close();
        throw error;
      }
    },
  );

  async function streamBinary(
    req: FastifyRequest,
    reply: FastifyReply,
    artifact: WrapperArtifact,
    os: string,
    arch: string,
    version: string,
  ) {
    let opened;
    try {
      opened = await download.open(artifact, os, arch, version);
    } catch (err) {
      if (err instanceof BinaryNotFoundError) {
        throw new NotFoundError(err.message, 'binary_not_found');
      }
      throw err;
    }

    const ifNoneMatch = req.headers['if-none-match'];
    if (
      opened.sha256 &&
      typeof ifNoneMatch === 'string' &&
      ifNoneMatch.replace(/"/g, '') === opened.sha256
    ) {
      opened.stream.destroy();
      reply.envelopeRaw = true;
      reply.code(304);
      reply.header('etag', `"${opened.sha256}"`);
      return reply.send();
    }

    reply.envelopeRaw = true;
    reply.header('content-type', 'application/octet-stream');
    reply.header('content-disposition', `attachment; filename="${opened.fileName}"`);
    if (opened.sha256) {
      reply.header('etag', `"${opened.sha256}"`);
      reply.header('x-sha256', opened.sha256);
    }
    reply.header('content-length', String(opened.size));
    reply.header('cache-control', 'public, max-age=86400, immutable');
    return opened.stream;
  }
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/** Which active signing key a `?sig=1` request asked for, if it asked at all. */
interface SignatureSelector {
  param: 'kid' | 'fingerprint';
  value: string;
}

function readSignatureSelector(query: {
  kid?: string;
  fingerprint?: string;
}): SignatureSelector | null {
  const kid = typeof query.kid === 'string' ? query.kid.trim() : '';
  if (kid) return { param: 'kid', value: kid };
  const fingerprint = typeof query.fingerprint === 'string' ? query.fingerprint.trim() : '';
  if (fingerprint) return { param: 'fingerprint', value: fingerprint.toLowerCase() };
  return null;
}

/**
 * Resolves a selector against the active signatures, defaulting to the primary.
 *
 * An unmatched selector is a hard 404 rather than a fall back to the primary: a
 * client that asks for key X and is quietly handed key Y's signature writes a
 * `.sig` its embedded public key cannot verify, which is the exact failure this
 * endpoint exists to avoid.
 */
function selectSignature(
  signatures: ConfigSignerSignature[],
  selector: SignatureSelector | null,
): ConfigSignerSignature {
  const primary = signatures[0];
  if (!primary) {
    throw new ServiceUnavailableError(
      'wrapper v2 signing key not configured',
      'wrapper_v2_unavailable',
    );
  }
  if (!selector) return primary;
  const match = signatures.find((signature) =>
    selector.param === 'kid'
      ? signature.kid === selector.value
      : signature.fingerprint === selector.value,
  );
  if (!match) {
    throw new NotFoundError(
      `no active wrapper signing key with ${selector.param} ${selector.value}`,
      'signing_key_not_found',
    );
  }
  return match;
}

function isTruthyFlag(value: string | undefined): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function resolveBinRoot(ctx: RouteContext): string {
  // Default: walk up from src/ to project root + storage/wrapper/v2/bin.
  return ctx.env.DATA_ROOT
    ? join(ctx.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
    : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
}
