/**
 * Golden output of the canonical credential store: what every branch of
 * `storeCandidate`, the Grok/Kimi refresh ledger, host rejection reports and
 * refresh-spend promotion return, store, log and publish. Generated once from
 * the code before it was split into `canonical-auth-store/`; a change here is
 * a behaviour change, not a snapshot to refresh.
 *
 * Owner command order and the publishes of `markPayloadFailed` are left out on
 * purpose: they are not part of the end state this file pins.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCanonicalAuthStoreService, type CanonicalAuthStoreService } from '../../../src/services/canonical-auth-store.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';
import * as schema from '../../../src/db/schema.js';
import { decryptOrNull } from '../../../src/security/secret-box.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { Keyring } from '../../../src/security/keyring.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { setOwnedGrokState, setOwnedKimiState } from '../../../src/control-plane/streams/canonical-state.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER } from '../../../src/services/grok-auth.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import type { Database } from '../../../src/db/client.js';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const HOUR = 3600_000;
const DAY = 24 * HOUR;
// A fixed key: fingerprints are keyed digests and must not change between runs.
const keyring = Keyring.fromEnv({ ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' } as unknown as Parameters<typeof Keyring.fromEnv>[0]);

const ok: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };

interface World {
  db: DbFake;
  handle: Database;
  runner: RunnerClient & { verdicts: RunnerVerifyResult[]; during?: () => Promise<void> };
  store: (owner?: number) => CanonicalAuthStoreService;
  events: Array<{ type: string; payload: unknown }>;
  outcomes: Array<{ step: string; outcome: unknown }>;
  step(name: string, run: () => Promise<unknown>): Promise<unknown>;
}

function world(): World {
  const accounts = [
    { id: 1, engine: 'claude' },
    { id: 2, engine: 'codex' },
    { id: 3, engine: 'grok' },
    { id: 4, engine: 'kimi' },
  ].map((row) =>
    storedRow(schema.providerAccounts, { ...row, label: `fixture-${row.engine}`, state: 'enabled', payloadId: null, generation: 0, createdAt: iso(-DAY), updatedAt: iso(-DAY) }),
  );
  const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([
    [schema.providerAccounts, accounts],
    [schema.hosts, [{ id: 7, fqdn: 'upload-7.test', status: 'active', engines: 'codex,claude,grok,kimi' }]],
    [schema.authPayloads, []],
    [schema.authEntries, []],
    [schema.authCanonicalHeads, []],
  ]));
  const handle = db as unknown as Database;
  const runner: World['runner'] = {
    verdicts: [],
    isConfigured: () => true,
    async verify() {
      await runner.during?.();
      return runner.verdicts.shift() ?? ok;
    },
    async verifyClaude() {
      await runner.during?.();
      return runner.verdicts.shift() ?? ok;
    },
    async verifyGrok() {
      return runner.verdicts.shift() ?? ok;
    },
    async verifyKimi() {
      return runner.verdicts.shift() ?? ok;
    },
  };
  const events: World['events'] = [];
  const outcomes: World['outcomes'] = [];
  const unsubscribe = wsPublisher.subscribe((event) => {
    if (event.type.startsWith('auth.') || event.type.startsWith('accounts.')) events.push({ type: event.type, payload: event.payload });
  });
  cleanups.push(unsubscribe);
  const store = (owner?: number) =>
    createCanonicalAuthStoreService({ db: handle, keyring, runnerValidation: createRunnerValidationService({ db: handle, keyring }), runner }, owner);
  return {
    db,
    handle,
    runner,
    store,
    events,
    outcomes,
    async step(name, run) {
      try {
        const result = await run();
        outcomes.push({ step: name, outcome: { result } });
        return result;
      } catch (error) {
        const e = error as { name?: string; message?: string; code?: string; status?: number; statusCode?: number; details?: unknown };
        outcomes.push({ step: name, outcome: { error: { name: e.name, message: e.message, code: e.code, status: e.status ?? e.statusCode, details: e.details } } });
        return undefined;
      }
    },
  };
}

const cleanups: Array<() => void> = [];

function decodeBody(sealed: string): unknown {
  const plain = decryptOrNull(sealed, keyring);
  if (plain === null) return '<undecryptable>';
  try {
    return JSON.parse(plain) as unknown;
  } catch {
    return plain;
  }
}

/** Sorted keys, and every sealed value opened: its nonce differs on every run. */
function stable(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('sbox:')) return decodeBody(value);
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, stable((value as Record<string, unknown>)[key])]));
  }
  return value === undefined ? '<undefined>' : value;
}

function dump(w: World): string {
  const table = (t: unknown) => (w.db.tables.get(t) ?? []) as Record<string, unknown>[];
  const state = {
    outcomes: w.outcomes,
    events: w.events,
    authPayloads: table(schema.authPayloads),
    authEntries: table(schema.authEntries),
    authCanonicalHeads: table(schema.authCanonicalHeads),
    providerAccounts: table(schema.providerAccounts).map((row) => ({ id: row.id, engine: row.engine, payloadId: row.payloadId, generation: row.generation, updatedAt: row.updatedAt })),
    hosts: table(schema.hosts),
    hostAuthDigests: table(schema.hostAuthDigests),
    hostAuthStates: table(schema.hostAuthStates),
    grokAuthRefreshState: table(schema.grokAuthRefreshState),
    kimiAuthRefreshState: table(schema.kimiAuthRefreshState),
    logs: table(schema.logs).map((row) => ({ ...row, details: typeof row.details === 'string' ? JSON.parse(row.details) : row.details })),
  };
  return `${JSON.stringify(stable(state), null, 2)}\n`;
}

const golden = (name: string) => `./__golden__/canonical-auth-store/${name}.json`;

async function check(name: string, scenario: (w: World) => Promise<void>) {
  const w = world();
  await scenario(w);
  await expect(dump(w)).toMatchFileSnapshot(golden(name));
}

// --- credential fixtures -----------------------------------------------------

const claude = (tag: string, lastRefresh: string, extra: Record<string, unknown> = {}) => ({
  last_refresh: lastRefresh,
  claudeAiOauth: {
    accessToken: `sk-ant-oat01-${tag}-access`,
    refreshToken: `${tag}-refresh`,
    expiresAt: NOW + 8 * HOUR,
    refreshTokenExpiresAt: NOW + 30 * DAY,
    ...extra,
  },
});
const codexKey = (tag: string, lastRefresh: string) => ({
  last_refresh: lastRefresh,
  OPENAI_API_KEY: `sk-openai-${tag}-api-key-0123456789`,
  auths: { 'api.openai.com': { token: `sk-openai-${tag}-api-key-0123456789` } },
});
const grok = (tag: string, lifetimeMs = 2 * HOUR, lastRefresh?: string) => ({
  ...(lastRefresh ? { last_refresh: lastRefresh } : {}),
  [GROK_AUTH_SCOPE]: {
    auth_mode: 'oidc', key: `fixture-grok-${tag}-access-token`, refresh_token: `fixture-grok-${tag}-refresh-token`,
    create_time: iso(-1000), expires_at: iso(lifetimeMs),
    oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: 'fixture-user',
  },
});
const kimi = (tag: string, lifetimeMs = 2 * HOUR, lastRefresh = iso(-1000)) => ({
  kimi_code: {
    access_token: `fixture-kimi-${tag}-access-token`, refresh_token: `fixture-kimi-${tag}-refresh-token`,
    expires_at: Math.floor((NOW + lifetimeMs) / 1000), expires_in: 1800, scope: 'kimi-code', token_type: 'Bearer',
  },
  device_id: '0123456789abcdef0123456789abcdef', oauth_host: 'https://auth.kimi.com', base_url: 'https://api.kimi.com/coding/v1',
  last_refresh: lastRefresh,
});

const put = (w: World, input: Partial<Parameters<CanonicalAuthStoreService['storeCandidate']>[0]> & { auth: Record<string, unknown>; engine: 'claude' | 'codex' | 'grok' | 'kimi' }, owner?: number) =>
  w.store(owner).storeCandidate({ sourceHostId: null, requireLastRefresh: false, logAction: 'golden.store', ...input });

const head = async (w: World, engine: 'claude' | 'codex' | 'grok' | 'kimi', accountId?: number) =>
  (await createRunnerValidationService({ db: w.handle, keyring }).resolveCanonicalPayload(engine, accountId))!;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

describe('canonical auth store golden output', () => {
  it('storeCandidate: first heads, current, replay and older uploads', async () => {
    await check('store-arbitration', async (w) => {
      await w.step('codex legacy first head', () => put(w, { engine: 'codex', auth: codexKey('legacy', iso(-HOUR)), requireLastRefresh: true }));
      await w.step('claude first head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-2 * HOUR)) }));
      await w.step('claude same credential again', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-2 * HOUR)) }));
      await w.step('claude newer login', () => put(w, { engine: 'claude', accountId: 1, auth: claude('b', iso(-HOUR)) }));
      await w.step('claude historical replay', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-2 * HOUR)) }));
      await w.step('claude refresh expired with verified head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('c', iso(-30 * 60_000), { refreshTokenExpiresAt: NOW - 1000 }) }));
      await w.step('claude host upload older than head', () => put(w, { engine: 'claude', accountId: 1, sourceHostId: 7, auth: claude('d', iso(-20 * 60_000), { expiresAt: NOW + HOUR, refreshTokenExpiresAt: NOW + DAY }) }));
      await w.step('claude admin upload with older stamp', () => put(w, { engine: 'claude', accountId: 1, sourceKind: 'admin', auth: claude('e', iso(-3 * HOUR)) }));
      await w.step('claude web login with older stamp', () => put(w, { engine: 'claude', accountId: 1, sourceKind: 'web_login', auth: claude('f', iso(-3 * HOUR)) }));
      await w.step('claude different login on the same stamp', async () => put(w, { engine: 'claude', accountId: 1, sourceKind: 'admin', auth: claude('g', (await head(w, 'claude', 1)).lastRefresh) }));
      await w.step('claude expired access with verified head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('h', iso(-10 * 60_000), { expiresAt: NOW - 1000 }) }));
      await w.step('claude host upload newer than head', () => put(w, { engine: 'claude', accountId: 1, sourceHostId: 7, baseCanonicalGeneration: 1, auth: claude('i', iso(-5 * 60_000), { expiresAt: NOW + 9 * HOUR, refreshTokenExpiresAt: NOW + 31 * DAY }) }));
    });
  });

  it('storeCandidate: refusals without a head or a runner', async () => {
    await check('store-refusals', async (w) => {
      await w.step('missing last_refresh', () => put(w, { engine: 'claude', accountId: 1, requireLastRefresh: true, auth: { claudeAiOauth: claude('a', iso(0)).claudeAiOauth } }));
      await w.step('future last_refresh', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(DAY)) }));
      await w.step('no usable token', () => put(w, { engine: 'claude', accountId: 1, auth: { last_refresh: iso(-HOUR) } }));
      await w.step('refresh expired without head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR), { refreshTokenExpiresAt: NOW - 1000 }) }));
      await w.step('expired access without head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR), { expiresAt: NOW - 1000 }) }));
      w.runner.isConfigured = () => false;
      await w.step('runner not configured', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      w.runner.isConfigured = () => true;
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: true, reason: 'invalid_grant' });
      await w.step('runner rejects definitively', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: false, reason: 'probe timed out' });
      await w.step('runner inconclusive', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: false, definitive: false });
      await w.step('runner unreachable', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      w.runner.verdicts.push({ ok: true, status: 'ok', reachable: true, definitive: true, auth_readback: 'error', auth_readback_error: 'file vanished' });
      await w.step('runner readback error', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      w.runner.verdicts.push({ ok: true, status: 'ok', reachable: true, definitive: true, updated_auth: { last_refresh: iso(-HOUR), claudeAiOauth: { accessToken: 'sk-ant-oat01-lost-refresh' } } });
      await w.step('runner returns unusable credentials', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      await w.step('first head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
      await w.step('runner verdict for another digest', () => put(w, { engine: 'claude', accountId: 1, auth: claude('z', iso(-HOUR / 2)), runnerVerified: true, sourceKind: 'runner', expectedCanonicalDigest: 'not-the-head' }));
      const row = await head(w, 'claude', 1);
      await w.step('fail the head', () => w.store().failRefreshSpendHead({ engine: 'claude', accountId: 1, digest: row.sha256, reason: 'golden failure' }));
      w.runner.isConfigured = () => false;
      await w.step('failed head without runner', () => put(w, { engine: 'claude', accountId: 1, auth: claude('b', iso(-HOUR / 2)) }));
      w.runner.isConfigured = () => true;
      await w.step('failed head repaired by the same credential', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-HOUR)) }));
    });
  });

  it('storeCandidate: runner rotations', async () => {
    await check('store-runner-rotation', async (w) => {
      await w.step('first head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-2 * HOUR)) }));
      w.runner.verdicts.push({ ok: true, status: 'ok', reachable: true, definitive: true, auth_readback: 'updated', updated_auth: claude('a-rotated', iso(-HOUR)) });
      await w.step('runner rotates and verifies', () => put(w, { engine: 'claude', accountId: 1, auth: claude('b', iso(-HOUR - 1000)) }));
      w.runner.verdicts.push({ ok: true, status: 'ok', reachable: true, definitive: true, auth_readback: 'updated', updated_auth: { claudeAiOauth: claude('c-rotated', iso(0)).claudeAiOauth } });
      await w.step('runner rotation without last_refresh', () => put(w, { engine: 'claude', accountId: 1, auth: claude('c', iso(-30 * 60_000)) }));
      const current = await head(w, 'claude', 1);
      const currentAuth = createRunnerValidationService({ db: w.handle, keyring }).validateCanonicalPayload(current)!.auth as ReturnType<typeof claude>;
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: false, reason: 'probe timed out', auth_readback: 'updated', updated_auth: claude('d-rotated', iso(-10 * 60_000), { refreshToken: currentAuth.claudeAiOauth.refreshToken }) });
      await w.step('runner rotates then is inconclusive', () => put(w, { engine: 'claude', accountId: 1, auth: { ...currentAuth, last_refresh: iso(-15 * 60_000), claudeAiOauth: { ...currentAuth.claudeAiOauth, accessToken: 'sk-ant-oat01-d-access' } } }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: true, reason: 'revoked', auth_readback: 'updated', updated_auth: claude('e-rotated', iso(-5 * 60_000)) });
      await w.step('runner rotates then rejects', () => put(w, { engine: 'claude', accountId: 1, auth: claude('e', iso(-6 * 60_000)) }));
      await w.step('verified upload repairs the failed head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('f', iso(-4 * 60_000)) }));
    });
  });

  it('storeCandidate: head moves while the runner is checking', async () => {
    await check('store-final-cas', async (w) => {
      await w.step('first head', () => put(w, { engine: 'codex', accountId: 2, auth: codexKey('a', iso(-2 * HOUR)) }));
      let fired = false;
      w.runner.during = async () => {
        if (fired) return;
        fired = true;
        const before = await head(w, 'codex', 2);
        await moveHead(w, before);
      };
      await w.step('older candidate loses the final check', () => put(w, { engine: 'codex', accountId: 2, auth: codexKey('b', iso(-HOUR - 30 * 60_000)) }));
      w.runner.during = undefined;
    });
  });

  it('storeCandidate: an unbound legacy store keeps its own lineage', async () => {
    await check('store-legacy-lineage', async (w) => {
      await w.step('claude legacy head', () => put(w, { engine: 'claude', auth: claude('a', iso(-HOUR)) }));
      await w.step('claude legacy host upload', () => put(w, { engine: 'claude', sourceHostId: 7, auth: claude('b', iso(-30 * 60_000)) }));
      await w.step('claude legacy pending readback', async () => put(w, { engine: 'claude', auth: claude('c', iso(-20 * 60_000)), runnerPending: true, sourceKind: 'runner', expectedCanonicalDigest: (await head(w, 'claude')).sha256 }));
    });
  });

  for (const engine of ['grok', 'kimi'] as const) {
    const accountId = engine === 'grok' ? 3 : 4;
    const login = engine === 'grok' ? (tag: string, last?: string) => grok(tag, 2 * HOUR, last) : (tag: string, last?: string) => kimi(tag, 2 * HOUR, last ?? iso(-1000));
    const setState = engine === 'grok' ? setOwnedGrokState : setOwnedKimiState;

    it(`${engine}: owned logins, fencing and the refresh ledger`, async () => {
      await check(`${engine}-owned`, async (w) => {
        await w.step('first login', () => put(w, { engine, accountId, auth: login('a') }));
        await w.step('ledger after the first login', async () => structuredClone(w.db.tables.get(engine === 'grok' ? schema.grokAuthRefreshState : schema.kimiAuthRefreshState) ?? []));
        await w.step('foreign owner', () => put(w, { engine, accountId, auth: login('b') }, 99));
        await w.step('host upload on an old generation', () => put(w, { engine, accountId, sourceHostId: 7, baseCanonicalGeneration: 0, auth: login('b') }));
        await setState(w.handle, accountId, { state: 'login_required', errorCode: 'invalid_grant', updatedAt: iso(0) });
        await w.step('fenced refresh token again', () => put(w, { engine, accountId, auth: login('a') }));
        await w.step('distinct login with an older stamp', () => put(w, { engine, accountId, auth: login('c', iso(-DAY)) }));
        const base = await head(w, engine, accountId);
        const owner = w.store(accountId);
        await w.step('refresh candidate from a foreign owner', () => (engine === 'grok' ? w.store(99).recordGrokRefreshCandidate(login('d'), base) : w.store(99).recordKimiRefreshCandidate(login('d'), base)));
        await w.step('refresh candidate on a stale base', () => (engine === 'grok' ? owner.recordGrokRefreshCandidate(login('d'), { ...base, generation: 0 }) : owner.recordKimiRefreshCandidate(login('d'), { ...base, generation: 0 })));
        const candidate = (await w.step('refresh candidate', () => (engine === 'grok' ? owner.recordGrokRefreshCandidate(login('d', iso(-500)), base) : owner.recordKimiRefreshCandidate(login('d', iso(-500)), base)))) as { id: number };
        await w.step('promote from a foreign owner', () => (engine === 'grok' ? w.store(99).promoteGrokRefreshCandidate(candidate.id, base) : w.store(99).promoteKimiRefreshCandidate(candidate.id, base)));
        await w.step('promote', () => (engine === 'grok' ? owner.promoteGrokRefreshCandidate(candidate.id, base) : owner.promoteKimiRefreshCandidate(candidate.id, base)));
        await w.step('promote again on the old base', () => (engine === 'grok' ? owner.promoteGrokRefreshCandidate(candidate.id, base) : owner.promoteKimiRefreshCandidate(candidate.id, base)));
      });
    });
  }

  it('host login rejections', async () => {
    await check('host-login-rejection', async (w) => {
      const report = (digest: string, extra: Record<string, unknown> = {}) =>
        w.store().recordHostLoginRejection({ engine: 'claude', hostId: 7, hostFqdn: 'upload-7.test', digest, lastRefresh: iso(-HOUR), ...extra } as never);
      await w.step('codex report', () => w.store().recordHostLoginRejection({ engine: 'codex', hostId: 7, hostFqdn: 'upload-7.test', digest: 'x', lastRefresh: iso(0) } as never));
      await w.step('unknown digest', () => report('unknown'));
      await w.step('live head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-2 * HOUR), { accountUuid: 'uuid-a' }) }));
      await w.step('head not due for refresh', async () => report((await head(w, 'claude', 1)).sha256));
      await w.step('due head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('b', iso(-HOUR), { expiresAt: NOW + 60_000, accountUuid: 'uuid-a' }), runnerVerified: true, sourceKind: 'runner', expectedCanonicalDigest: undefined }));
      const due = await head(w, 'claude', 1);
      await w.step('older digest of the account', async () => report(((w.db.tables.get(schema.authPayloads) ?? []) as Array<{ id: number; sha256: string }>).find((row) => row.id !== due.id)!.sha256));
      await w.step('another Claude account', () => report(due.sha256, { accountUuid: 'uuid-other' }));
      await w.step('applied', () => report(due.sha256, { accountUuid: 'uuid-a' }));
      await w.step('already failed', () => report(due.sha256));
    });
  });

  it('ensureServedVerification: the launch gate', async () => {
    await check('served-verification', async (w) => {
      const serve = async (
        engine: 'claude' | 'codex' | 'grok' | 'kimi',
        accountId: number | undefined,
        extra: Partial<Parameters<CanonicalAuthStoreService['ensureServedVerification']>[0]> = {},
      ) => {
        const row = extra.row ?? (await head(w, engine, accountId));
        const valid = createRunnerValidationService({ db: w.handle, keyring }).validateCanonicalPayload(row as Awaited<ReturnType<typeof head>>)!;
        return w.store().ensureServedVerification({ engine, hostId: 7, row, auth: valid.auth, digest: valid.digest, lastRefresh: valid.last_refresh, ttlSeconds: 3600, accountId, ...extra });
      };
      const payloads = () => (w.db.tables.get(schema.authPayloads) ?? []) as unknown as Array<Awaited<ReturnType<typeof head>>>;
      const rotated = (tag: string, last: string) => ({ ok: true, status: 'ok', reachable: true, definitive: true, auth_readback: 'updated', updated_auth: claude(tag, last) }) as RunnerVerifyResult;

      await w.step('first head', () => put(w, { engine: 'claude', accountId: 1, auth: claude('a', iso(-2 * HOUR)) }));
      w.runner.isConfigured = () => false;
      await w.step('no runner', () => serve('claude', 1, { forceLive: true }));
      w.runner.isConfigured = () => true;
      await w.step('verified within the ttl', () => serve('claude', 1));
      await w.step('forced live, verified', () => serve('claude', 1, { forceLive: true }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: false, definitive: false });
      await w.step('forced live, runner unreachable', () => serve('claude', 1, { forceLive: true }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: false, reason: 'probe timed out' });
      await w.step('forced live, inconclusive', () => serve('claude', 1, { forceLive: true }));
      w.runner.verdicts.push(rotated('a-rotated', iso(-HOUR)));
      await w.step('forced live, rotated and verified', () => serve('claude', 1, { forceLive: true }));
      await w.step('reissue a verified head', () => serve('claude', 1, { forceLive: true, reissueCanonical: true }));
      const before = await head(w, 'claude', 1);
      await w.step('newer head', () => put(w, { engine: 'claude', accountId: 1, sourceKind: 'admin', auth: claude('b', iso(0)) }));
      await w.step('stale row after the head moved', () => serve('claude', 1, { row: before, forceLive: true }));
      await w.step('two launches at once', () =>
        Promise.all([serve('claude', 1, { forceLive: true }), serve('claude', 1, { forceLive: true })]),
      );
      w.runner.verdicts.push({ ok: true, status: 'ok', reachable: true, definitive: true, auth_readback: 'error', auth_readback_error: 'file vanished' });
      await w.step('forced live, readback error', () => serve('claude', 1, { forceLive: true }));
      await w.step('failed within the ttl', () => serve('claude', 1));
      await w.step('repair', () => put(w, { engine: 'claude', accountId: 1, auth: claude('c', iso(-20 * 60_000)) }));
      w.runner.verdicts.push({ ok: true, status: 'ok', reachable: true, definitive: true, updated_auth: { last_refresh: iso(-HOUR), claudeAiOauth: { accessToken: 'sk-ant-oat01-lost-refresh' } } });
      await w.step('forced live, unusable rotation', () => serve('claude', 1, { forceLive: true }));
      await w.step('repair again', () => put(w, { engine: 'claude', accountId: 1, auth: claude('d', iso(-15 * 60_000)) }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: false, reason: 'probe timed out', auth_readback: 'updated', updated_auth: { claudeAiOauth: claude('d-rotated', iso(0)).claudeAiOauth } });
      await w.step('forced live, rotated then inconclusive', () => serve('claude', 1, { forceLive: true }));
      const quarantined = payloads().find((row) => row.verificationState === 'pending');
      await w.step('retry the quarantined rotation', () => (quarantined ? serve('claude', 1, { row: quarantined, forceLive: true }) : Promise.resolve('no quarantine')));
      await w.step('repair once more', () => put(w, { engine: 'claude', accountId: 1, auth: claude('e', iso(-5 * 60_000)) }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: true, reason: 'invalid_grant' });
      await w.step('forced live, definitive rejection', () => serve('claude', 1, { forceLive: true }));
      await w.step('repair for expiry', () => put(w, { engine: 'claude', accountId: 1, auth: claude('f', iso(-4 * 60_000)) }));
      vi.setSystemTime(NOW + 9 * HOUR);
      try {
        await w.step('expired access is not probed', () => serve('claude', 1, { forceLive: true }));
      } finally {
        vi.setSystemTime(NOW);
      }

      await w.step('codex legacy head', () => put(w, { engine: 'codex', auth: codexKey('legacy', iso(-HOUR)) }));
      await w.step('codex legacy, forced live', () => serve('codex', undefined, { forceLive: true }));
      await w.step('grok first login', () => put(w, { engine: 'grok', accountId: 3, auth: grok('a') }));
      await w.step('grok, forced live', () => serve('grok', 3, { forceLive: true }));
      await w.step('kimi first login', () => put(w, { engine: 'kimi', accountId: 4, auth: kimi('a') }));
      w.runner.verdicts.push({ ok: false, status: 'fail', reachable: true, definitive: true, reason: 'invalid_grant' });
      await w.step('kimi, forced live rejection', () => serve('kimi', 4, { forceLive: true }));
    });
  });

  it('refresh spend promotion and failure', async () => {
    await check('refresh-spend', async (w) => {
      await w.step('first head', () => put(w, { engine: 'codex', accountId: 2, auth: codexKey('a', iso(-2 * HOUR)) }));
      const base = await head(w, 'codex', 2);
      await w.step('pending runner refresh', () => put(w, { engine: 'codex', accountId: 2, auth: codexKey('b', iso(-HOUR)), runnerPending: true, sourceKind: 'runner', expectedCanonicalDigest: base.sha256 }));
      const pending = ((w.db.tables.get(schema.authPayloads) ?? []) as Array<{ id: number; verificationState: string }>).find((row) => row.verificationState === 'pending')!;
      await w.step('grok is refused', () => w.store().promoteRefreshSpendCandidate(pending.id, { ...base, engine: 'grok' }));
      await w.step('stale base', () => w.store().promoteRefreshSpendCandidate(pending.id, { ...base, id: 999 }));
      await w.step('promote', () => w.store().promoteRefreshSpendCandidate(pending.id, base));
      const promoted = await head(w, 'codex', 2);
      await w.step('fail with a stale digest', () => w.store().failRefreshSpendHead({ engine: 'codex', accountId: 2, digest: base.sha256, reason: 'golden' }));
      await w.step('fail the head', () => w.store().failRefreshSpendHead({ engine: 'codex', accountId: 2, digest: promoted.sha256, reason: 'x'.repeat(600) }));
      await w.step('fail it again', () => w.store().failRefreshSpendHead({ engine: 'codex', accountId: 2, digest: promoted.sha256, reason: 'golden' }));
    });
  });
});

/**
 * A concurrent writer moves the account head while the outer store waits for
 * its runner. The store's own entry points would wait on the lock the outer
 * call holds, so the head is written through the owner directly.
 */
async function moveHead(w: World, before: Awaited<ReturnType<typeof head>>) {
  const { canonicalTransaction, insertCanonicalPayload } = await import('../../../src/control-plane/streams/canonical-state.js');
  const { encrypt } = await import('../../../src/security/secret-box.js');
  const { credentialMetadata, inspectCredential } = await import('../../../src/services/auth-generation.js');
  const validation = createRunnerValidationService({ db: w.handle, keyring });
  const auth = { ...codexKey('concurrent', iso(-HOUR)) };
  const entries = validation.normalizeAuthEntries(validation.ensureAuthsFallback(auth, 'codex'), 'codex');
  const canonical = validation.canonicalizeAuthPayload(validation.ensureAuthsFallback(auth, 'codex'), entries, iso(-HOUR).replace('Z', '000000Z'), 'codex');
  const encoded = JSON.stringify(canonical);
  let id = 0;
  await canonicalTransaction(w.handle, 'golden.concurrent', async (tx) => {
    id = await insertCanonicalPayload(tx, {
      lastRefresh: String(canonical.last_refresh), sha256: validation.calculateDigest(encoded), sourceHostId: null, createdAt: iso(0),
      body: encrypt(encoded, keyring), verificationState: 'pending', engine: 'codex', accountId: 2, generation: (before.generation ?? 0) + 1,
      sourceKind: 'runner', parentPayloadId: before.id, ...credentialMetadata(inspectCredential(canonical, 'codex')!, keyring.active()),
    }, keyring);
  });
  const { changeRow } = await import('../../helpers/owner-rows.js');
  await changeRow(w.handle, 'providerAccounts', 2, { payloadId: id, generation: (before.generation ?? 0) + 1 });
  await changeRow(w.handle, 'authPayloads', id, { verificationState: 'verified' });
}
