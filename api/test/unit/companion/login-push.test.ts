import { afterEach, describe, expect, it, vi } from 'vitest';
import { OwnerCompanionPush } from '../../../src/services/companion/push-owner.js';
import { brokenLogins, loginPushData, loginPushRevision, loginSourceKey, endingLogins } from '../../../src/services/companion/login-push.js';
import { refreshSpendIntentKey } from '../../../src/services/account-refresh-record.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { RouteContext } from '../../../src/routes/index.js';
import type { OwnerWorkObligation } from '../../../src/ops/owner-worker.js';

const NOW = '2026-12-29T10:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
const env = { ...loadTestEnv(), COMPANION_FIREBASE_PROJECT_ID: 'test', COMPANION_FIREBASE_CREDENTIAL_FILE: '/not-read' };
const keyring = testKeyring();

let ctx: MemoryOwner | null = null;
afterEach(() => {
  ctx?.close();
  ctx = null;
  vi.useRealTimers();
});

type Login = 'failed' | 'ok' | 'recovering' | 'fenced';
function fixture(login: Login, o: { protocol?: number; engineOff?: boolean; endsIn?: number } = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const ok = login === 'ok';
  const intent = { engine: 'claude', attempt_id: 'a', base_payload_id: 41, base_digest: 'd', base_generation: 1, candidate_payload_id: null, error_code: null, started_at: at(-1), updated_at: at(-1) };
  ctx = memoryOwner({
    adminUsers: [{ id: 7, active: 1, accessLevel: 'owner', name: 'Chris' }],
    companionDevices: [{ id: 'device', userId: 7, eventCursor: 0, roomChangeCursor: 0, readSyncProtocol: 1, pushProtocol: o.protocol ?? 4, notifications: 1, revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z', fcmTokenEnc: 'x', pushTokenDigest: 'digest' }],
    companionNotifications: [],
    providerAccounts: [{ id: 5, engine: 'claude', label: 'Buffies', state: 'enabled', payloadId: 41, generation: 1, mergedIntoAccountId: null, createdAt: at(-9000), updatedAt: at(-60) },
      // The server renews resting logins of a pool (two or more accounts).
      { id: 6, engine: 'claude', label: 'Other', state: 'enabled', payloadId: 42, generation: 1, mergedIntoAccountId: null, createdAt: at(-9000), updatedAt: at(-60) }],
    authPayloads: [{ id: 42, accountId: 6, engine: 'claude', sha256: 'e', generation: 1, credentialKind: 'claude_oauth', verificationState: 'verified', verificationReason: null, verificationCheckedAt: at(-5), accessExpiresAt: at(300), refreshExpiresAt: null, lastRefresh: at(-60), createdAt: at(-60) }, { id: 41, accountId: 5, engine: 'claude', sha256: 'd', generation: 1, credentialKind: 'claude_oauth', verificationState: login === 'failed' ? 'failed' : 'verified', verificationReason: null, verificationCheckedAt: at(-5), accessExpiresAt: at(ok ? 300 : -15), refreshExpiresAt: o.endsIn ? at(o.endsIn) : null, lastRefresh: at(-500), createdAt: at(-500) }],
    versions: [
      ...(login === 'recovering' ? [{ name: refreshSpendIntentKey(5), version: JSON.stringify({ ...intent, state: 'recovering', recover_until: at(9) }), updatedAt: NOW }] : []),
      ...(login === 'fenced' ? [{ name: refreshSpendIntentKey(5), version: JSON.stringify({ ...intent, state: 'uncertain' }), updatedAt: NOW }] : []),
      ...(o.engineOff ? [{ name: 'claude_engine_disabled', version: '1', updatedAt: NOW }] : []),
    ],
  });
  const push = new OwnerCompanionPush({ db: ctx.db, env, keyring } as RouteContext);
  const work = () => push.obligations(ctx!.state.snapshot()).filter((w) => w.key.startsWith('login:'));
  const jobs = () => ctx!.state.snapshot().table('companionNotifications').all();
  return { ctx, push, work, jobs, account: ctx.state.snapshot().table('providerAccounts').get(5)! };
}
const run = (push: OwnerCompanionPush, work: OwnerWorkObligation[]) => push.run(work[0]!);

describe('push for a sign-in the server could not repair', () => {
  it('sends exactly one per login, naming the account and nothing secret', async () => {
    const f = fixture('failed');
    expect(f.work()).toHaveLength(1);
    expect(await run(f.push, f.work())).toEqual({ observed: true });
    await run(f.push, f.work());
    expect(f.jobs()).toEqual([expect.objectContaining({ kind: 'account_login', targetId: '5', sourceKey: 'login:5:41', state: 'pending' })]);
    const data = await loginPushData(f.ctx.db, keyring, { sourceKey: 'login:5:41' }, f.account);
    expect(data).toEqual({
      engine: 'claude', account_id: '5', account_label: 'Buffies', conversation_key: 'account_login:5',
      summary: 'Buffies (Claude): the sign-in no longer works and could not be repaired automatically. Sign in again.',
    });
  });

  it('says nothing while the login works or is still being repaired', async () => {
    for (const login of ['ok', 'recovering'] as const) {
      const f = fixture(login);
      expect(await brokenLogins(f.ctx.db, keyring)).toEqual([]);
      await run(f.push, f.work());
      expect(f.jobs()).toEqual([]);
      f.ctx.close();
    }
  });

  it('counts a renewal that can never succeed, and a login that healed cancels its push', async () => {
    const broken = fixture('fenced');
    expect((await brokenLogins(broken.ctx.db, keyring)).map((r) => r.id)).toEqual([5]);
    broken.ctx.close();
    const healed = fixture('ok');
    expect(await loginPushData(healed.ctx.db, keyring, { sourceKey: loginSourceKey(healed.account) }, healed.account)).toBeNull();
    healed.ctx.close();
    const replaced = fixture('failed');
    expect(await loginPushData(replaced.ctx.db, keyring, { sourceKey: 'login:5:40' }, replaced.account)).toBeNull();
  });

  it('reports a working sign-in three days before it ends for good, once', async () => {
    const f = fixture('ok', { endsIn: 2 * 24 * 60 });
    await run(f.push, f.work());
    await run(f.push, f.work());
    const [ending] = await endingLogins(f.ctx.db, keyring);
    expect(f.jobs()).toEqual([expect.objectContaining({ kind: 'account_login', targetId: '5', sourceKey: 'login:5:ends:2026-12-31T10' })]);
    const data = await loginPushData(f.ctx.db, keyring, { sourceKey: ending!.sourceKey }, f.account);
    expect(data).toMatchObject({ account_id: '5', summary: expect.stringContaining('ends on 2026-12-31 10:00 UTC') });
    expect(data).not.toHaveProperty('account_label');
    f.ctx.close();
    const later = fixture('ok', { endsIn: 5 * 24 * 60 });
    expect(await endingLogins(later.ctx.db, keyring)).toEqual([]);
  });

  it('reaches only apps that can show it, and only while the engine is on', async () => {
    expect(fixture('failed', { protocol: 3 }).work()).toEqual([]);
    ctx!.close();
    const off = fixture('failed', { engineOff: true });
    expect(await brokenLogins(off.ctx.db, keyring)).toEqual([]);
  });

  it('looks again when a repair starts or ends', () => {
    const waiting = loginPushRevision(fixture('recovering').ctx.state.snapshot());
    ctx!.close();
    expect(loginPushRevision(fixture('fenced').ctx.state.snapshot())).not.toBe(waiting);
  });
});
