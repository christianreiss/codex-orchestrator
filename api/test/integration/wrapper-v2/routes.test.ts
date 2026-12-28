import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  createHash,
  generateKeyPairSync,
  createPublicKey,
  verify as cryptoVerify,
} from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const sodium = require('libsodium-wrappers') as typeof import('libsodium-wrappers');

import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { initTracing, shutdownTracing } from '../../../src/observability/tracing.js';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-node';
import { Keyring } from '../../../src/security/keyring.js';
import type { Env } from '../../../src/env.js';
import { hosts, versions, type Host } from '../../../src/db/schema.js';
import { createDbFake } from '../../helpers/db-fake.js';
import type { Database } from '../../../src/db/client.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { canonicalStringify } from '../../../src/services/wrapper-config.js';
import type {
  WrapperSigner,
  WrapperSigningKeyService,
} from '../../../src/services/wrapper-signing-key.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { registerWrapperV2Routes } from '../../../src/routes/wrapper-v2/index.js';

const BIN_ROOT = resolve(import.meta.dirname, '..', '..', 'fixtures', 'wrapper-v2', 'bin');

function fakeHost(): Host {
  return {
    id: 9,
    fqdn: 'h.example.com',
    apiKey: 'sk-codex-aaaa',
    apiKeyHash: null,
    apiKeyEnc: null,
    status: 'active',
    secure: 1,
    allowRoamingIps: 0,
    reverseDnsMode: null,
    launchPickerOverride: null,
    lastContactAt: null,
    transportPruneGuard: null,
    lastRefresh: null,
    authDigest: null,
    ip4: null,
    ip6: null,
    clientVersion: null,
    clientVersionOverride: null,
    wrapperVersion: null,
    agentsDocumentIdOverride: null,
    agentsExtra: null,
    secretScope: null,
    apiCalls: 0,
    insecureEnabledUntil: null,
    insecureGraceUntil: null,
    insecureWindowMinutes: null,
    insecureSessionRenewalBlocked: 0,
    curlInsecure: 0,
    browserosMcpEnabled: 0, browserAccess: 1,
    expiresAt: null,
    vip: 0,
    lanePreference: null,
    modelOverride: null,
    reasoningEffortOverride: null,
    autoUpdateOverride: null,
    lastCronCheck: null,
    engines: 'codex',
    claudeClientVersion: null,
    claudeClientVersionOverride: null,
    claudeWrapperVersion: null,
    claudeAuthDigest: null,
    claudeModelOverride: null,
    claudeReasoningEffortOverride: null,
    claudeLastRefresh: null,
    grokClientVersion: null,
    kimiClientVersion: null,
    grokClientVersionOverride: null,
    kimiClientVersionOverride: null,
    grokWrapperVersion: null,
    kimiWrapperVersion: null,
    grokAuthDigest: null,
    kimiAuthDigest: null,
    grokModelOverride: null,
    kimiModelOverride: null,
    grokReasoningEffortOverride: null,
    kimiReasoningEffortOverride: null,
    grokLastRefresh: null,
    kimiLastRefresh: null,
    configVersion: 0,
    wrapperCanary: 0, internalRole: null,
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-15T00:00:00Z',
  };
}

function makeKeyring(): Keyring {
  const raw = sodium.randombytes_buf(32);
  const env = {
    ENCRYPTION_KEYS: `main:${sodium.to_base64(raw, sodium.base64_variants.ORIGINAL)}`,
    ENCRYPTION_ACTIVE_KID: 'main',
  } as unknown as Env;
  return Keyring.fromEnv(env);
}

function fakeEnv(): Env {
  return {
    PUBLIC_BASE_URL: 'https://api.test.example.com',
    INSTALLATION_ID: 'install-test',
  } as unknown as Env;
}

/** One registered host and the given fleet settings. */
function fakeDb(host: Host, settings: Record<string, string> = {}): Database {
  return createDbFake(new Map<unknown, Record<string, unknown>[]>([
    [hosts, [{ ...host }]],
    [versions, Object.entries(settings).map(([name, version]) => ({ name, version, updatedAt: '2026-05-01T00:00:00Z' }))],
  ])) as unknown as Database;
}

/** The raw 32-byte Ed25519 public key behind a public or private key object. */
function rawPublicKey(key: import('node:crypto').KeyObject): Buffer {
  const pub = key.type === 'public' ? key : createPublicKey(key);
  const jwk = pub.export({ format: 'jwk' }) as { x?: string };
  return Buffer.from(jwk.x!.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function makeSigner(privateKey: import('node:crypto').KeyObject, kid = '1'): WrapperSigner {
  const raw = rawPublicKey(privateKey);
  return {
    kid,
    fingerprint: createHash('sha256').update(raw).digest('hex'),
    publicKey: raw.toString('base64'),
    sign(payload) {
      const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
      const { sign } = require('node:crypto') as typeof import('node:crypto');
      return sign(null, buf, privateKey);
    },
  };
}

function signingService(
  signer: WrapperSigner | null,
  ...extra: WrapperSigner[]
): WrapperSigningKeyService {
  const signers = signer ? [signer, ...extra] : [];
  return {
    async allActive() {
      return [...signers];
    },
    async available() {
      return signers.length > 0;
    },
  };
}

async function buildApp(
  ctx: RouteContext,
  signer: WrapperSigner | null,
  authHost: Host,
  binRoot = BIN_ROOT,
  extraSigners: WrapperSigner[] = [],
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(envelopePlugin);
  app.decorateRequest('authHost', undefined);
  app.decorate('requireHost', async (req: FastifyRequest) => {
    req.authHost = authHost;
  });
  await registerWrapperV2Routes(app, ctx, {
    binRoot,
    signingService: signingService(signer, ...extraSigners),
  });
  return app;
}

beforeAll(async () => {
  await sodium.ready;
});

describe('wrapper-v2 routes', () => {
  let kp: ReturnType<typeof generateKeyPairSync>;
  beforeAll(() => {
    kp = generateKeyPairSync('ed25519');
  });

  it('returns 503 with the standard envelope when the signing key is absent', async () => {
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      null,
      host,
    );
    for (const url of [
      '/wrapper/v2/config',
      '/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx',
      '/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx',
    ]) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode, `${url} should be 503`).toBe(503);
      const body = JSON.parse(r.payload) as { status: string; code: string; message: string };
      expect(body.status).toBe('error');
      expect(body.code).toBe('wrapper_v2_unavailable');
      expect(body.message).toMatch(/wrapper v2 signing key not configured/);
    }
    await app.close();
  });

  it('serves a retained pfSense package by exact digest to assigned Codex hosts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wrapper-pfsense-'));
    const payload = Buffer.from('retained bytes');
    const digest = createHash('sha256').update(payload).digest('hex');
    const directory = join(root, 'ports', 'pfsense');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${digest}.pkg`), payload);
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey), host, join(root, 'bin'),
    );
    try {
      const url = `/wrapper/v2/ports/pfsense/${digest}.pkg`;
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(payload);
      expect(response.headers.etag).toBe(`"${digest}"`);
      expect((await app.inject({ url: url.replace(digest, '0'.repeat(64)) })).statusCode).toBe(404);
      host.engines = 'claude';
      expect((await app.inject({ url })).statusCode).toBe(403);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('GET /wrapper/v2/config returns signed JSON + headers and changes no host', async () => {
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
    );

    const events: unknown[] = [];
    const unsub = wsPublisher.subscribe((e) => events.push(e));

    const r = await app.inject({ method: 'GET', url: '/wrapper/v2/config' });
    expect(r.statusCode).toBe(200);
    expect(String(r.headers['content-type'])).toMatch(/^application\/json/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-config-version']).toBeTruthy();
    expect(r.headers['x-signature-algo']).toBe('ed25519');
    expect(r.headers['x-signature']).toBeTruthy();

    const body = JSON.parse(r.payload) as {
      payload: {
        schema_version: number;
        etag: string;
        engine: string;
        wrapper: { binary_url: string };
      };
      signature: { algo: string; value: string; kid: string };
    };
    expect(body.payload.schema_version).toBe(1);
    expect(body.payload.engine).toBe('codex');
    expect(body.payload.wrapper.binary_url).toBe(
      'https://api.test.example.com/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx',
    );
    expect(body.payload.etag).toMatch(/^[a-f0-9]{64}$/);
    // The validator is the payload digest, quoted for the HTTP header and raw
    // for `x-sha256`. It is NOT the digest of the wire body: the payload is
    // hashed before its own `etag` field is folded in (wrapper-config.ts).
    expect(r.headers.etag).toBe(`"${body.payload.etag}"`);
    expect(r.headers['x-sha256']).toBe(body.payload.etag);
    expect(body.signature.algo).toBe('ed25519');

    // Signature verifies via public key
    const canonical = (function canonical(v: unknown): string {
      if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
      if (v && typeof v === 'object') {
        const keys = Object.keys(v as object).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
      }
      return JSON.stringify(v);
    })(body.payload);
    const ok = cryptoVerify(
      null,
      Buffer.from(canonical, 'utf8'),
      kp.publicKey,
      Buffer.from(body.signature.value, 'base64'),
    );
    expect(ok).toBe(true);
    void createPublicKey;

    // The version is derived from the content, so serving a config is a read.
    expect(events).toEqual([]);
    unsub();
    await app.close();
  });

  it('fails config closed when cxx is only partially published', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wrapper-v2-partial-cxx-'));
    const payload = 'partial darwin cxx';
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const binary = join(root, 'cxx', 'darwin-arm64', 'v2.0.0', 'cxx');
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, payload);
    await writeFile(
      join(root, 'cxx', 'darwin-arm64', 'manifest.json'),
      JSON.stringify({
        engine: 'cxx',
        os: 'darwin',
        arch: 'arm64',
        current: '2.0.0',
        builds: [
          { version: '2.0.0', sha256, size_bytes: Buffer.byteLength(payload) },
        ],
      }),
    );
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
      root,
    );
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/wrapper/v2/config?engine=codex',
        headers: { 'x-wrapper-platform': 'darwin-arm64' },
      });
      expect(response.statusCode).toBe(503);
      expect(JSON.parse(response.payload)).toMatchObject({
        status: 'error',
        code: 'wrapper_binary_unavailable',
      });
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['an empty object', {}],
    [
      'null builds',
      {
        engine: 'cxx',
        os: 'linux',
        arch: 'amd64',
        current: '2.0.0',
        builds: null,
      },
    ],
  ])('returns stable 503 for a cxx manifest with %s', async (_label, manifest) => {
    const root = await mkdtemp(join(tmpdir(), 'wrapper-v2-malformed-cxx-'));
    const manifestPath = join(root, 'cxx', 'linux-amd64', 'manifest.json');
    await mkdir(dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest));
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
      root,
    );
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/wrapper/v2/config?engine=codex',
        headers: { 'x-wrapper-platform': 'linux-amd64' },
      });
      expect(response.statusCode).toBe(503);
      expect(JSON.parse(response.payload)).toMatchObject({
        status: 'error',
        code: 'wrapper_binary_unavailable',
      });
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('advertises the primary signing fingerprint without altering the signed shapes', async () => {
    const host = fakeHost();
    const signer = makeSigner(kp.privateKey);
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      signer,
      host,
      BIN_ROOT,
    );
    try {
      const fingerprint = createHash('sha256').update(rawPublicKey(kp.publicKey)).digest('hex');
      expect(signer.fingerprint).toBe(fingerprint);

      const configResponse = await app.inject({
        method: 'GET',
        url: '/wrapper/v2/config?engine=codex',
        headers: { 'x-wrapper-platform': 'linux-amd64' },
      });
      expect(configResponse.statusCode).toBe(200);
      expect(configResponse.headers['x-signature-fingerprint']).toBe(fingerprint);
      expect(configResponse.headers['x-signature-kid']).toBe('1');
      // The served body keeps exactly the three signature keys deployed
      // wrappers parse; the fingerprint rides in a header instead.
      const body = JSON.parse(configResponse.payload) as { signature: Record<string, string> };
      expect(Object.keys(body.signature).sort()).toEqual(['algo', 'kid', 'value']);
      expect(body.signature.value).toBe(configResponse.headers['x-signature']);

      const sigResponse = await app.inject({
        method: 'GET',
        url: '/wrapper/v2/config?engine=codex&sig=1',
        headers: { 'x-wrapper-platform': 'linux-amd64' },
      });
      expect(sigResponse.statusCode).toBe(200);
      expect(sigResponse.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(sigResponse.payload).toBe(sigResponse.headers['x-signature']);
      expect(sigResponse.headers['x-signature-fingerprint']).toBe(fingerprint);
    } finally {
      await app.close();
    }
  });

  describe('multi-active signing keys on the wire', () => {
    const CONFIG_URL = '/wrapper/v2/config?engine=codex';
    const HEADERS = { 'x-wrapper-platform': 'linux-amd64' };

    interface Envelope {
      payload: Record<string, unknown>;
      signature: { algo: string; value: string; kid: string };
      signatures: Array<{ algo: string; value: string; kid: string; fingerprint: string }>;
    }

    async function twoKeyApp(secondPrivateKey: import('node:crypto').KeyObject) {
      const host = fakeHost();
      return buildApp(
        { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
        makeSigner(kp.privateKey, '1'),
        host,
        BIN_ROOT,
        [makeSigner(secondPrivateKey, '2')],
      );
    }

    it('adds `signatures` beside the envelope without moving a single existing byte', async () => {
      const second = generateKeyPairSync('ed25519');
      const app = await twoKeyApp(second.privateKey);
      try {
        const response = await app.inject({ method: 'GET', url: CONFIG_URL, headers: HEADERS });
        expect(response.statusCode).toBe(200);
        const body = JSON.parse(response.payload) as Envelope;

        // The pre-multi-sign body, byte for byte, with `signatures` appended
        // after it — that is the whole compatibility claim, pinned exactly.
        const legacy = canonicalStringify({ payload: body.payload, signature: body.signature });
        expect(response.payload).toBe(
          `${legacy.slice(0, -1)},"signatures":${canonicalStringify(body.signatures)}}`,
        );
        expect(Object.keys(body.signature).sort()).toEqual(['algo', 'kid', 'value']);
        expect('signatures' in body.payload).toBe(false);
        expect(response.headers['content-length']).toBe(
          String(Buffer.byteLength(response.payload)),
        );

        // The primary stays primary and stays the `signature`.
        expect(body.signatures.map((s) => s.kid)).toEqual(['1', '2']);
        expect(body.signature.value).toBe(body.signatures[0]!.value);
        expect(response.headers['x-signature']).toBe(body.signature.value);

        // The secondary signs the SAME canonical payload bytes and verifies
        // under its own key — which is what makes it useful to a client.
        const canonical = Buffer.from(canonicalStringify(body.payload), 'utf8');
        expect(
          cryptoVerify(
            null,
            canonical,
            second.publicKey,
            Buffer.from(body.signatures[1]!.value, 'base64'),
          ),
        ).toBe(true);
        expect(
          cryptoVerify(
            null,
            canonical,
            kp.publicKey,
            Buffer.from(body.signatures[0]!.value, 'base64'),
          ),
        ).toBe(true);
        // Cross-key verification must fail, or "several signatures" is theatre.
        expect(
          cryptoVerify(
            null,
            canonical,
            kp.publicKey,
            Buffer.from(body.signatures[1]!.value, 'base64'),
          ),
        ).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('?sig=1 defaults to the primary and selects by kid or fingerprint', async () => {
      const second = generateKeyPairSync('ed25519');
      const secondary = makeSigner(second.privateKey, '2');
      const primary = makeSigner(kp.privateKey, '1');
      const app = await twoKeyApp(second.privateKey);
      try {
        const byDefault = await app.inject({
          method: 'GET',
          url: `${CONFIG_URL}&sig=1`,
          headers: HEADERS,
        });
        expect(byDefault.statusCode).toBe(200);
        expect(byDefault.headers['x-signature-kid']).toBe('1');
        expect(byDefault.headers['x-signature-fingerprint']).toBe(primary.fingerprint);
        expect(byDefault.payload).toBe(byDefault.headers['x-signature']);

        for (const [label, url, expected] of [
          ['kid', `${CONFIG_URL}&sig=1&kid=2`, secondary],
          // Fingerprints are compared case-insensitively: operators paste them
          // out of `rotate-signing-key list` and out of build logs.
          [
            'fingerprint',
            `${CONFIG_URL}&sig=1&fingerprint=${secondary.fingerprint.toUpperCase()}`,
            secondary,
          ],
          ['explicit primary kid', `${CONFIG_URL}&sig=1&kid=1`, primary],
        ] as const) {
          const response = await app.inject({ method: 'GET', url, headers: HEADERS });
          expect(response.statusCode, label).toBe(200);
          expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
          expect(response.headers['x-signature-kid'], label).toBe(expected.kid);
          expect(response.headers['x-signature-fingerprint'], label).toBe(expected.fingerprint);
          // Headers describe the bytes actually served, never the primary's.
          expect(response.payload, label).toBe(response.headers['x-signature']);
          expect(response.headers['content-length'], label).toBe(
            String(Buffer.byteLength(response.payload)),
          );
        }
      } finally {
        await app.close();
      }
    });

    it('refuses an unknown key instead of quietly handing back the primary', async () => {
      const second = generateKeyPairSync('ed25519');
      const app = await twoKeyApp(second.privateKey);
      try {
        for (const url of [
          `${CONFIG_URL}&sig=1&kid=404`,
          `${CONFIG_URL}&sig=1&fingerprint=${'0'.repeat(64)}`,
        ]) {
          const response = await app.inject({ method: 'GET', url, headers: HEADERS });
          expect(response.statusCode, url).toBe(404);
          expect(JSON.parse(response.payload)).toMatchObject({
            status: 'error',
            code: 'signing_key_not_found',
          });
        }

        // A selector without `sig=1` would return the primary's `signature`
        // under a request that asked for another key: rejected, not ignored.
        const withoutSig = await app.inject({
          method: 'GET',
          url: `${CONFIG_URL}&kid=2`,
          headers: HEADERS,
        });
        expect(withoutSig.statusCode).toBe(422);
        expect(JSON.parse(withoutSig.payload)).toMatchObject({
          status: 'error',
          code: 'validation_failed',
        });
      } finally {
        await app.close();
      }
    });
  });

  it('GET /wrapper/v2/bin/cxx streams the canonical common artifact', async () => {
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
    );
    const r = await app.inject({
      method: 'GET',
      url: '/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx',
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-disposition']).toBe('attachment; filename="cxx"');
    expect(r.headers['x-sha256']).toBe(
      '9fffd05c3633248e9442c56817d5bd9b6861e1ebcb63d856d42774277d5f0a66',
    );
    expect(r.rawPayload.toString('utf8').trim()).toBe('cxx-binary-v1.0.1-common-payload');
    await app.close();
  });

  it('returns 404 for an unknown binary version', async () => {
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
    );
    const r = await app.inject({
      method: 'GET',
      url: '/wrapper/v2/bin/cxx/linux-amd64/v9.9.9/cxx',
    });
    expect(r.statusCode).toBe(404);
    await app.close();
  });

  it('returns 304 with ETag when If-None-Match matches the SHA', async () => {
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
    );
    const sha = 'eaba95cddb7c1c20915d160eac4f2a096293b22f2ced269d5816f9fa82b37c1f';
    const r = await app.inject({
      method: 'GET',
      url: '/wrapper/v2/bin/cxx/linux-amd64/v1.0.0/cxx',
      headers: { 'if-none-match': `"${sha}"` },
    });
    expect(r.statusCode).toBe(304);
    await app.close();
  });

  describe('ETag <-> SHA256 binding', () => {
    function productionApp(host: Host): Promise<FastifyInstance> {
      return buildApp(
        { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
        makeSigner(kp.privateKey),
        host,
        BIN_ROOT,
      );
    }

    it('GET /wrapper/v2/config binds ETag and x-sha256 to the payload digest', async () => {
      const host = fakeHost();
      const app = await productionApp(host);
      try {
        const r = await app.inject({ method: 'GET', url: '/wrapper/v2/config' });
        expect(r.statusCode).toBe(200);
        const body = JSON.parse(r.payload) as {
          payload: Record<string, unknown> & { etag: string };
        };
        expect(body.payload.etag).toMatch(/^[a-f0-9]{64}$/);

        // Pin the digest to the payload itself, not merely to the `etag`
        // field. Without this, any change to what gets hashed still yields a
        // 64-hex value that the header faithfully mirrors, and the binding
        // silently becomes a digest of something that is not this config.
        const { etag: _etag, ...draft } = body.payload;
        expect(body.payload.etag).toBe(
          createHash('sha256').update(canonicalStringify(draft)).digest('hex'),
        );

        expect(r.headers.etag).toBe(`"${body.payload.etag}"`);
        expect(r.headers['x-sha256']).toBe(body.payload.etag);
      } finally {
        await app.close();
      }
    });

    it.each([
      ['/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx', 'codex'],
      ['/wrapper/v2/bin/cxx/linux-amd64/v1.0.0/cxx', 'claude'],
    ])('GET %s binds ETag and x-sha256 to the bytes it serves', async (url, engines) => {
      const host = fakeHost();
      host.engines = engines;
      const app = await productionApp(host);
      try {
        const r = await app.inject({ method: 'GET', url });
        expect(r.statusCode).toBe(200);
        // Hash the raw buffer: the fixtures end in a newline that the
        // recorded size_bytes counts, so a trim here would diverge.
        const sha = createHash('sha256').update(r.rawPayload).digest('hex');
        expect(r.headers['x-sha256']).toBe(sha);
        expect(r.headers.etag).toBe(`"${sha}"`);
        expect(Number(r.headers['content-length'])).toBe(r.rawPayload.length);
        expect(r.headers['cache-control']).toBe('public, max-age=86400, immutable');
      } finally {
        await app.close();
      }
    });

    // cxx 0.9.71–0.9.74 owners reach the exact artifact here after the
    // communicator's 307; it must be byte-identical to the bakery URL, and a
    // version or platform that does not exist must not fall back to another build.
    it('serves the exact bakery artifact under the /wrapper/v2/download alias', async () => {
      const host = fakeHost();
      const app = await productionApp(host);
      try {
        const bin = await app.inject({ method: 'GET', url: '/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx' });
        const alias = await app.inject({ method: 'GET', url: '/wrapper/v2/download/cxx/linux-amd64/v1.0.1/cxx' });
        expect(alias.statusCode).toBe(200);
        expect(alias.rawPayload.equals(bin.rawPayload)).toBe(true);
        expect(alias.headers['x-sha256']).toBe(bin.headers['x-sha256']);
        for (const url of [
          '/wrapper/v2/download/cxx/linux-amd64/v9.9.9/cxx',
          '/wrapper/v2/download/cxx/linux-riscv64/v1.0.1/cxx',
          '/wrapper/v2/download/cxx/linux-amd64/v1.0.1/cdx',
        ])
          expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
      } finally {
        await app.close();
      }
    });

    it('answers a matching If-None-Match with 304, the same ETag and no body', async () => {
      const host = fakeHost();
      const app = await productionApp(host);
      const url = '/wrapper/v2/bin/cxx/linux-amd64/v1.0.0/cxx';
      try {
        const first = await app.inject({ method: 'GET', url });
        expect(first.statusCode).toBe(200);
        const sha = createHash('sha256').update(first.rawPayload).digest('hex');

        const second = await app.inject({
          method: 'GET',
          url,
          headers: { 'if-none-match': `"${sha}"` },
        });
        expect(second.statusCode).toBe(304);
        expect(second.headers.etag).toBe(`"${sha}"`);
        expect(second.payload).toBe('');
      } finally {
        await app.close();
      }
    });

  });

  it('no longer serves the retired shell-wrapper and manifest routes', async () => {
    const host = fakeHost();
    const root = await mkdtemp(join(tmpdir(), 'wrapper-v2-retired-'));
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
      root,
    );
    try {
      for (const url of [
        '/wrapper',
        '/wrapper/download?engine=codex',
        '/wrapper/v2/meta',
        '/wrapper/v2/manifest/codex',
        '/wrapper/v2/download',
        '/wrapper/v2/bin/codex/linux-amd64/v1.0.1/cdx',
      ]) {
        const r = await app.inject({ method: 'GET', url });
        expect(r.statusCode, url).toBe(404);
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects /wrapper/v2/bin with a mismatched binary name', async () => {
    const host = fakeHost();
    const app = await buildApp(
      { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
      makeSigner(kp.privateKey),
      host,
    );
    const r = await app.inject({
      method: 'GET',
      url: '/wrapper/v2/bin/cxx/linux-amd64/v1.0.0/notthebinary',
    });
    expect(r.statusCode).toBe(404);
    await app.close();
  });

  // API-HOST-01: until 2026-11-20 the route passed no settings loader, so
  // the bake used constants and these admin settings never reached a host.
  describe('fleet settings in the signed config', () => {
    async function signedConfig(host: Host, rows: Record<string, string>, engine = 'codex') {
      const app = await buildApp(
        { db: fakeDb(host, rows), env: fakeEnv(), keyring: makeKeyring() },
        makeSigner(kp.privateKey),
        host,
        BIN_ROOT,
      );
      try {
        const r = await app.inject({ method: 'GET', url: `/wrapper/v2/config?engine=${engine}` });
        expect(r.statusCode).toBe(200);
        return (JSON.parse(r.payload) as {
          payload: { engine_options: Record<string, unknown>; wrapper: { auto_update: boolean } };
        }).payload;
      } finally {
        await app.close();
      }
    }

    it('bakes the silent flag, the admin theme and a stored auto-update off', async () => {
      const config = await signedConfig(fakeHost(), { cdx_silent: '1', admin_theme: 'dark-pink', auto_update_enabled: '0' });
      expect(config.engine_options).toMatchObject({ silent: true, admin_theme_hint: 'dark-pink' });
      expect(config.wrapper.auto_update).toBe(false);
    });

    it('keeps auto-update on while the fleet row is unset and lets the host override win', async () => {
      const unset = await signedConfig(fakeHost(), {});
      expect(unset.engine_options).toMatchObject({ silent: false, admin_theme_hint: null });
      expect(unset.wrapper.auto_update).toBe(true);
      const host = { ...fakeHost(), autoUpdateOverride: 1 };
      expect((await signedConfig(host, { auto_update_enabled: '0' })).wrapper.auto_update).toBe(true);
    });

    it('reads each engine its own silent flag', async () => {
      const host = { ...fakeHost(), engines: 'codex,claude' };
      expect((await signedConfig(host, { clx_silent: '1' }, 'claude')).engine_options.silent).toBe(true);
      expect((await signedConfig(host, { clx_silent: '1' }, 'codex')).engine_options.silent).toBe(false);
    });
  });

  // Tracing is global state, so it is confined to this block: enabled in
  // beforeAll, torn down in afterAll. `vitest.config.ts` runs each test file in
  // its own fork, so nothing outside this file can see it either.
  describe('OpenTelemetry spans', () => {
    let exporter: InMemorySpanExporter;

    beforeAll(async () => {
      exporter = new InMemorySpanExporter();
      await initTracing(
        { OTEL_TRACES_ENABLED: true, OTEL_SERVICE_NAME: 'codex-orchestrator-api-test' },
        { exporter },
      );
    });

    afterAll(async () => {
      await shutdownTracing();
    });

    /**
     * Same wiring as `buildApp`, plus the request-id plugin: the
     * point of this block is that the id that plugin assigns reaches the span.
     */
    async function tracedApp(host: Host): Promise<FastifyInstance> {
      const app = Fastify({ logger: false });
      await app.register(envelopePlugin);
      await app.register(requestIdPlugin);
      app.decorateRequest('authHost', undefined);
      app.decorate('requireHost', async (req: FastifyRequest) => {
        req.authHost = host;
      });
      await registerWrapperV2Routes(
        app,
        { db: fakeDb(host), env: fakeEnv(), keyring: makeKeyring() },
        { binRoot: BIN_ROOT, signingService: signingService(makeSigner(kp.privateKey)) },
      );
      return app;
    }

    it('GET /wrapper/v2/config roots a trace that carries the x-request-id', async () => {
      const host = fakeHost();
      const app = await tracedApp(host);
      try {
        const r = await app.inject({
          method: 'GET',
          url: '/wrapper/v2/config',
          headers: { 'x-request-id': 'trace-corr-1' },
        });
        expect(r.statusCode).toBe(200);
        expect(r.headers['x-request-id']).toBe('trace-corr-1');

        const spans = exporter.getFinishedSpans();
        const root = spans.find((s) => s.name === 'GET /wrapper/v2/config');
        expect(root, spans.map((s) => s.name).join(', ')).toBeDefined();
        expect(root!.attributes['http.request_id']).toBe('trace-corr-1');
        expect(root!.attributes['http.route']).toBe('/wrapper/v2/config');
        expect(root!.attributes['wrapper.host_id']).toBe(host.id);
        expect(root!.attributes['wrapper.engine']).toBe('codex');

        // The bakery spans are children of the request span, in one trace.
        const bake = spans.find((s) => s.name === 'wrapper.config.bake');
        expect(bake).toBeDefined();
        expect(bake!.parentSpanContext?.spanId).toBe(root!.spanContext().spanId);
        expect(bake!.spanContext().traceId).toBe(root!.spanContext().traceId);

        // Nothing signature- or credential-shaped rides along.
        const body = JSON.parse(r.payload) as {
          payload: { orchestrator: { api_key: string } };
          signature: { value: string };
        };
        for (const span of spans) {
          const serialized = JSON.stringify(span.attributes);
          expect(serialized).not.toContain(body.payload.orchestrator.api_key);
          expect(serialized).not.toContain(body.signature.value);
        }
      } finally {
        await app.close();
      }
    });
  });
});
