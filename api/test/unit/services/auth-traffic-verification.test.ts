import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthTrafficVerifier } from '../../../src/services/auth-traffic-verification.js';
import { quotaReserveError } from '../../../src/services/account-reserve.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { patchCanonicalPayload } from '../../../src/control-plane/streams/canonical-state.js';
import { versions } from '../../../src/db/schema.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import type {
  CanonicalPayloadRow,
  RunnerValidationService,
} from '../../../src/services/runner-validation.js';

const AUTH = { claudeAiOauth: { accessToken: 'sk-ant-oat01-test' } };

function row(id: number, verificationState = 'verified'): CanonicalPayloadRow {
  return {
    id,
    lastRefresh: '2026-08-08T12:00:00Z',
    sha256: 'a'.repeat(64),
    body: '{}',
    engine: 'claude',
    createdAt: '2026-08-08T12:00:00Z',
    verificationState,
    verificationCheckedAt: '2026-08-08T12:00:00Z',
    verificationReason: null,
  };
}

const CHECKED = '2026-08-08T12:00:00Z';
const PASSED = '2026-08-08T13:00:00Z';
const owners: MemoryOwner[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
});

/** Generations 7 and 8 of one engine, with the canonical head on `selected`. */
function fixture(engine = 'claude', selected = 7) {
  const h = memoryOwner({
    authPayloads: [row(7), row(8)].map((payload) => ({ ...payload, engine, accountId: null, generation: payload.id, supersededAt: null })),
    authCanonicalHeads: [{ engine, payloadId: selected, generation: selected, updatedAt: CHECKED }],
  });
  owners.push(h);
  const suffix = engine === 'codex' ? '' : `_${engine}`;
  const payload = (id: number) => h.state.snapshot().table('authPayloads').get(id)!;
  return {
    ...h,
    /** When the row was last proven live; the touch stays in the owner's state. */
    checkedAt: (id: number) => payload(id).verificationCheckedAt,
    runner: () =>
      ['state', 'last_check', 'last_ok'].map((key) => h.state.snapshot().setting(`runner_${key}${suffix}`)),
    async moveHead(payloadId: number) {
      await mutateOwnerState(h.owner, {
        kind: 'test.move-head',
        payload: payloadId,
        prepare(c) {
          c.draft.upsert('authPayloads', { ...payload(selected), supersededAt: PASSED });
          c.draft.upsert('authCanonicalHeads', { engine, payloadId, generation: payloadId, updatedAt: PASSED });
          return null;
        },
      });
    },
    fail: (id: number) => patchCanonicalPayload(h.db, id, { verificationState: 'failed' }),
  };
}
const NO_RUNNER = [null, null, null];

function validation(
  resolve: () => CanonicalPayloadRow | null,
  authFor: (r: CanonicalPayloadRow) => unknown | null = () => AUTH,
): RunnerValidationService {
  return {
    resolveCanonicalPayload: async () => resolve(),
    canonicalAuthFromPayload: (r: unknown) => authFor(r as CanonicalPayloadRow),
  } as unknown as RunnerValidationService;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createAuthTrafficVerifier', () => {
  it('refuses the served account at its quota reserve before any work, and serves it otherwise', async () => {
    const h = fixture();
    const execute = vi.spyOn(h.owner, 'execute');
    const guard = vi.fn(async (accountId: number | null | undefined) => {
      if (accountId === 3)
        throw quotaReserveError({ account_id: 3, label: 'Private', reserve_percent: 20, used: 76, ceiling: 95, available_at: null });
    });
    const served = (accountId: number) => createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => ({ ...row(7), accountId }) as CanonicalPayloadRow),
      engine: 'claude',
      reserveGuard: guard,
    });
    await expect(served(3).getAuthSnapshot()).rejects.toMatchObject({ status: 429, code: 'quota_reserve', type: 'rate_limit_error', extra: { account_id: 3, reserve_percent: 20 } });
    expect(guard).toHaveBeenCalledWith(3);
    expect(execute).not.toHaveBeenCalled();
    expect(await served(4).getAuthSnapshot()).toEqual(AUTH);
  });

  it('touches the served row and writes telemetry after a successful exec', async () => {
    const h = fixture();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      now: () => PASSED,
      nowMs: () => 1_000_000,
    });

    const snapshot = await verifier.getAuthSnapshot();
    expect(snapshot).toEqual(AUTH);
    verifier.recordExecSuccess(snapshot);
    await settle();

    expect([h.checkedAt(7), h.checkedAt(8)]).toEqual([PASSED, CHECKED]);
    expect(h.runner()).toEqual(['ok', PASSED, PASSED]);
    // The touch is an observation: only the changed runner state is stored.
    expect(h.fake.updates).toEqual([]);
    expect(persisted(h.fake, versions).map((stored) => [stored.name, stored.version])).toEqual([
      ['runner_state_claude', 'ok'],
      ['runner_last_check_claude', PASSED],
      ['runner_last_ok_claude', PASSED],
    ]);
  });

  it('rate-limits touches to one per interval', async () => {
    const h = fixture();
    let nowMs = Date.parse(PASSED);
    const iso = () => new Date(nowMs).toISOString();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      now: iso,
      nowMs: () => nowMs,
    });
    const snapshot = await verifier.getAuthSnapshot();
    const first = iso();
    const execute = vi.spyOn(h.owner, 'execute');
    const touches = () => execute.mock.calls.filter(([command]) => command.kind === 'auth.traffic.verified').length;

    verifier.recordExecSuccess(snapshot);
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(touches()).toBe(1);
    nowMs += 59_000;
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(touches()).toBe(1);
    expect(h.checkedAt(7)).toBe(first);

    nowMs += 2_000;
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(touches()).toBe(2);
    expect(h.checkedAt(7)).toBe(iso());
  });

  it('does not touch when the canonical head moved', async () => {
    const h = fixture();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      nowMs: () => 1_000_000,
    });
    const snapshot = await verifier.getAuthSnapshot();

    await h.moveHead(8); // a newer upload superseded the served row
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect([h.checkedAt(7), h.checkedAt(8)]).toEqual([CHECKED, CHECKED]);
    expect(h.runner()).toEqual(NO_RUNNER);
  });

  it('does not touch a row that lost its verified state', async () => {
    const h = fixture();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      nowMs: () => 1_000_000,
    });
    const snapshot = await verifier.getAuthSnapshot();

    await h.fail(7);
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(h.checkedAt(7)).toBe(CHECKED);
    expect(h.runner()).toEqual(NO_RUNNER);
  });

  it('no-ops when no snapshot was ever served', async () => {
    const h = fixture();
    const execute = vi.spyOn(h.owner, 'execute');
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => null),
      engine: 'claude',
      nowMs: () => 1_000_000,
    });

    const snapshot = await verifier.getAuthSnapshot();
    expect(snapshot).toBeNull();
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(execute).not.toHaveBeenCalled();
  });

  it('swallows touch failures with a debug log', async () => {
    const h = fixture();
    const debug = vi.fn();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      nowMs: () => 1_000_000,
      log: { debug },
    });
    const snapshot = await verifier.getAuthSnapshot();
    const err = new Error('db down');
    vi.spyOn(h.owner, 'execute').mockRejectedValueOnce(err);

    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(debug).toHaveBeenCalledWith({ err, engine: 'claude' }, 'traffic verification touch failed');
  });

  it.each(['codex', 'claude'] as const)(
    'does not credit an overlapping %s request with another request\'s generation',
    async (engine) => {
      const h = fixture(engine);
      let head = row(7);
      const verifier = createAuthTrafficVerifier({
        db: h.db,
        runnerValidation: validation(() => head),
        engine,
        now: () => PASSED,
        nowMs: () => 1_000_000,
      });
      const olderRequest = await verifier.getAuthSnapshot();
      head = row(8);
      await h.moveHead(8);
      const newerRequest = await verifier.getAuthSnapshot();

      // Request A completes after B loaded the replacement credential. A's
      // success proves only the old generation, even while B is still running.
      verifier.recordExecSuccess(olderRequest);
      await settle();
      expect([h.checkedAt(7), h.checkedAt(8)]).toEqual([CHECKED, CHECKED]);
      expect(h.runner()).toEqual(NO_RUNNER);

      // Rejected stale proof must not consume the new generation's throttle.
      verifier.recordExecSuccess(newerRequest);
      await settle();
      expect([h.checkedAt(7), h.checkedAt(8)]).toEqual([CHECKED, PASSED]);
      expect(h.runner()).toEqual(['ok', PASSED, PASSED]);
    },
  );

  it('ignores credentials that did not come from this verifier', async () => {
    const h = fixture();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      now: () => PASSED,
      nowMs: () => 1_000_000,
    });
    const snapshot = await verifier.getAuthSnapshot();
    verifier.recordExecSuccess(structuredClone(snapshot));
    await settle();
    expect(h.checkedAt(7)).toBe(CHECKED);
    expect(h.runner()).toEqual(NO_RUNNER);

    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(h.checkedAt(7)).toBe(PASSED);
  });

  it.each(['a failed verdict', 'a superseding store'])('does not report runner OK when %s wins before the touch', async (winner) => {
    const h = fixture();
    const verifier = createAuthTrafficVerifier({
      db: h.db,
      runnerValidation: validation(() => row(7)),
      engine: 'claude',
      nowMs: () => 1_000_000,
    });
    const snapshot = await verifier.getAuthSnapshot();
    // The other command commits after the head read and before the queued touch.
    const run = h.owner.execute.bind(h.owner);
    const execute = vi.spyOn(h.owner, 'execute').mockImplementationOnce(async (command) => {
      await (winner === 'a failed verdict' ? h.fail(7) : h.moveHead(8));
      return run(command);
    });
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(execute.mock.calls.map(([command]) => command.kind)).toContain('auth.traffic.verified');
    expect([h.checkedAt(7), h.checkedAt(8)]).toEqual([CHECKED, CHECKED]);
    expect(h.runner()).toEqual(NO_RUNNER);
  });
});

describe('Grok traffic verification', () => {
  it('credits the exact renewed account using only its access-only projection', async () => {
    const payload = (id: number, accountId: number) => ({ ...row(id), engine: 'grok', accountId, generation: 1, supersededAt: null });
    const account = (id: number, payloadId: number) => ({ id, engine: 'grok', label: `Grok ${id}`, state: 'enabled', payloadId, generation: 1, createdAt: CHECKED, updatedAt: CHECKED });
    const h = memoryOwner({
      authPayloads: [payload(30, 41), payload(31, 42)],
      providerAccounts: [account(41, 30), account(42, 31)],
      // The engine head is another account: the touch follows the served account.
      authCanonicalHeads: [{ engine: 'grok', payloadId: 30, generation: 1, updatedAt: CHECKED }],
    });
    owners.push(h);
    const head = payload(31, 42) as CanonicalPayloadRow;
    const decode = vi.fn(() => { throw new Error('full refresh credentials must not be decoded'); });
    const verifier = createAuthTrafficVerifier({
      db: h.db, engine: 'grok', now: () => PASSED,
      runnerValidation: { resolveCanonicalPayload: async () => head, canonicalAuthFromPayload: decode } as unknown as RunnerValidationService,
      snapshotProvider: async () => ({ row: head, auth: { grok_auth: { selected: { auth_mode: 'external', key: 'access-only' } } } }),
    });
    const snapshot = await verifier.getAuthSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain('refresh_token');
    verifier.recordExecSuccess(snapshot);
    await settle();
    expect(decode).not.toHaveBeenCalled();
    const checked = (id: number) => h.state.snapshot().table('authPayloads').get(id)!.verificationCheckedAt;
    expect([checked(30), checked(31)]).toEqual([CHECKED, PASSED]);
  });
});
