/**
 * API-AUTH-02: the accountless canonical head is a compatibility pointer for
 * pre-account wrappers. It stays on the account that created it and resolves
 * to null once that account is paused, while leases keep serving the other
 * enabled accounts. The Dashboard runner badge, "Run verification" and setup
 * status must describe that pool, not the pointer. The scenarios run the real
 * runner validation over the database fake; only the runner verdict is faked.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authCanonicalHeads, authPayloads, providerAccounts } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import type { Env } from '../../../src/env.js';
import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import {
  createRunnerValidationService,
  enabledProviderAccountIds,
  resolvePooledCanonicalPayload,
  type CanonicalPayloadRow,
} from '../../../src/services/runner-validation.js';
import { SetupStatusService } from '../../../src/services/setup-status.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { fakeAuthStore, makeRunnerProxy, readyRunnerEnv } from '../../helpers/runner-proxy-factory.js';
import { createAccountLabelReader } from '../../../src/services/runner-proxy.js';
import { sha256Hex } from '../../../src/security/hash.js';

const keyring = Keyring.fromEnv({ ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' } as never);

function payload(id: number, accountId: number, state: 'verified' | 'failed', stamp: string) {
  const token = `valid-account-${accountId}-token-123`;
  const body = JSON.stringify({
    last_refresh: stamp,
    auths: { 'api.openai.com': { token, token_type: 'bearer' } },
    auth_mode: 'apikey',
    OPENAI_API_KEY: token,
  });
  return {
    id,
    accountId,
    engine: 'codex',
    lastRefresh: stamp,
    sha256: sha256Hex(body),
    body: encrypt(body, keyring),
    sourceHostId: null,
    createdAt: stamp,
    verificationState: state,
    verificationCheckedAt: stamp,
    verificationReason: state === 'failed' ? 'expired' : null,
    generation: id,
  };
}

function account(id: number, state: 'enabled' | 'paused') {
  return { id, engine: 'codex', label: `ChatGPT ${id}`, state, payloadId: id, mergedIntoAccountId: null, generation: id, createdAt: '2026-11-01T08:00:00Z', updatedAt: '2026-11-01T08:00:00Z' };
}

/** Account 1 created the head; account 2 joined later. */
function pool(first: { state: 'enabled' | 'paused'; verification: 'verified' | 'failed' }, second = true): DbFake {
  return createDbFake(
    new Map<unknown, Record<string, unknown>[]>([
      [providerAccounts, [account(1, first.state), ...(second ? [account(2, 'enabled')] : [])]],
      [
        authPayloads,
        [
          payload(1, 1, first.verification, '2026-11-01T08:00:00Z'),
          ...(second ? [payload(2, 2, 'verified', '2026-11-02T08:00:00Z')] : []),
        ],
      ],
      [authCanonicalHeads, [{ engine: 'codex', payloadId: 1, generation: 1, updatedAt: '2026-11-01T08:00:00Z' }]],
    ]),
  );
}

const OK_TELEMETRY = {
  runner_state: 'ok',
  runner_last_check: '2026-11-02T09:00:00Z',
  runner_last_ok: '2026-11-02T09:00:00Z',
};

function runner(db: DbFake | Database, onVerify?: (input: unknown) => void, telemetry: Record<string, string> = OK_TELEMETRY) {
  const database = db as unknown as Database;
  return makeRunnerProxy(readyRunnerEnv(), {
    runnerValidation: createRunnerValidationService({ db: database, keyring }),
    authStore: fakeAuthStore({}, onVerify),
    poolAccountIds: (engine) => enabledProviderAccountIds(database, engine),
    accountLabel: createAccountLabelReader(database),
    readTelemetry: async () => new Map(Object.entries(telemetry)),
  });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runner-pool-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function setupStatus(db: DbFake | Database) {
  const env = { MIGRATIONS_DIR: dir, DATA_ROOT: dir, PUBLIC_BASE_URL: 'https://o.example' } as Env;
  return new SetupStatusService(db as unknown as Database, env, keyring).status();
}

async function setupCodexAuth(db: DbFake | Database): Promise<boolean> {
  return (await setupStatus(db)).canonical_auth.codex;
}

describe('admin auth surfaces describe the account pool (API-AUTH-02)', () => {
  it('verifies and reports the healthy account after the head account is paused', async () => {
    const db = pool({ state: 'paused', verification: 'verified' });
    const verified: Array<{ row: { id: number } }> = [];
    const proxy = runner(db, (input) => verified.push(input as { row: { id: number } }));

    const result = await proxy.run({}, 'codex');
    expect(result).toMatchObject({ status: 'ok', payload_id: 2 });
    expect(verified.map((input) => input.row.id)).toEqual([2]);
    expect((await proxy.status()).engines?.codex).toMatchObject({ state: 'ok', last_ok: '2026-11-02T09:00:00Z' });
    expect(await setupCodexAuth(db)).toBe(true);
  });

  it('looks past a failed head on an enabled account to a verified one', async () => {
    const db = pool({ state: 'enabled', verification: 'failed' });
    const verified: Array<{ row: { id: number } }> = [];

    expect(await runner(db, (input) => verified.push(input as { row: { id: number } })).run({}, 'codex')).toMatchObject({
      payload_id: 2,
    });
    expect(verified.map((input) => input.row.id)).toEqual([2]);
    expect(await setupCodexAuth(db)).toBe(true);
  });

  // A removed account keeps its payload rows with the body cleared
  // (drainOwnedProviders); the head still points at one.
  it('reads past a removed head account', async () => {
    const removed = { ...payload(1, 1, 'failed', '2026-11-01T08:00:00Z'), body: null, verificationReason: 'account removed' };
    const seed = {
      providerAccounts: [
        { ...account(1, 'enabled'), state: 'removed', payloadId: null, generation: 1, createdAt: '2026-11-01T08:00:00Z', updatedAt: '2026-11-03T08:00:00Z' },
        { ...account(2, 'enabled'), generation: 2, createdAt: '2026-11-02T08:00:00Z', updatedAt: '2026-11-02T08:00:00Z' },
      ],
      authPayloads: [removed, payload(2, 2, 'verified', '2026-11-02T08:00:00Z')],
      authCanonicalHeads: [{ engine: 'codex', payloadId: 1, generation: 1, updatedAt: '2026-11-01T08:00:00Z' }],
    };
    const { db } = memoryOwner(seed);
    const verified: Array<{ row: { id: number } }> = [];
    expect(await runner(db, (input) => verified.push(input as { row: { id: number } })).run({}, 'codex')).toMatchObject({
      status: 'ok',
      payload_id: 2,
    });
    expect(verified.map((input) => input.row.id)).toEqual([2]);
    expect(await setupCodexAuth(db)).toBe(true);
  });

  it('reports no usable auth when the only verified credential belongs to a paused account', async () => {
    const db = pool({ state: 'paused', verification: 'verified' }, false);

    expect(await runner(db).run({}, 'codex')).toMatchObject({ status: 'fail', probed: false });
    expect((await runner(db).status()).engines?.codex).toMatchObject({ state: 'idle' });
    expect(await setupCodexAuth(db)).toBe(false);
  });
});

/**
 * OVERVIEW-05. The worker probes the primary head and writes the engine's
 * telemetry from it; the Overview's credential check must still describe the
 * engine's serving credentials.
 */
describe('credential check verdict over the account pool (OVERVIEW-05)', () => {
  const FAIL_TELEMETRY = {
    runner_state: 'fail',
    runner_last_check: '2026-11-03T09:00:00Z',
    runner_last_fail: '2026-11-03T09:00:00Z',
    runner_last_ok: '2026-10-30T09:00:00Z',
  };

  // Case A: every credential of the engine failed. The worst state must not read as "Not checked yet".
  it('case A: reports an engine whose every credential failed as fail, naming the account and reason', async () => {
    const db = pool({ state: 'enabled', verification: 'failed' }, false);
    const status = await runner(db, undefined, FAIL_TELEMETRY).status();
    expect(status.engines?.codex).toMatchObject({
      state: 'fail',
      last_fail: '2026-11-01T08:00:00Z',
      last_check: '2026-11-01T08:00:00Z',
      last_error: 'Codex credential of ChatGPT 1 failed its check: expired',
    });
    expect(status.state).toBe('fail');
    // SETUP-06: the setup step says the credential failed, not that none was added.
    expect((await setupStatus(db)).credentials.codex).toBe('failed');
  });

  // Case B: the head failed, another enabled account is verified and serving.
  it('case B: reports the engine ok from the serving account and hides the head failure', async () => {
    const db = pool({ state: 'enabled', verification: 'failed' });
    const status = await runner(db, undefined, FAIL_TELEMETRY).status();
    expect(status.engines?.codex).toMatchObject({
      state: 'ok',
      last_check: '2026-11-02T08:00:00Z',
      last_ok: '2026-11-02T08:00:00Z',
      last_fail: null,
      last_error: null,
    });
    expect(status.state).toBe('ok');
    expect((await setupStatus(db)).credentials.codex).toBe('verified');
  });

  it('keeps an engine with a credential waiting for its first check idle, not failed', async () => {
    const waiting = { ...payload(2, 2, 'verified', '2026-11-02T08:00:00Z'), verificationState: 'pending', verificationCheckedAt: null };
    const db = createDbFake(
      new Map<unknown, Record<string, unknown>[]>([
        [providerAccounts, [account(1, 'enabled'), account(2, 'enabled')]],
        [authPayloads, [payload(1, 1, 'failed', '2026-11-01T08:00:00Z'), waiting]],
        [authCanonicalHeads, [{ engine: 'codex', payloadId: 1, generation: 1, updatedAt: '2026-11-01T08:00:00Z' }]],
      ]),
    );
    expect((await runner(db, undefined, FAIL_TELEMETRY).status()).engines?.codex).toMatchObject({ state: 'idle' });
    expect((await setupStatus(db)).credentials.codex).toBe('pending');
  });

  it('reports no stored credential when the only one belongs to a paused account', async () => {
    const db = pool({ state: 'paused', verification: 'verified' }, false);
    expect(await setupStatus(db)).toMatchObject({ canonical_auth: { codex: false }, credentials: { codex: 'none' } });
  });
});

describe('resolvePooledCanonicalPayload', () => {
  const row = (id: number, verificationState: string, lastRefresh = '2026-11-01T08:00:00Z') =>
    ({ id, engine: 'codex', verificationState, lastRefresh }) as CanonicalPayloadRow;

  it('keeps a verified head without reading the pool', async () => {
    const resolve = vi.fn(async (_engine: string, accountId?: number) => (accountId === undefined ? row(1, 'verified') : null));
    expect((await resolvePooledCanonicalPayload({ resolveCanonicalPayload: resolve }, 'codex', [2, 3]))?.id).toBe(1);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('prefers the newest verified pool credential and falls back to the head verdict', async () => {
    const rows: Record<string, CanonicalPayloadRow | null> = {
      head: row(1, 'failed'),
      2: row(2, 'verified', '2026-11-02T08:00:00Z'),
      3: row(3, 'verified', '2026-11-03T08:00:00Z'),
      4: row(4, 'pending', '2026-11-04T08:00:00Z'),
    };
    const validation = {
      resolveCanonicalPayload: async (_engine: string, accountId?: number) => rows[accountId ?? 'head'] ?? null,
    };
    expect((await resolvePooledCanonicalPayload(validation, 'codex', [2, 3, 4]))?.id).toBe(3);
    expect((await resolvePooledCanonicalPayload(validation, 'codex', [4]))?.id).toBe(1);
  });
});
