/**
 * A distinct Grok/Kimi login that becomes the head also ends the refresh
 * owner's fence (`login_required`, `uncertain`, ...). Both belong to one
 * commit: a process that dies right after the head moved must not leave the
 * fresh login fenced, and a write that never landed must not unfence the old
 * refresh token.
 */
import { describe, expect, it } from 'vitest';
import { createCanonicalAuthStoreService } from '../../../src/services/canonical-auth-store.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';
import { setOwnedGrokState, setOwnedKimiState } from '../../../src/control-plane/streams/canonical-state.js';
import { ownerRuntimeFor, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import * as schema from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER } from '../../../src/services/grok-auth.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
const runner: RunnerClient = {
  isConfigured: () => true,
  verify: async () => verified,
  verifyClaude: async () => verified,
  verifyGrok: async () => verified,
  verifyKimi: async () => verified,
};

const engines = [
  {
    engine: 'grok' as const,
    setState: setOwnedGrokState,
    table: schema.grokAuthRefreshState,
    stateTable: 'grokAuthRefreshState' as const,
    login: (tag: string) => ({
      [GROK_AUTH_SCOPE]: {
        auth_mode: 'oidc', key: `fixture-grok-${tag}-access-token`, refresh_token: `fixture-grok-${tag}-refresh-token`,
        create_time: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 7200_000).toISOString(),
        oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: 'fixture-user',
      },
    }),
  },
  {
    engine: 'kimi' as const,
    setState: setOwnedKimiState as unknown as typeof setOwnedGrokState,
    table: schema.kimiAuthRefreshState,
    stateTable: 'kimiAuthRefreshState' as const,
    login: (tag: string) => ({
      kimi_code: {
        access_token: `fixture-kimi-${tag}-access-token`, refresh_token: `fixture-kimi-${tag}-refresh-token`,
        expires_at: Math.floor(Date.now() / 1000) + 7200, expires_in: 1800, scope: 'kimi-code', token_type: 'Bearer',
      },
      device_id: '0123456789abcdef0123456789abcdef', oauth_host: 'https://auth.kimi.com', base_url: 'https://api.kimi.com/coding/v1',
      last_refresh: new Date(Date.now() - 1000).toISOString(),
    }),
  },
];

describe.each(engines)('$engine: refresh fence and head move together', (c) => {
  async function fencedAccount() {
    const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([
      [schema.providerAccounts, [storedRow(schema.providerAccounts, { id: 1, engine: c.engine, label: 'fixture', state: 'enabled', payloadId: null, generation: 0 })]],
      [schema.authPayloads, []],
      [schema.authEntries, []],
    ]));
    const handle = db as unknown as Database;
    const keyring = testKeyring();
    const store = createCanonicalAuthStoreService({ db: handle, keyring, runnerValidation: createRunnerValidationService({ db: handle, keyring }), runner });
    const first = await store.storeCandidate({ engine: c.engine, accountId: 1, auth: c.login('first'), sourceHostId: null, requireLastRefresh: false, logAction: 'test.login' });
    expect(first.status).toBe('updated');
    await c.setState(handle, 1, { state: 'login_required', errorCode: 'invalid_grant', updatedAt: new Date().toISOString() });
    const runtime = ownerRuntimeFor(handle);
    const ledger = () => ({
      owned: runtime.state.snapshot().table(c.stateTable).get(1)?.state,
      stored: (db.tables.get(c.table) as Array<{ accountId: number; state: string }>).find((row) => row.accountId === 1)?.state,
    });
    const head = () => ({
      owned: runtime.state.snapshot().table('providerAccounts').get(1)?.generation,
      stored: (db.tables.get(schema.providerAccounts) as Array<{ id: number; generation: number }>).find((row) => row.id === 1)?.generation,
    });
    const relogin = () => store.storeCandidate({ engine: c.engine, accountId: 1, auth: c.login('second'), sourceHostId: null, requireLastRefresh: false, logAction: 'test.login' });
    return { runtime, ledger, head, relogin };
  }

  /** From the first owner command of `kind` on, a command either fails or is the last one the process ran. */
  function crash(runtime: OwnerRuntime, kind: string, when: 'before' | 'after') {
    const execute = runtime.execute.bind(runtime);
    let dead = false;
    runtime.execute = async (command) => {
      if (dead) throw new Error('process ended');
      if (command.kind !== kind) return execute(command);
      dead = true;
      if (when === 'before') throw new Error('process ended');
      return execute(command);
    };
  }

  it('leaves the new head unfenced when the process ends right after the head commit', async () => {
    const { runtime, ledger, head, relogin } = await fencedAccount();
    expect(ledger()).toEqual({ owned: 'login_required', stored: 'login_required' });
    crash(runtime, 'auth.canonical.write', 'after');
    await relogin().catch(() => undefined);
    expect(head()).toEqual({ owned: 2, stored: 2 });
    expect(ledger()).toEqual({ owned: 'idle', stored: 'idle' });
  });

  it('keeps the fence when the head commit itself never lands', async () => {
    const { runtime, ledger, head, relogin } = await fencedAccount();
    crash(runtime, 'auth.canonical.write', 'before');
    await expect(relogin()).rejects.toThrow('process ended');
    expect(head()).toEqual({ owned: 1, stored: 1 });
    expect(ledger()).toEqual({ owned: 'login_required', stored: 'login_required' });
  });
});
