import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { hosts as hostsTable, logs as logsTable, versions as versionsTable } from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { registerWrapperV2Routes } from '../../../src/routes/wrapper-v2/index.js';
import { SUPPORTED_WRAPPER_PLATFORMS } from '../../../src/services/wrapper-bin-registry.js';
import type { WrapperSigner, WrapperSigningKeyService } from '../../../src/services/wrapper-signing-key.js';

/**
 * Replays what released cxx builds really sent while they updated themselves:
 * /cron/check, /wrapper/v2/config and the binary download. The fixtures are
 * recorded from each release's own source by
 * wrappers/cxx/internal/selfupdate/record_exchanges_test.go
 * (TestRecordReleaseUpdateExchanges), never written by hand. Each request goes
 * to the current server with its recorded method, URL, headers and JSON body
 * (the API key, address and offered digest filled in, the length recomputed),
 * and the answer must carry what that release acts on: the update
 * offer, a configuration whose signature verifies over the payload bytes it
 * receives, and the offered build at the offered address.
 */

interface Exchange {
  commands: string[];
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  status: number;
  response_json?: { payload?: Record<string, unknown>; [key: string]: unknown };
}
interface Recording {
  release: string;
  target: string;
  platform: string;
  binary_path: string;
  exchanges: Exchange[];
}

const FIXTURES = resolve(import.meta.dirname, '..', '..', 'fixtures', 'cxx-exchanges');
const BASE = 'https://orchestrator.example';
const API_KEY = 'sk-recorded-exchange-host';
const recordings: Recording[] = await Promise.all(
  (await readdir(FIXTURES))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map(async (name) => JSON.parse(await readFile(join(FIXTURES, name), 'utf8')) as Recording),
);

/** The canonical JSON the server signs: sorted keys, no whitespace. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

function signer(privateKey: KeyObject): WrapperSigner {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { x: string };
  const raw = Buffer.from(jwk.x, 'base64url');
  return {
    kid: '1',
    fingerprint: createHash('sha256').update(raw).digest('hex'),
    publicKey: raw.toString('base64'),
    sign: (payload) => sign(null, typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload), privateKey),
  };
}

function hostRow() {
  return {
    id: 41,
    fqdn: 'recorded.example',
    apiKey: API_KEY,
    apiKeyHash: hashApiKey(API_KEY),
    apiKeyEnc: null,
    status: 'active',
    secure: 1,
    allowRoamingIps: 0,
    reverseDnsMode: null,
    apiCalls: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    engines: 'codex,claude,grok,kimi',
    vip: 0,
    curlInsecure: 0,
    browserosMcpEnabled: 0, browserAccess: 1,
    configVersion: 0,
    wrapperCanary: 0,
    internalRole: null,
    lastRefresh: null,
    authDigest: null,
    ip4: null,
    ip6: null,
    insecureEnabledUntil: null,
    insecureGraceUntil: null,
    insecureWindowMinutes: null,
    lanePreference: null,
    modelOverride: null,
    reasoningEffortOverride: null,
    autoUpdateOverride: null,
    lastCronCheck: null,
    clientVersion: null,
    clientVersionOverride: null,
    wrapperVersion: null,
    agentsDocumentIdOverride: null,
  };
}

describe.each(recordings)('cxx $release updating to $target', (recording) => {
  const payload = Buffer.from(`cxx ${recording.platform} ${recording.target}`);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  let app: FastifyInstance;
  let dataRoot: string;

  beforeAll(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'cxx-recorded-'));
    // The configuration names a release only once every platform has it.
    for (const platform of SUPPORTED_WRAPPER_PLATFORMS) {
      const platformDir = join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', platform);
      const binary = join(platformDir, `v${recording.target}`, 'cxx');
      const body = platform === recording.platform ? payload : Buffer.from(`cxx ${platform} ${recording.target}`);
      await mkdir(dirname(binary), { recursive: true });
      await writeFile(binary, body);
      const [os, arch] = platform.split('-');
      const digest = createHash('sha256').update(body).digest('hex');
      await writeFile(
        join(platformDir, 'manifest.json'),
        JSON.stringify({ engine: 'cxx', os, arch, current: recording.target, builds: [{ version: recording.target, sha256: digest, size_bytes: body.length }] }),
      );
    }
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow()]);
    db.tables.set(versionsTable, [
      { name: 'wrapper_version_codex', version: recording.target },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    db.tables.set(logsTable, []);
    const env = {
      INSTALLATION_ID: 'inst-recorded',
      ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      INSECURE_GRACE_MINUTES: 60,
      STATIC_ROOT: '',
      PUBLIC_BASE_URL: BASE,
      DATA_ROOT: dataRoot,
    } as unknown as Parameters<typeof buildHostApiTestApp>[0]['env'];
    const keyring = Keyring.fromEnv(env as unknown as Parameters<typeof Keyring.fromEnv>[0]);
    app = await buildHostApiTestApp({ db: db as never, env, keyring });
    const signing: WrapperSigningKeyService = { allActive: async () => [signer(privateKey)], available: async () => true };
    await registerWrapperV2Routes(app, { db: db as never, env, keyring }, { signingService: signing });
  });
  afterAll(async () => {
    await app?.close();
    if (dataRoot) await rm(dataRoot, { recursive: true, force: true });
  });

  const fill = (text: string) =>
    text.replaceAll('{{api_key}}', API_KEY).replaceAll('{{base}}', BASE).replaceAll('{{sha256}}', sha256);
  const replay = (exchange: Exchange) => {
    // light-my-request sets the length of the body it sends.
    const headers = Object.fromEntries(
      Object.entries(exchange.headers).filter(([name]) => name !== 'content-length').map(([name, value]) => [name, fill(value)]),
    );
    return app.inject({
      method: exchange.method,
      url: fill(exchange.url),
      headers,
      ...(exchange.body === undefined ? {} : { payload: fill(JSON.stringify(exchange.body)) }),
    });
  };
  const offeredUrl = `${BASE}${recording.binary_path}`;

  it('was recorded against all three update endpoints', () => {
    const paths = new Set(recording.exchanges.map((e) => new URL(e.url, BASE).pathname));
    expect(paths).toEqual(new Set(['/cron/check', '/wrapper/v2/config', recording.binary_path]));
    expect(recording.exchanges.every((e) => e.status === 200)).toBe(true);
  });

  it.each(recording.exchanges.filter((e) => e.url === '/cron/check').map((e) => [e.commands.join(', '), e] as const))(
    '/cron/check from %s offers the release',
    async (_commands, exchange) => {
      const response = await replay(exchange);
      expect(response.statusCode).toBe(200);
      // The wrapper block is what every recorded release decodes and acts on.
      expect(response.json().wrapper).toMatchObject({ action: 'update', target_version: recording.target, sha256, url: offeredUrl });
    },
  );

  it.each(recording.exchanges.filter((e) => e.url.startsWith('/wrapper/v2/config')).map((e) => [e.url, e] as const))(
    '%s answers a configuration the release can verify',
    async (url, exchange) => {
      const engine = new URL(url, BASE).searchParams.get('engine');
      const response = await replay(exchange);
      expect(response.statusCode, response.payload).toBe(200);
      const body = response.json() as { payload: Record<string, unknown>; signature: { value: string } };
      // Same envelope as the release accepted when it was recorded.
      expect(Object.keys(body).sort()).toEqual(expect.arrayContaining(Object.keys(exchange.response_json!).sort()));
      // The release verifies the signature over the payload bytes as received.
      const raw = canonical(body.payload);
      expect(response.payload).toContain(`"payload":${raw}`);
      expect(verify(null, Buffer.from(raw, 'utf8'), publicKey, Buffer.from(body.signature.value, 'base64'))).toBe(true);
      const recorded = exchange.response_json!.payload!;
      expect(body.payload).toMatchObject({
        schema_version: recorded.schema_version,
        engine,
        host: { id: 41, fqdn: 'recorded.example' },
        orchestrator: { base_url: BASE, api_key: API_KEY },
        wrapper: { version: recording.target, binary_sha256: sha256, binary_url: offeredUrl },
      });
    },
  );

  it.each(recording.exchanges.filter((e) => e.url === recording.binary_path).map((e) => [e.headers['user-agent'], e] as const))(
    'the download (%s) returns the offered build',
    async (_agent, exchange) => {
      const response = await replay(exchange);
      expect(response.statusCode).toBe(200);
      expect(createHash('sha256').update(response.rawPayload).digest('hex')).toBe(sha256);
    },
  );
});
