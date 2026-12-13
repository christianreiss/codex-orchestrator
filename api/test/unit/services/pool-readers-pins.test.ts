/**
 * More golden output of the pool readers (AUTH-05), recorded after the Grok
 * window fix and before the pool projection, for what pool-readers.jsonl
 * leaves out:
 * - `poolView().launch_account_id`, unbound and bound to each account, over
 *   the generated scenarios. It disagrees with the launch pick in some of
 *   them; that is recorded here as it is, not corrected.
 * - `poolQuotaState` for every generated Grok scenario.
 * - Hand-built heads whose credential kind and access expiry live only in
 *   the encrypted body, an account whose head pointer is empty, and a proven
 *   account that its emulated budget blocks.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { acquireOwnedProvider, ownedPoolPosition } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { poolQuotaState } from '../../../src/services/quota-pool.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { at, NOW, scenarios, type Seed } from '../../helpers/pool-scenarios.js';
import type { Engine } from '../../../src/util/engine.js';

const closers: Array<() => void> = [];
function owner(seed: Seed) {
  const memory = memoryOwner(seed);
  closers.push(memory.close);
  return memory;
}
const limitOf = (seed: Seed) => Number(seed.versions?.find((v) => v.name === 'quota_limit_percent')?.version ?? 95);

async function launchIds(seed: Seed, engine: Engine, ids: number[]) {
  const h = owner(seed);
  const svc = new AccountSwitchService(h.db, testKeyring());
  const out: Record<string, number | null> = { none: (await svc.poolView(engine, null)).launch_account_id };
  for (const id of ids) out[id] = (await svc.poolView(engine, id)).launch_account_id;
  return out;
}

async function pick(seed: Seed, engine: Engine) {
  const h = owner(seed);
  try {
    const lease = await acquireOwnedProvider(h.owner, 9, engine, 'pin-scope', 'p'.repeat(32), limitOf(seed));
    return { account: lease.account.id, proof_fallback: lease.proof_fallback ?? false };
  } catch (error) {
    return { error: (error as { code?: string }).code ?? String(error) };
  }
}

/** Every reader over one hand-built snapshot. */
async function all(name: string, engine: Engine, seed: Seed) {
  const ids = seed.providerAccounts!.map((a) => a.id as number);
  const read = owner(seed);
  const positions = Object.fromEntries(ids.map((id) => [id, ownedPoolPosition(read.state.snapshot(), engine, id)]));
  const quota = await poolQuotaState(read.db, engine, NOW);
  const svc = new AccountSwitchService(read.db, testKeyring());
  const pool = await svc.pool(engine);
  return JSON.parse(JSON.stringify({ name, engine, positions, quota, pool, launch: await launchIds(seed, engine, ids), acquire: await pick(seed, engine) }));
}

const jwt = (claims: Record<string, unknown>) =>
  ['{"alg":"none"}', JSON.stringify(claims)].map((part) => Buffer.from(part).toString('base64url')).join('.') + '.sig';

function account(id: number, engine: Engine, extra: Record<string, unknown> = {}) {
  return storedRow(schema.providerAccounts, { id, engine, label: `pin${id}@example.test`, state: 'enabled', payloadId: 100 + id, createdAt: at(-60), updatedAt: at(-60), ...extra });
}
function head(id: number, engine: Engine, extra: Record<string, unknown> = {}) {
  return storedRow(schema.authPayloads, {
    id: 100 + id,
    accountId: id,
    engine,
    lastRefresh: at(-60),
    sha256: String(id).padStart(64, '0'),
    createdAt: at(-60),
    verificationState: 'verified',
    verificationCheckedAt: at(-1),
    ...extra,
  });
}

function handBuilt(): Array<[string, Engine, Seed]> {
  const keyring = testKeyring();
  const body = (auth: unknown) => encrypt(JSON.stringify(auth), keyring);
  const claudeReading = (id: number, used: number, extra: Record<string, unknown> = {}) =>
    storedRow(schema.claudeUsageSnapshots, { id, accountId: id, sevenDayUsedPercent: used, sevenDayResetsAt: at(3 * 24 * 60), fetchedAt: at(-2), createdAt: at(-2), ...extra });
  const emulation = storedRow(schema.versions, { name: 'quota_emulation_claude', version: JSON.stringify({ enabled: true, window_hours: 5, action: 'hard_stop', auto_resume: false }), updatedAt: at(-5) });
  const blockedBudget = (id: number) =>
    storedRow(schema.quotaEmulationStates, { accountId: id, engine: 'claude', periodResetAt: at(3 * 24 * 60), observedAt: at(-3), lastUsedPercent: 30, startedAt: at(-60), resetsAt: at(90), windowHours: 5, consumedPercent: 8, valid: 1 });
  return [
    [
      'claude heads described only by their bodies',
      'claude',
      {
        providerAccounts: [account(1, 'claude'), account(2, 'claude'), account(3, 'claude')],
        authPayloads: [
          head(1, 'claude', { body: body({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: NOW + 5 * 86_400_000, subscriptionType: 'max' } }) }),
          head(2, 'claude', { body: body({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: NOW - 60_000, subscriptionType: 'pro' } }) }),
          head(3, 'claude'),
        ],
        claudeUsageSnapshots: [claudeReading(1, 70), claudeReading(2, 20), claudeReading(3, 50)],
      },
    ],
    [
      'codex heads described only by their bodies',
      'codex',
      {
        providerAccounts: [account(1, 'codex'), account(2, 'codex'), account(3, 'codex', { providerEmail: null })],
        authPayloads: [
          head(1, 'codex', { body: body({ auth_mode: 'chatgpt', tokens: { access_token: jwt({ exp: Math.floor(NOW / 1000) + 86_400 }), refresh_token: 'r', id_token: jwt({ email: 'one@example.test' }) } }) }),
          head(2, 'codex', { body: body({ auth_mode: 'chatgpt', tokens: { access_token: jwt({ exp: Math.floor(NOW / 1000) - 60 }), refresh_token: 'r' } }) }),
          head(3, 'codex', { body: body({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-pin' }) }),
        ],
      },
    ],
    [
      'an account whose head pointer is empty but has a payload',
      'claude',
      {
        providerAccounts: [account(1, 'claude', { payloadId: null }), account(2, 'claude')],
        authPayloads: [head(1, 'claude', { credentialKind: 'api_key' }), head(2, 'claude', { credentialKind: 'api_key', verificationCheckedAt: null })],
        claudeUsageSnapshots: [claudeReading(1, 10), claudeReading(2, 60)],
      },
    ],
    [
      'grok and kimi heads without a refresh row',
      'grok',
      {
        providerAccounts: [account(1, 'grok'), account(2, 'grok')],
        authPayloads: [head(1, 'grok', { credentialKind: 'grok_oauth' }), head(2, 'grok', { credentialKind: 'grok_oauth' })],
        grokAuthRefreshState: [storedRow(schema.grokAuthRefreshState, { accountId: 2, state: 'idle', updatedAt: at(-5) })],
        grokUsageSnapshots: [storedRow(schema.grokUsageSnapshots, { accountId: 1, usedPercent: 30, periodType: 'weekly', periodResetsAt: at(3 * 24 * 60), fetchedAt: at(-2), checkedAt: at(-1) })],
      },
    ],
    [
      'the only proven account is blocked by its emulated budget',
      'claude',
      {
        versions: [emulation],
        providerAccounts: [account(1, 'claude'), account(2, 'claude')],
        authPayloads: [head(1, 'claude', { credentialKind: 'api_key' }), head(2, 'claude', { credentialKind: 'api_key', verificationCheckedAt: null })],
        claudeUsageSnapshots: [claudeReading(1, 30), claudeReading(2, 50)],
        quotaEmulationStates: [blockedBudget(1)],
      },
    ],
    [
      'a proven blocked account beside a proven open one and an unproven one',
      'claude',
      {
        versions: [emulation],
        providerAccounts: [account(1, 'claude'), account(2, 'claude'), account(3, 'claude')],
        authPayloads: [
          head(1, 'claude', { credentialKind: 'api_key' }),
          head(2, 'claude', { credentialKind: 'api_key' }),
          head(3, 'claude', { credentialKind: 'api_key', verificationCheckedAt: null }),
        ],
        claudeUsageSnapshots: [claudeReading(1, 10), claudeReading(2, 60), claudeReading(3, 5)],
        quotaEmulationStates: [blockedBudget(1)],
      },
    ],
    [
      'every account blocked by its emulated budget',
      'claude',
      {
        versions: [emulation],
        providerAccounts: [account(1, 'claude'), account(2, 'claude')],
        authPayloads: [head(1, 'claude', { credentialKind: 'api_key' }), head(2, 'claude', { credentialKind: 'api_key' })],
        claudeUsageSnapshots: [claudeReading(1, 30), claudeReading(2, 40)],
        quotaEmulationStates: [blockedBudget(1), blockedBudget(2)],
      },
    ],
  ];
}

describe('pool reader pins', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterAll(() => {
    vi.useRealTimers();
    closers.splice(0).forEach((close) => close());
  });

  it('answers the same for launch predictions, Grok quota states and hand-built heads', async () => {
    const out: unknown[] = [];
    for (const s of scenarios()) {
      const entry: Record<string, unknown> = { engine: s.engine, launch: await launchIds(s.seed, s.engine, s.ids) };
      if (s.engine === 'grok') entry.quota = JSON.parse(JSON.stringify(await poolQuotaState(owner(s.seed).db, s.engine, NOW)));
      out.push(entry);
      closers.splice(0).forEach((close) => close());
    }
    for (const [name, engine, seed] of handBuilt()) {
      out.push(await all(name, engine, seed));
      closers.splice(0).forEach((close) => close());
    }
    await expect(out.map((o) => JSON.stringify(o)).join('\n') + '\n').toMatchFileSnapshot('./__golden__/pool-readers-pins.jsonl');
  }, 120_000);
});
