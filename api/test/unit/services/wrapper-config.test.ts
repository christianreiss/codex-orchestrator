import { randomUUID } from 'node:crypto';
import { bindOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { OwnerStateStore, OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  createHash,
  generateKeyPairSync,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const sodium = require('libsodium-wrappers') as typeof import('libsodium-wrappers');

import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import type { Env } from '../../../src/env.js';
import { versions as versionsTable, type Host } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import {
  createWrapperConfigService,
  canonicalStringify,
  semanticConfigVersion,
  WRAPPER_CONFIG_SCHEMA_VERSION,
  WRAPPER_CONFIG_TTL_SECONDS,
  WrapperSigningUnavailableError,
} from '../../../src/services/wrapper-config.js';
import type { WrapperSigner, WrapperSigningKeyService } from '../../../src/services/wrapper-signing-key.js';
import type { ClaudeAutoCompact } from '../../../src/services/claude-auto-compact.js';
import type {
  WrapperBinRegistry,
  BinaryBuild,
  PlatformManifest,
} from '../../../src/services/wrapper-bin-registry.js';

/** Stand-in for a real key fingerprint where the test never inspects it. */
const FAKE_FINGERPRINT = 'f'.repeat(64);

function makeKeyring(): Keyring {
  const raw = sodium.randombytes_buf(32);
  const env = {
    ENCRYPTION_KEYS: `main:${sodium.to_base64(raw, sodium.base64_variants.ORIGINAL)}`,
    ENCRYPTION_ACTIVE_KID: 'main',
  } as unknown as Env;
  return Keyring.fromEnv(env);
}

function fakeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: 7,
    fqdn: 'host01.example.com',
    apiKey: 'sk-codex-fakekey1234',
    apiKeyHash: null,
    apiKeyEnc: null,
    status: 'active',
    secure: 1,
    allowRoamingIps: 0,
    reverseDnsMode: null,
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
    browserosMcpEnabled: 0,
    expiresAt: null,
    vip: 0,
    lanePreference: null,
    modelOverride: 'gpt-6-astra',
    reasoningEffortOverride: 'high',
    autoUpdateOverride: null,
    lastCronCheck: null,
    engines: 'codex',
    claudeClientVersion: null,
    claudeClientVersionOverride: null,
    claudeWrapperVersion: null,
    claudeAuthDigest: null,
    claudeModelOverride: 'claude-3-opus',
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
    configVersion: 4,
    wrapperCanary: 0,
    internalRole: null,
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-15T00:00:00Z',
    ...overrides,
  };
}

function fakeBinaries(): WrapperBinRegistry {
  const build: BinaryBuild = {
    version: '1.0.1',
    sha256: 'a'.repeat(64),
    size_bytes: 100,
  };
  return {
    async manifestForPlatform(): Promise<PlatformManifest | null> {
      return null;
    },
    async currentBuild() {
      return build;
    },
    async resolveCurrentBuild() {
      return { ...build, artifact: 'cxx', path: '/fixtures/cxx' };
    },
    async resolveVersion() {
      return { ...build, artifact: 'cxx', path: '/fixtures/cxx' };
    },
    async latestVersion() {
      return '1.0.1';
    },
    async binaryDescriptor(artifact) {
      return artifact === 'cxx'
        ? { path: '/fixtures/cxx', sha256: build.sha256, size: build.size_bytes }
        : null;
    },
    async openBinary() {
      throw new Error('not implemented');
    },
    invalidate() {},
  };
}

function makeSigningService(...signers: Array<WrapperSigner | null>): WrapperSigningKeyService {
  const active = signers.filter((signer): signer is WrapperSigner => signer !== null);
  return {
    async active() {
      return active[0] ?? null;
    },
    async allActive() {
      return [...active];
    },
    async available() {
      return active.length > 0;
    },
    invalidate() {},
  };
}

// State for the fake DB
interface DbState {
  hosts: Host[];
  agents: Array<{ id: number; sha256: string; updatedAt: string; engine: string; body: string }>;
  agentsState: Array<{
    id: number;
    mode: string;
    activeDocumentId: number | null;
    engine: string;
  }>;
  clientConfigs: Array<{ id: number; sha256: string; updatedAt: string; engine: string }>;
  skills: Array<{
    slug: string;
    sha256: string;
    deletedAt: string | null;
    engine: string | null;
  }>;
  updates: Array<{ table: string; patch: Record<string, unknown> }>;
}

function makeFakeDb(state: DbState): Database {
  function chainFor(rows: unknown[]) {
    let filtered: unknown[] = rows;
    const chain: {
      from: (..._a: unknown[]) => typeof chain;
      where: (..._a: unknown[]) => typeof chain;
      orderBy: (..._a: unknown[]) => typeof chain;
      for: (..._a: unknown[]) => typeof chain;
      limit: (n: number) => Promise<unknown[]>;
    } = {
      from(t: unknown) {
        const table = t as { _: { name?: string } };
        const name = table._?.name ?? '';
        filtered = pickTable(state, name);
        return chain;
      },
      where(predicate: unknown) {
        const pred = predicate as
          | { _: { type?: string; column?: { name?: string }; value?: unknown } }
          | undefined;
        // The fake DB doesn't introspect drizzle expressions; it just trusts
        // the caller (the service) to pass us enough info via context. We
        // approximate: filter by `engine` if predicate references that
        // column.
        if (pred && pred._ && pred._.column?.name === 'engine') {
          filtered = filtered.filter((r) => (r as { engine?: string }).engine === pred._.value);
        }
        return chain;
      },
      orderBy(..._args: unknown[]) {
        return chain;
      },
      for(..._args: unknown[]) {
        return chain;
      },
      async limit(n: number) {
        return filtered.slice(0, n);
      },
    };
    return chain;
  }

  const db = {
    select: () => chainFor([]),
    update: (_table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: async (_pred: unknown) => {
          state.updates.push({ table: 'hosts', patch });
        },
      }),
    }),
    // Fake is single-threaded/in-memory, so a "transaction" is just running
    // the callback against the same fake -- there's no real concurrency to
    // isolate here, only the API shape (tx.select/.update) needs to match.
    transaction: async (cb: (tx: Database) => Promise<unknown>) => cb(db as unknown as Database),
  };
  return db as unknown as Database;
}

function pickTable(state: DbState, _name: string): unknown[] {
  // The drizzle table objects don't expose .name in the fake; we use call
  // site context instead by checking what was set up. Returning all-shapes
  // is fine because each select() chain is followed by a where(engine=…) +
  // limit(1) — the service only consumes the first match.
  // Heuristic: dispatch by which shape was queried. We embed a marker on the
  // table in `chainFor`. Practical compromise: route based on the singular
  // shape — return whichever non-empty set matches the first selectable.
  if (state.agentsState.length) {
    // The service queries agents_document_state first in activeAgentsDocId.
    // After consuming, mark as consumed by shifting.
    // But we want to be able to serve hosts queries too. So we'll just
    // return everything; the service filters by engine.
  }
  return [...state.hosts, ...state.agents, ...state.agentsState, ...state.clientConfigs, ...state.skills];
}

beforeAll(async () => {
  await sodium.ready;
});

describe('wrapper-config', () => {
  it.each([[null, false], ['2.1.283', false], ['2.1.284', true]] as const)('filters Claude 5.5 choices by the observed Claude version %s, never the Codex one', async (version, offered) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = { kid: '1', fingerprint: FAKE_FINGERPRINT, publicKey: 'pk', sign: payload => cryptoSign(null, Buffer.from(payload), privateKey) };
    const host = fakeHost({ clientVersion: '9.9.9', claudeClientVersion: version, claudeModelOverride: 'claude-sonnet-5-5' });
    const svc = createWrapperConfigService({ db: makeFakeDb({ hosts: [host], agents: [], agentsState: [], clientConfigs: [], skills: [], updates: [] }), keyring: makeKeyring(), binaries: fakeBinaries(), signing: makeSigningService(signer), installationId: 'claude-bootstrap' });
    const { payload } = await svc.bakeForHost(host, 'claude', 'https://co.example');
    // Provisioning stays available and keeps the configured selection.
    expect(payload.engine_options.claude_model_override).toBe('claude-sonnet-5-5');
    const catalog = payload.engine_options.model_catalog as { models: { model: string; min_cli_version?: string }[] };
    expect(catalog.models.find(entry => entry.model === 'claude-sonnet-5-5')?.min_cli_version).toBe(offered ? '2.1.284' : undefined);
    expect(catalog.models.some(entry => entry.model === 'claude-sonnet-5')).toBe(true);
  });

  it('bakes the fleet auto-compact choice for Claude only, defaulting to auto and omitting it when unmanaged', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = { kid: '1', fingerprint: FAKE_FINGERPRINT, publicKey: 'pk', sign: payload => cryptoSign(null, Buffer.from(payload), privateKey) };
    const host = fakeHost({ engines: 'codex,claude' } as never);
    const bake = async (choice: ClaudeAutoCompact | undefined, engine: 'claude' | 'codex' = 'claude') => {
      const svc = createWrapperConfigService({
        db: makeFakeDb({ hosts: [host], agents: [], agentsState: [], clientConfigs: [], skills: [], updates: [] }),
        keyring: makeKeyring(), binaries: fakeBinaries(), signing: makeSigningService(signer), installationId: 'claude-compact',
        settings: { silentFlag: async () => false, adminThemeHint: async () => null, autoUpdateDefault: async () => true, wrapperTrack: async () => 'stable', ...(choice ? { claudeAutoCompact: async () => choice } : {}) },
      });
      return (await svc.bakeForHost(host, engine, 'https://co.example')).payload.engine_options as Record<string, unknown>;
    };
    const models = (choice: ClaudeAutoCompact | undefined) => async () =>
      ((await bake(choice)).claude_auto_compact as { modelSettings: Record<string, unknown> }).modelSettings;
    expect((await models(undefined)())['claude-opus-5-5']).toEqual({ autoCompactWindow: 'auto' });
    expect((await models({ mode: 'per_model', models: { 'claude-opus-5-5': 500000 } })())['claude-opus-5-5']).toEqual({ autoCompactWindow: 500000 });
    expect(await bake({ mode: 'unmanaged', models: {} })).not.toHaveProperty('claude_auto_compact');
    expect(await bake({ mode: 'auto', models: {} }, 'codex')).not.toHaveProperty('claude_auto_compact');
  });

  it('asks clx to skip Claude Code\'s account dialog by default, for Claude only, and omits it when off', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = { kid: '1', fingerprint: FAKE_FINGERPRINT, publicKey: 'pk', sign: payload => cryptoSign(null, Buffer.from(payload), privateKey) };
    const host = fakeHost({ engines: 'codex,claude' } as never);
    const bake = async (skip: boolean | undefined, engine: 'claude' | 'codex' = 'claude') => {
      const svc = createWrapperConfigService({
        db: makeFakeDb({ hosts: [host], agents: [], agentsState: [], clientConfigs: [], skills: [], updates: [] }),
        keyring: makeKeyring(), binaries: fakeBinaries(), signing: makeSigningService(signer), installationId: 'claude-account-dialog',
        settings: { silentFlag: async () => false, adminThemeHint: async () => null, autoUpdateDefault: async () => true, wrapperTrack: async () => 'stable', ...(skip === undefined ? {} : { claudeSkipAccountDialog: async () => skip }) },
      });
      return (await svc.bakeForHost(host, engine, 'https://co.example')).payload.engine_options as Record<string, unknown>;
    };
    expect((await bake(undefined)).claude_skip_account_dialog).toBe(true);
    expect((await bake(true)).claude_skip_account_dialog).toBe(true);
    expect(await bake(false)).not.toHaveProperty('claude_skip_account_dialog');
    expect(await bake(true, 'codex')).not.toHaveProperty('claude_skip_account_dialog');
  });

  it('signs a stored retired Claude override as its official successor and keeps custom ids', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = { kid: '1', fingerprint: FAKE_FINGERPRINT, publicKey: 'pk', sign: payload => cryptoSign(null, Buffer.from(payload), privateKey) };
    for (const [stored, signed] of [['claude-sonnet-4-20250514', 'claude-sonnet-5-5'], ['claude-sonnet-5', 'claude-sonnet-5'], ['vendor/claude-3-5-sonnet', 'vendor/claude-3-5-sonnet']] as const) {
      const host = fakeHost({ claudeModelOverride: stored });
      const svc = createWrapperConfigService({ db: makeFakeDb({ hosts: [host], agents: [], agentsState: [], clientConfigs: [], skills: [], updates: [] }), keyring: makeKeyring(), binaries: fakeBinaries(), signing: makeSigningService(signer), installationId: 'claude-legacy' });
      const { payload } = await svc.bakeForHost(host, 'claude', 'https://co.example');
      expect(payload.engine_options.claude_model_override).toBe(signed);
    }
  });

  it('signs a stored retired Kimi K3 or K3 256K override as K3.1 Pro (2026-12-18) and keeps current ids', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = { kid: '1', fingerprint: FAKE_FINGERPRINT, publicKey: 'pk', sign: payload => cryptoSign(null, Buffer.from(payload), privateKey) };
    for (const [stored, signed] of [['k3', 'k3.1-pro'], ['k3-256k', 'k3.1-pro'], ['kimi-for-coding', 'kimi-for-coding']] as const) {
      const host = fakeHost({ engines: 'kimi', kimiModelOverride: stored });
      const svc = createWrapperConfigService({ db: makeFakeDb({ hosts: [host], agents: [], agentsState: [], clientConfigs: [], skills: [], updates: [] }), keyring: makeKeyring(), binaries: fakeBinaries(), signing: makeSigningService(signer), installationId: 'kimi-legacy' });
      const { payload } = await svc.bakeForHost(host, 'kimi', 'https://co.example');
      expect(payload.engine_options.kimi_model_override).toBe(signed);
      expect(payload.engine_options.model_override).toBe(signed);
      const catalog = payload.engine_options.model_catalog as { models: { model: string }[] };
      expect(catalog.models.map(entry => entry.model)).not.toContain('k3');
    }
  });

  it.each([null, '0.158.9', '0.159.0'])('keeps provisioning available while filtering Terra for observed %s', async (version) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = { kid: '1', fingerprint: FAKE_FINGERPRINT, publicKey: 'pk', sign: payload => cryptoSign(null, Buffer.from(payload), privateKey) };
    const host = fakeHost({ clientVersion: version, modelOverride: 'gpt-6.1-terra' });
    const svc = createWrapperConfigService({ db: makeFakeDb({ hosts: [host], agents: [], agentsState: [], clientConfigs: [], skills: [], updates: [] }), keyring: makeKeyring(), binaries: fakeBinaries(), signing: makeSigningService(signer), installationId: 'terra-bootstrap' });
    const { payload } = await svc.bakeForHost(host, 'codex', 'https://co.example');
    expect(payload.engine_options.model_override).toBe('gpt-6.1-terra');
    const catalog = payload.engine_options.model_catalog as { models: { model: string; min_cli_version?: string }[] };
    const terra = catalog.models.find(entry => entry.model === 'gpt-6.1-terra');
    if (version === '0.159.0') expect(terra?.min_cli_version).toBe('0.159.0');
    else expect(terra).toBeUndefined();
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'negotiates strict cache only with capable %s wrappers',
    async (engine) => {
      const { privateKey } = generateKeyPairSync('ed25519');
      const signer: WrapperSigner = {
        kid: '1',
        fingerprint: FAKE_FINGERPRINT,
        publicKey: 'pk',
        sign: (payload) => cryptoSign(null, Buffer.from(payload), privateKey),
      };
      for (const version of ['0.9.121', '0.9.122', '0.9.123', '0.9.128', '2025.11.03', 'dev']) {
        const host = fakeHost({
          engines: 'codex,claude,grok,kimi',
          wrapperVersion: version,
          claudeWrapperVersion: version,
          grokWrapperVersion: version,
          kimiWrapperVersion: version,
        });
        const svc = createWrapperConfigService({
          db: makeFakeDb({
            hosts: [host],
            agents: [],
            agentsState: [],
            clientConfigs: [],
            skills: [],
            updates: [],
          }),
          keyring: makeKeyring(),
          binaries: fakeBinaries(),
          signing: makeSigningService(signer),
          installationId: 'strict-cache',
          communicatorEnabled: true,
          communicatorSyncEnabled: true,
        });
        const { payload } = await svc.bakeForHost(host, engine, 'https://co.example');
        expect(payload.orchestrator.communicator_cache_protocol).toBe(
          version === '0.9.128' ? 3 : ['0.9.122', '0.9.123'].includes(version) ? 2 : 1,
        );
      }
    },
  );
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'signs the independent resident capability for %s only when enabled',
    async (engine) => {
      const { privateKey } = generateKeyPairSync('ed25519');
      const signer: WrapperSigner = {
        kid: '1',
        fingerprint: FAKE_FINGERPRINT,
        publicKey: 'pk',
        sign: (payload) => cryptoSign(null, Buffer.from(payload), privateKey),
      };
      const host = fakeHost({ engines: 'codex,claude,grok,kimi' });
      for (const enabled of [undefined, false, true]) {
        const svc = createWrapperConfigService({
          db: makeFakeDb({
            hosts: [host],
            agents: [],
            agentsState: [],
            clientConfigs: [],
            skills: [],
            updates: [],
          }),
          keyring: makeKeyring(),
          binaries: fakeBinaries(),
          signing: makeSigningService(signer),
          installationId: 'resident-test',
          communicatorRuntimeEnabled: enabled,
        });
        const { payload } = await svc.bakeForHost(host, engine, 'https://co.example');
        expect(payload.orchestrator.communicator_runtime_protocol).toBe(enabled ? 1 : undefined);
        expect(payload.orchestrator.communicator_protocol).toBeUndefined();
        expect(payload.orchestrator.communicator_sync_protocol).toBeUndefined();
      }
    },
  );
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'signs the cache capability for %s with central sync and the update capability on its flag',
    async (engine) => {
      const { privateKey } = generateKeyPairSync('ed25519');
      const signer: WrapperSigner = {
        kid: '1',
        fingerprint: FAKE_FINGERPRINT,
        publicKey: 'pk',
        sign: (payload) => cryptoSign(null, Buffer.from(payload), privateKey),
      };
      const host = fakeHost({ engines: 'codex,claude,grok,kimi' });
      for (const transport of [false, true])
        for (const sync of [false, true])
          for (const flag of [false, true]) {
            const svc = createWrapperConfigService({
              db: makeFakeDb({
                hosts: [host],
                agents: [],
                agentsState: [],
                clientConfigs: [],
                skills: [],
                updates: [],
              }),
              keyring: makeKeyring(),
              binaries: fakeBinaries(),
              signing: makeSigningService(signer),
              installationId: 'cache-test',
              communicatorEnabled: transport,
              communicatorSyncEnabled: sync,
              communicatorUpdateEnabled: flag,
            });
            const { payload } = await svc.bakeForHost(host, engine, 'https://co.example');
            expect(payload.orchestrator.communicator_cache_protocol).toBe(transport && sync ? 1 : undefined);
            expect(payload.orchestrator.communicator_update_protocol).toBe(transport && flag ? 1 : undefined);
          }
    },
  );
  it('gates the signed wrapper block with the staged rollout, like /cron/check', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = {
      kid: '1',
      fingerprint: FAKE_FINGERPRINT,
      publicKey: 'pk',
      sign: (payload) => cryptoSign(null, Buffer.from(payload), privateKey),
    };
    const binaries: WrapperBinRegistry = {
      ...fakeBinaries(),
      async resolveVersion(_engine, _os, _arch, version) {
        return { version, sha256: 'b'.repeat(64), size_bytes: 1, artifact: 'cxx', path: '/fixtures/old' };
      },
    };
    const rollout = {
      id: 'r1',
      target_version: '1.0.1',
      from_version: '1.0.0',
      stages: [{ kind: 'canary' as const }, { kind: 'percent' as const, percent: 100 }],
      stage_index: 0,
      stage_started_at: '2026-10-14T00:00:00Z',
      soak_minutes: 30,
      status: 'active' as const,
      halted_reason: null,
      admitted_host_ids: [7],
      started_at: '2026-10-14T00:00:00Z',
      updated_at: '2026-10-14T00:00:00Z',
      history: [],
    };
    for (const [id, version, sha] of [
      [7, '1.0.1', 'a'.repeat(64)],
      [8, '1.0.0', 'b'.repeat(64)],
    ] as const) {
      const host = fakeHost({ id });
      const svc = createWrapperConfigService({
        db: makeFakeDb({
          hosts: [host],
          agents: [],
          agentsState: [],
          clientConfigs: [],
          skills: [],
          updates: [],
        }),
        keyring: makeKeyring(),
        binaries,
        signing: makeSigningService(signer),
        installationId: 'rollout-test',
        wrapperRollout: async () => rollout,
      });
      const { payload } = await svc.bakeForHost(host, 'codex', 'https://co.example', {
        os: 'linux',
        arch: 'amd64',
      });
      expect(payload.wrapper.version).toBe(version);
      expect(payload.wrapper.binary_sha256).toBe(sha);
    }
  });
  it('throws WrapperSigningUnavailableError when no signer is loaded', async () => {
    const svc = createWrapperConfigService({
      db: makeFakeDb({
        hosts: [],
        agents: [],
        agentsState: [],
        clientConfigs: [],
        skills: [],
        updates: [],
      }),
      keyring: makeKeyring(),
      binaries: fakeBinaries(),
      signing: makeSigningService(null),
      installationId: 'test-install',
    });
    await expect(svc.bakeForHost(fakeHost(), 'codex', 'https://example.com')).rejects.toBeInstanceOf(
      WrapperSigningUnavailableError,
    );
  });

  it('canonicalStringify produces stable ordering across key insertions', () => {
    const a = canonicalStringify({ b: 2, a: 1, z: { nested: 1, alpha: 0 } });
    const b = canonicalStringify({ z: { alpha: 0, nested: 1 }, a: 1, b: 2 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":1,"b":2,"z":{"alpha":0,"nested":1}}');
  });

  it('preserves array order', () => {
    expect(canonicalStringify({ items: [3, 1, 2] })).toBe('{"items":[3,1,2]}');
  });

  it('signs a canonical payload that verifies under the active key', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubKeyObj = publicKey;
    void createPublicKey;

    const signer: WrapperSigner = {
      kid: '7',
      fingerprint: FAKE_FINGERPRINT,
      publicKey: 'pk-b64',
      sign(payload) {
        const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
        const { sign } = require('node:crypto') as typeof import('node:crypto');
        return sign(null, buf, privateKey);
      },
    };

    const initialConfigVersion = 4;
    const dbState: DbState = {
      hosts: [fakeHost({ configVersion: initialConfigVersion })],
      agents: [],
      agentsState: [],
      clientConfigs: [],
      skills: [],
      updates: [],
    };

    const svc = createWrapperConfigService({
      db: makeFakeDb(dbState),
      keyring: makeKeyring(),
      binaries: fakeBinaries(),
      signing: makeSigningService(signer),
      installationId: 'inst-1',
    });

    const result = await svc.bakeForHost(
      fakeHost({ configVersion: initialConfigVersion }),
      'codex',
      'https://api.example.com/',
    );

    // Schema version + structure
    expect(result.payload.schema_version).toBe(WRAPPER_CONFIG_SCHEMA_VERSION);
    expect(result.payload.engine).toBe('codex');
    expect(result.payload.orchestrator.installation_id).toBe('inst-1');
    expect(result.payload.orchestrator.base_url).toBe('https://api.example.com');
    expect(result.payload.host.id).toBe(7);
    expect(result.payload.host.fqdn).toBe('host01.example.com');
    expect(result.payload.engine_options.model_override).toBe('gpt-6-astra');
    expect(result.payload.wrapper.version).toBe('1.0.1');
    expect(result.payload.wrapper.binary_url).toContain('/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx');

    // Signature roundtrip
    const ok = cryptoVerify(
      null,
      Buffer.from(result.canonicalJson, 'utf8'),
      pubKeyObj,
      Buffer.from(result.signature.value, 'base64'),
    );
    expect(ok).toBe(true);
    expect(result.signature.algo).toBe('ed25519');
    expect(result.signature.kid).toBe('7');

    // Etag is sha256 of the canonical payload (without etag in it)
    expect(result.payload.etag).toMatch(/^[a-f0-9]{64}$/);
  });

  it('bakes the decrypted API key instead of the modern stored hash', async () => {
    const keyring = makeKeyring();
    const plaintext = 'sk-codex-decrypted-wrapper-key';
    const signer: WrapperSigner = {
      kid: '1',
      fingerprint: FAKE_FINGERPRINT,
      publicKey: 'pk',
      sign() {
        return Buffer.alloc(64);
      },
    };
    const svc = createWrapperConfigService({
      db: makeFakeDb({
        hosts: [],
        agents: [],
        agentsState: [],
        clientConfigs: [],
        skills: [],
        updates: [],
      }),
      keyring,
      binaries: fakeBinaries(),
      signing: makeSigningService(signer),
      installationId: 'inst-keyring',
    });

    const result = await svc.bakeForHost(
      fakeHost({
        apiKey: 'a'.repeat(64),
        apiKeyHash: 'a'.repeat(64),
        apiKeyEnc: encrypt(plaintext, keyring),
      }),
      'codex',
      'https://api.example.com',
    );

    expect(result.payload.orchestrator.api_key).toBe(plaintext);
  });

  it('honors the requested platform when baking the wrapper block', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = {
      kid: '1',
      fingerprint: FAKE_FINGERPRINT,
      publicKey: 'pk',
      sign(payload) {
        const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
        const { sign } = require('node:crypto') as typeof import('node:crypto');
        return sign(null, buf, privateKey);
      },
    };
    const svc = createWrapperConfigService({
      db: makeFakeDb({
        hosts: [fakeHost()],
        agents: [],
        agentsState: [],
        clientConfigs: [],
        skills: [],
        updates: [],
      }),
      keyring: makeKeyring(),
      binaries: fakeBinaries(),
      signing: makeSigningService(signer),
      installationId: 'inst-mac',
    });
    const result = await svc.bakeForHost(fakeHost(), 'codex', 'https://api.example.com', {
      os: 'darwin',
      arch: 'arm64',
    });
    expect(result.payload.wrapper.binary_url).toContain('/wrapper/v2/bin/cxx/darwin-arm64/v1.0.1/cxx');
    expect(result.payload.engine_options.native_full_access).toBeUndefined();
    const bsd = await svc.bakeForHost(fakeHost(), 'codex', 'https://api.example.com', { os: 'freebsd', arch: 'amd64' });
    expect(bsd.payload.wrapper.binary_url).toContain('/cxx/freebsd-amd64/');
    expect(typeof bsd.payload.engine_options.native_full_access).toBe('boolean');
    expect(bsd.payload.orchestrator.communicator_runtime_protocol).toBeUndefined();
    expect(bsd.payload.rtk?.enabled).toBe(false);
  });

  it('selects claude-shaped engine_options when engine=claude', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = {
      kid: '1',
      fingerprint: FAKE_FINGERPRINT,
      publicKey: 'pk',
      sign(payload) {
        const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
        const { sign } = require('node:crypto') as typeof import('node:crypto');
        return sign(null, buf, privateKey);
      },
    };
    const svc = createWrapperConfigService({
      db: makeFakeDb({
        hosts: [fakeHost()],
        agents: [],
        agentsState: [],
        clientConfigs: [],
        skills: [],
        updates: [],
      }),
      keyring: makeKeyring(),
      binaries: fakeBinaries(),
      signing: makeSigningService(signer),
      installationId: 'inst-2',
    });
    const result = await svc.bakeForHost(fakeHost(), 'claude', 'https://api.example.com');
    expect(result.payload.engine).toBe('claude');
    expect(result.payload.engine_options.claude_model_override).toBe('claude-3-opus');
    expect('model_override' in result.payload.engine_options).toBe(false);
    expect(result.payload.wrapper.binary_url).toContain('/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx');
  });

  it('exposes a bumped flag and increments config_version', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signer: WrapperSigner = {
      kid: '1',
      fingerprint: FAKE_FINGERPRINT,
      publicKey: 'pk',
      sign(p) {
        const buf = typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p);
        const { sign } = require('node:crypto') as typeof import('node:crypto');
        return sign(null, buf, privateKey);
      },
    };
    const host = fakeHost({ configVersion: 11 });
    const dbState: DbState = {
      hosts: [host],
      agents: [],
      agentsState: [],
      clientConfigs: [],
      skills: [],
      updates: [],
    };
    const svc = createWrapperConfigService({
      db: makeFakeDb(dbState),
      keyring: makeKeyring(),
      binaries: fakeBinaries(),
      signing: makeSigningService(signer),
      installationId: 'inst',
    });
    const result = await svc.bakeForHost(host, 'codex', 'https://api.example.com');
    expect(result.bumped).toBe(true);
    expect(result.configVersion).toBe(12);
    expect(dbState.updates.length).toBeGreaterThanOrEqual(1);
  });

  describe('config lifetime', () => {
    function bakeOnce() {
      const host = fakeHost({ configVersion: 4 });
      const svc = createWrapperConfigService({
        db: makeFakeDb({
          hosts: [host],
          agents: [],
          agentsState: [],
          clientConfigs: [],
          skills: [],
          updates: [],
        }),
        keyring: makeKeyring(),
        binaries: fakeBinaries(),
        signing: makeSigningService({
          kid: '1',
          fingerprint: FAKE_FINGERPRINT,
          publicKey: 'pk',
          sign() {
            return Buffer.alloc(64);
          },
        }),
        installationId: 'inst-ttl',
      });
      return svc.bakeForHost(host, 'codex', 'https://api.example.com');
    }

    /**
     * Runs fn with every argument-less `new Date()` advancing the fake clock by
     * driftMs afterwards, so no two clock reads can observe the same instant.
     * `new Date(value)` is left alone: the stamps derive from one read through
     * it, and only a genuine second read of *now* must be detectable.
     */
    async function withDriftOnEveryClockRead<T>(driftMs: number, fn: () => Promise<T>): Promise<T> {
      const RealDate = globalThis.Date;
      globalThis.Date = new Proxy(RealDate, {
        construct(target, args, newTarget) {
          const instance = Reflect.construct(target, args, newTarget);
          if (args.length === 0) vi.setSystemTime(RealDate.now() + driftMs);
          return instance;
        },
      }) as DateConstructor;
      try {
        return await fn();
      } finally {
        globalThis.Date = RealDate;
      }
    }

    it('stamps expires_at exactly one TTL after issued_at, from a single clock read', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-08-03T09:00:00.900Z'));
      try {
        // A drift of more than a second per read: a second read of the clock
        // lands in a different truncated second than the first no matter where
        // in a second the bake starts, so the signed lifetime would not come
        // out as exactly the advertised TTL.
        const result = await withDriftOnEveryClockRead(1500, bakeOnce);

        expect(WRAPPER_CONFIG_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
        expect(Date.parse(result.payload.expires_at!) - Date.parse(result.payload.issued_at)).toBe(
          WRAPPER_CONFIG_TTL_SECONDS * 1000,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('emits expires_at in the second-precision RFC3339 shape the wrapper parses', async () => {
      const signer: WrapperSigner = {
        kid: '1',
        fingerprint: FAKE_FINGERPRINT,
        publicKey: 'pk',
        sign() {
          return Buffer.alloc(64);
        },
      };
      const svc = createWrapperConfigService({
        db: makeFakeDb({
          hosts: [fakeHost()],
          agents: [],
          agentsState: [],
          clientConfigs: [],
          skills: [],
          updates: [],
        }),
        keyring: makeKeyring(),
        binaries: fakeBinaries(),
        signing: makeSigningService(signer),
        installationId: 'inst-ttl-shape',
      });

      const result = await svc.bakeForHost(fakeHost(), 'claude', 'https://api.example.com');

      // Go parses this with time.RFC3339; a millisecond suffix would still
      // parse, but keeping both stamps in one shape is the contract.
      expect(result.payload.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(result.payload.issued_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(Date.parse(result.payload.expires_at!)).toBeGreaterThan(Date.now());
    });
  });

  describe('multi-active signing keys', () => {
    /** A signer backed by a real Ed25519 key, fingerprinted like the service. */
    function realSigner(kid: string, privateKey: KeyObject): WrapperSigner {
      const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { x?: string };
      const raw = Buffer.from(jwk.x!.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      return {
        kid,
        fingerprint: createHash('sha256').update(raw).digest('hex'),
        publicKey: raw.toString('base64'),
        sign(payload) {
          const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
          return cryptoSign(null, buf, privateKey);
        },
      };
    }

    function bake(...signers: WrapperSigner[]) {
      const host = fakeHost({ configVersion: 4 });
      const svc = createWrapperConfigService({
        db: makeFakeDb({
          hosts: [host],
          agents: [],
          agentsState: [],
          clientConfigs: [],
          skills: [],
          updates: [],
        }),
        keyring: makeKeyring(),
        binaries: fakeBinaries(),
        signing: makeSigningService(...signers),
        installationId: 'inst-rotation',
      });
      return svc.bakeForHost(host, 'codex', 'https://api.example.com');
    }

    it('leaves the signed bytes and the primary signature byte-identical', async () => {
      const older = generateKeyPairSync('ed25519');
      const newer = generateKeyPairSync('ed25519');
      const primary = realSigner('3', older.privateKey);
      const secondary = realSigner('9', newer.privateKey);

      // `issued_at`/`expires_at` come from the wall clock, so the two
      // bakes are only comparable with the clock pinned. Ed25519 is
      // deterministic, so identical bytes under one key give an identical
      // signature — that is the compatibility guarantee being asserted.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-08-03T09:00:00Z'));
      try {
        const single = await bake(primary);
        const multi = await bake(primary, secondary);

        expect(multi.canonicalJson).toBe(single.canonicalJson);
        expect(multi.signature).toEqual(single.signature);
        expect(multi.signature.value).toBe(single.signature.value);
        // The served `{payload, signature}` body must keep exactly the three
        // keys deployed wrappers parse — the fingerprint rides beside it.
        expect(Object.keys(multi.signature).sort()).toEqual(['algo', 'kid', 'value']);

        expect(single.signatures).toHaveLength(1);
        expect(multi.signatures).toHaveLength(2);
        expect(multi.signatures.map((sig) => sig.kid)).toEqual(['3', '9']);
        expect(multi.signatures[0]!.value).toBe(single.signature.value);
      } finally {
        vi.useRealTimers();
      }
    });

    it('signs the same canonical bytes with every active key', async () => {
      const older = generateKeyPairSync('ed25519');
      const newer = generateKeyPairSync('ed25519');
      const result = await bake(realSigner('3', older.privateKey), realSigner('9', newer.privateKey));

      const bytes = Buffer.from(result.canonicalJson, 'utf8');
      for (const [signature, pair] of [
        [result.signatures[0]!, older],
        [result.signatures[1]!, newer],
      ] as const) {
        expect(signature.algo).toBe('ed25519');
        expect(
          cryptoVerify(null, bytes, pair.publicKey, Buffer.from(signature.value, 'base64')),
          `signature ${signature.kid}`,
        ).toBe(true);
        const jwk = pair.publicKey.export({ format: 'jwk' }) as { x?: string };
        const raw = Buffer.from(jwk.x!.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        expect(signature.fingerprint).toBe(createHash('sha256').update(raw).digest('hex'));
      }
      // Cross-check: the fingerprints differ, so they identify the keys apart.
      expect(result.signatures[0]!.fingerprint).not.toBe(result.signatures[1]!.fingerprint);
      // A second key must never leak into the signed payload.
      expect('signatures' in result.payload).toBe(false);
    });
  });

  describe('fleet engine switch', () => {
    /**
     * The shared fake ignores `versions`; this wrapper answers every versions
     * read with the given flag rows (by name), so the bake sees a fleet switch
     * and the messaging/portal switches it consults alongside it.
     */
    /** Every string reachable from a drizzle predicate: its bound parameters. */
    function paramStrings(node: unknown, seen = new Set<unknown>(), out = new Set<string>()): Set<string> {
      if (typeof node === 'string') out.add(node);
      if (!node || typeof node !== 'object' || seen.has(node)) return out;
      seen.add(node);
      for (const value of Object.values(node as Record<string, unknown>)) paramStrings(value, seen, out);
      return out;
    }

    function withVersions(base: Database, flags: Record<string, string>): Database {
      const rows = Object.entries(flags).map(([name, version]) => ({ name, version }));
      const versionsQuery = () => {
        const all = Promise.resolve(rows as unknown[]) as Promise<unknown[]> & Record<string, unknown>;
        all.where = (predicate: unknown) => {
          const wanted = paramStrings(predicate);
          const hits = rows.filter((row) => wanted.has(row.name));
          const filtered = Object.assign(Promise.resolve(hits), { limit: async () => hits });
          return filtered;
        };
        return all;
      };
      const select = (base as unknown as { select: (f?: unknown) => { from: (t: unknown) => unknown } })
        .select;
      return {
        ...(base as object),
        select: (fields?: unknown) => {
          const chain = select(fields);
          return {
            ...chain,
            from: (table: unknown) => (table === versionsTable ? versionsQuery() : chain.from(table)),
          };
        },
      } as unknown as Database;
    }

    async function bakeWith(engine: 'codex' | 'claude' | 'grok' | 'kimi', flags: Record<string, string>) {
      const { privateKey } = generateKeyPairSync('ed25519');
      const signer: WrapperSigner = {
        kid: '1',
        fingerprint: FAKE_FINGERPRINT,
        publicKey: 'pk',
        sign: (payload) =>
          cryptoSign(null, Buffer.from(typeof payload === 'string' ? payload : payload), privateKey),
      };
      const host = fakeHost({ engines: 'codex,claude,grok,kimi' });
      const db = withVersions(
        makeFakeDb({
          hosts: [host],
          agents: [],
          agentsState: [],
          clientConfigs: [],
          skills: [],
          updates: [],
        }),
        flags,
      );
      const svc = createWrapperConfigService({
        db,
        keyring: makeKeyring(),
        binaries: fakeBinaries(),
        signing: makeSigningService(signer),
        installationId: 'inst-fleet',
      });
      return (await svc.bakeForHost(host, engine, 'https://api.example.com')).payload;
    }

    const ON = { agent_messaging_enabled: '1', agent_portal_enabled: '1' };

    it.each(['codex', 'claude', 'grok', 'kimi'] as const)('signs %s RTK policy with scoped artifacts and honors host overrides and suspension', async engine => {
      const enabled = await bakeWith(engine, { [`rtk_${engine}`]: 'true' });
      expect(enabled.rtk).toMatchObject({ enabled: true, protocol: 1, version: '1.2.0', adapter_mode: 'instructions' });
      expect(enabled.rtk?.artifacts['linux/amd64']?.url).toBe(`https://api.example.com/wrapper/v2/rtk/v1.2.0/linux-amd64?engine=${engine}`);
      expect(enabled.rtk?.policy_revision).toMatch(/^[a-f0-9]{64}$/);
      const overridden = await bakeWith(engine, { [`rtk_${engine}`]: 'true', [`rtk_${engine}_host_7`]: 'false' });
      expect(overridden.rtk?.enabled).toBe(false);
      const suspended = await bakeWith(engine, { [`rtk_${engine}`]: 'true', [`${engine}_engine_disabled`]: '1' });
      expect(suspended.rtk?.enabled).toBe(false);
    });


    it('still bakes a suspended engine, carrying the switch and no way to run', async () => {
      const payload = await bakeWith('claude', { ...ON, claude_engine_disabled: '1' });
      // Assignment unchanged: the wrapper must not read suspension as removal.
      expect(payload.host.engines_list).toEqual(['codex', 'claude', 'grok', 'kimi']);
      expect(payload.host.fleet_disabled_engines).toEqual(['claude']);
      expect(payload.agent_messaging.enabled).toBe(false);
      expect(payload.agent_messaging.receiver_enabled).toBe(false);
      expect(payload.agent_messaging.capacity_continue_enabled).toBe(false);
      expect(payload.agent_messaging.channel_preview_enabled).toBe(false);
    });

    it('leaves an enabled sibling engine running while another is suspended', async () => {
      const payload = await bakeWith('codex', { ...ON, claude_engine_disabled: '1' });
      expect(payload.host.fleet_disabled_engines).toEqual(['claude']);
      expect(payload.agent_messaging.enabled).toBe(true);
      expect(payload.agent_messaging.receiver_enabled).toBe(true);
      // Codex-only: the same host's Claude config must not carry the grant.
      expect(payload.agent_messaging.capacity_continue_enabled).toBe(true);
    });

    it('omits the field entirely while every engine is on', async () => {
      const payload = await bakeWith('claude', ON);
      expect('fleet_disabled_engines' in payload.host).toBe(false);
      expect(payload.agent_messaging.enabled).toBe(true);
    });
  });
});

describe('owner semantic config identity', () => {
  it('ignores renewal clocks and counters but changes for actual policy or content', () => {
    const base = {
      issued_at: 'one',
      expires_at: 'two',
      config_version: 1,
      etag: 'old',
      host: { secure: true },
      documents: { agents: { id: 1, sha256: 'a' } },
    };
    const version = semanticConfigVersion(base);
    expect(Number.isSafeInteger(version)).toBe(true);
    expect(version).toBeGreaterThan(0);
    expect(
      semanticConfigVersion({
        ...base,
        issued_at: 'later',
        expires_at: 'later expiry',
        config_version: 123,
        etag: 'new',
      }),
    ).toBe(version);
    expect(semanticConfigVersion({ ...base, host: { secure: false } })).not.toBe(version);
    expect(semanticConfigVersion({ ...base, documents: { agents: { id: 1, sha256: 'b' } } })).not.toBe(
      version,
    );
  });
});

describe('owned wrapper bakery', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    '%s signs current RAM metadata without SQL or a config-change write',
    async (engine) => {
      const { privateKey } = generateKeyPairSync('ed25519'),
        signer: WrapperSigner = {
          kid: 'owner',
          fingerprint: FAKE_FINGERPRINT,
          publicKey: 'pk',
          sign: (payload) => cryptoSign(null, Buffer.from(payload), privateKey),
        };
      const host = fakeHost({ engines: 'codex,claude,grok,kimi' }),
        db = makeFakeDb({
          hosts: [host],
          agents: [],
          agentsState: [],
          clientConfigs: [],
          skills: [],
          updates: [],
        });
      const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {})),
        deadlines = new DeadlineQueue((error) => {
          throw error;
        });
      bindOwnerRuntime(db, {
        state,
        deadlines,
        assertOwner() {},
        execute: async () => {
          throw new Error('A config read cannot write owner state');
        },
      });
      const select = vi.spyOn(db, 'select'),
        update = vi.spyOn(db, 'update');
      try {
        const service = createWrapperConfigService({
          db,
          keyring: makeKeyring(),
          binaries: fakeBinaries(),
          signing: makeSigningService(signer),
          installationId: 'owner',
          communicatorEnabled: true,
        });
        const first = await service.bakeForHost(host, engine, 'https://co.example'),
          second = await service.bakeForHost(host, engine, 'https://co.example');
        expect(first.payload.orchestrator.communicator_state_protocol).toBe(1);
        expect(first.bumped).toBe(false);
        expect(second.configVersion).toBe(first.configVersion);
        expect(select).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      } finally {
        deadlines.close();
      }
    },
  );
});
