/**
 * The QUOTA/1 notice through its real handler, over a real pool: it says what
 * the pool does for this session, with the same words as quota_get (feedback
 * ba4520bb, 2026-12-29).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { supervisorFixture } from '../../helpers/supervisor.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { mutateOwnerState, withOwnerBackgroundScope } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { createOwnerProviderMaintenance } from '../../../src/ops/owner-provider-maintenance.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { DEFAULT_ACCOUNT_POLICY } from '../../../src/services/account-policy.js';
import type { Engine } from '../../../src/util/engine.js';

const HOST = 94251;
const HOUR = 3_600_000;
const LEASE = 'lease-1';
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
});

interface Account {
  id: number;
  label: string;
  /** Used percent of the weekly window; null: no reading yet. */
  weekly: number | null;
  cvp?: boolean;
  /** The access token has expired: usable, but no proven switch target. */
  expired?: boolean;
  state?: string;
}

/** One session on account 1 of a pool. */
function session(engine: 'claude' | 'codex', accounts: Account[], options: { policy?: Record<string, unknown>; modes?: string | null; model?: string; boundAgo?: number; versions?: Record<string, unknown> } = {}) {
  const now = new Date().toISOString();
  const resets = at(100 * HOUR);
  const read = accounts.filter((a) => a.weekly !== null);
  const setting = (name: string, value: unknown) => ({ name, version: typeof value === 'string' ? value : JSON.stringify(value), updatedAt: now });
  const f = supervisorFixture(engine, {
    versions: [
      setting('agent_messaging_enabled', '1'),
      setting(`account_live_switch_${engine}`, '1'),
      setting(`account_policy_${engine}`, { ...DEFAULT_ACCOUNT_POLICY, strategy: 'balanced', ...options.policy }),
      ...Object.entries(options.versions ?? {}).map(([name, value]) => setting(name, value)),
    ],
    providerAccounts: accounts.map((a) => ({
      id: a.id, engine, label: a.label, identityKey: `identity-${a.id}`, mergedIntoAccountId: null, state: a.state ?? 'enabled',
      payloadId: 10 + a.id, generation: 1, lastSelectedAt: null, cvpVerified: a.cvp ? 1 : 0, createdAt: now, updatedAt: now,
    })),
    authPayloads: accounts.map((a) => ({
      id: 10 + a.id, accountId: a.id, engine, verificationState: 'verified', verificationReason: null, verificationCheckedAt: at(-60_000),
      accessExpiresAt: at(a.expired ? -60_000 : 6 * HOUR), credentialKind: `${engine}_oauth`, createdAt: now,
    })),
    providerAccountSessions: [{
      id: LEASE, hostId: HOST, engine, scopeId: 'scope-1', accountId: 1, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now, bindingGeneration: 1,
      desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-(options.boundAgo ?? 6 * HOUR)), boundReason: null, previousAccountId: null,
      switchModes: options.modes ?? null, model: options.model ?? null,
    }],
    claudeUsageSnapshots: engine === 'claude' ? read.map((a) => ({ id: a.id, accountId: a.id, hostId: HOST, source: 'statusline', sevenDayUsedPercent: a.weekly, sevenDayResetsAt: resets, fetchedAt: now, createdAt: now })) : [],
    chatgptUsageSnapshots: engine === 'codex' ? read.map((a) => ({ id: a.id, accountId: a.id, status: 'ok', secondaryUsedPercent: a.weekly, secondaryLimitSeconds: 604800, secondaryResetAt: resets, fetchedAt: now, createdAt: now })) : [],
  } as unknown as StateSeed);
  closers.push(f.close);
  const sent: string[] = [];
  vi.spyOn(AgentMessagingService.prototype, 'noticeAddresses').mockImplementation((async (ids: string[], content: string) => {
    sent.push(content);
    return { deliveries: ids.map((id) => ({ address_id: id, message_id: 'm' })) };
  }) as never);
  const agent = f.agents[0]!;
  const handlers = createOwnerProviderMaintenance({ log: { warn: () => undefined } } as unknown as FastifyInstance, { db: f.db, keyring: f.keyring, env: {} } as unknown as RouteContext);
  /** What the session is told now, and what quota_get answers it. */
  return async () => {
    await mutateOwnerState(f.owner, {
      kind: 'test.patch',
      payload: { id: agent.id },
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentSessions', agent.id as never, { providerAccountId: 1, providerSessionId: LEASE } as never);
        return null;
      },
    });
    await withOwnerBackgroundScope(() => handlers['quota-notices']({ key: agent.id, dueAt: 0, revision: '1' }));
    const view = await new AccountSwitchService(f.db, f.keyring).sessionPoolView(HOST, engine as Engine, LEASE, 1);
    return { notices: sent.splice(0), quotaGet: view.recommendation };
  };
}

const MYTHOS = 'claude-mythos-5-2';
const drain = (target: number) => ({
  account_drain_1: { account_id: 1, engine: 'claude', target_percent: target, pull: true, started_at: at(-20 * HOUR), started_by: null, changed_at: at(-20 * HOUR), long_resets_at: at(100 * HOUR), until: at(100 * HOUR), state: 'active', ended_at: null, ended_reason: null },
});

describe('the QUOTA/1 notice of a session in a pool', () => {
  it('says why the pool cannot move the session instead of reading like a single account (2026-12-29 12:56)', async () => {
    // The drain had just reached its 95 %, the one other account Mythos may use waited for its sign-in.
    const read = session('claude', [
      { id: 1, label: 'Buffies', weekly: 95, cvp: true },
      { id: 8, label: 'DLS', weekly: 0, cvp: true, expired: true },
      { id: 9, label: 'ICS', weekly: 1 },
    ], { model: MYTHOS, versions: drain(95) });
    const { notices, quotaGet } = await read();
    expect(quotaGet.action).toBe('pause');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^QUOTA\/1 warning: claude account Buffies; long window 95% used\./);
    expect(notices[0]).toContain(quotaGet.message);
    expect(notices[0]).toContain('DLS has room (0%) but its sign-in needs a check');
    expect(notices[0]).toContain('Save a continuation checkpoint');
    // ICS has 99 % left; it only may not serve Mythos.
    expect(notices[0]).not.toContain('At their limit');
    expect(notices[0]).toContain('Not usable for this session: ICS 1%.');
  });

  it('says that every account is at its limit when that is so', async () => {
    const { notices, quotaGet } = await session('claude', [{ id: 1, label: 'A', weekly: 96 }, { id: 2, label: 'B', weekly: 98 }])();
    expect(quotaGet.action).toBe('pause');
    expect(notices[0]).toContain('every account in the pool is at its limit (B 98%)');
    expect(notices[0]).toContain('Save a continuation checkpoint');
    expect(notices[0]).not.toContain('Do not stop working');
  });

  it('names the account the policy moves the session to', async () => {
    const { notices, quotaGet } = await session('claude', [{ id: 1, label: 'A', weekly: 96 }, { id: 2, label: 'B', weekly: 20 }])();
    expect(quotaGet).toMatchObject({ action: 'switch', account_id: 2 });
    expect(notices[0]).toContain(quotaGet.message);
    expect(notices[0]).toContain('The pool policy moves this session to B while it runs; keep working.');
    expect(notices[0]).not.toContain('checkpoint');
  });

  it('promises no move the policy will not request yet: the session just arrived', async () => {
    const { notices } = await session('claude', [{ id: 1, label: 'A', weekly: 87 }, { id: 2, label: 'B', weekly: 20 }], { boundAgo: 60_000 })();
    expect(notices[0]).toContain('Keep working; the pool policy moves this session before the limit.');
    expect(notices[0]).not.toContain('moves this session to B');
  });

  it('manual policy: asks the agent to switch', async () => {
    const { notices } = await session('claude', [{ id: 1, label: 'A', weekly: 90 }, { id: 2, label: 'B', weekly: null }], { policy: { mode: 'manual' } })();
    // An account without a reading is named as such, never as empty.
    expect(notices[0]).toContain('pool: B no reading. Switch to B with #account-switch; keep working.');
  });

  it('a session that cannot change accounts is told so, whatever the engine setting says', async () => {
    const accounts = [{ id: 1, label: 'A', weekly: 96 }, { id: 2, label: 'B', weekly: 20 }];
    const fixed = await session('codex', accounts, { modes: null })();
    expect(fixed.quotaGet).toMatchObject({ action: 'continue', account_id: 2 });
    expect(fixed.notices[0]).toContain('Keep working; the next launch uses the pool policy.');
    expect(fixed.notices[0]).toContain('This session keeps its account until then, so save a continuation checkpoint.');
    expect(fixed.notices[0]).not.toContain('moves this session');
    expect(fixed.notices[0]).not.toContain('Do not stop working');
    const moves = await session('codex', accounts, { modes: 'restart' })();
    expect(moves.notices[0]).toContain('The pool policy moves this session to B while it runs; keep working.');
  });

  it('a single account keeps its own text, an unlimited one gets no notice', async () => {
    const single = await session('claude', [{ id: 1, label: 'A', weekly: 96 }])();
    expect(single.notices[0]).toContain('96% used');
    expect(single.notices[0]).toContain('Save a continuation checkpoint');
    expect(single.notices[0]).not.toContain('pool');
    const unlimited = { quota_policy_account_1: { unlimited: true, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false } };
    expect((await session('claude', [{ id: 1, label: 'A', weekly: 100 }, { id: 2, label: 'B', weekly: 20 }], { versions: unlimited })()).notices).toEqual([]);
  });
});
