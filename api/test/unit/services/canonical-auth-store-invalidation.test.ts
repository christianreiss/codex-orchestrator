/**
 * Launch verification that fails a head tells the console which engine and
 * account lost its login, on every path that fails it, like the other
 * publishers of `auth.invalidated` (host rejections, refresh spend). Failing
 * or retiring a quarantined candidate that never was the head says nothing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createCanonicalAuthStoreService } from '../../../src/services/canonical-auth-store.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';
import { ownerRuntimeFor } from '../../../src/control-plane/state/runtime.js';
import * as schema from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
const login = (tag: string, lastRefresh: string) => ({
  last_refresh: lastRefresh,
  claudeAiOauth: { accessToken: `sk-ant-oat01-${tag}-access`, refreshToken: `${tag}-refresh`, expiresAt: Date.now() + 8 * 3600_000 },
});

const unsubscribers: Array<() => void> = [];
afterEach(() => {
  for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

async function verifiedHead() {
  const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([
    [schema.providerAccounts, [storedRow(schema.providerAccounts, { id: 1, engine: 'claude', label: 'fixture', state: 'enabled', payloadId: null, generation: 0 })]],
    [schema.authPayloads, []],
    [schema.authEntries, []],
  ]));
  const handle = db as unknown as Database;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: handle, keyring });
  let verdict = verified;
  const runner: RunnerClient = { isConfigured: () => true, verify: async () => verdict, verifyClaude: async () => verdict };
  const store = createCanonicalAuthStoreService({ db: handle, keyring, runnerValidation: validation, runner });
  await store.storeCandidate({ engine: 'claude', accountId: 1, auth: login('head', new Date(Date.now() - 3600_000).toISOString()), sourceHostId: null, requireLastRefresh: true, logAction: 'test.login' });
  const row = (await validation.resolveCanonicalPayload('claude', 1))!;
  const head = validation.validateCanonicalPayload(row)!;
  const invalidated: unknown[] = [];
  unsubscribers.push(wsPublisher.subscribe((event) => {
    if (event.type === 'auth.invalidated') invalidated.push(event.payload);
  }));
  const verify = (next: RunnerVerifyResult) => {
    verdict = next;
    return store.ensureServedVerification({ accountId: 1, engine: 'claude', hostId: null, row, auth: head.auth, digest: head.digest, lastRefresh: head.last_refresh, ttlSeconds: 0, forceLive: true });
  };
  const stored = () => ownerRuntimeFor(handle).state.snapshot().table('authPayloads').get(row.id);
  /** A runner rotation of the head kept as pending quarantine, and launch verification retrying it. */
  const quarantined = async () => {
    const pending = await store.storeCandidate({ engine: 'claude', accountId: 1, auth: login('pending', new Date(Date.now() - 1800_000).toISOString()), sourceHostId: null, requireLastRefresh: true, logAction: 'test.pending', runnerPending: true, sourceKind: 'runner', expectedCanonicalDigest: head.digest });
    expect(pending.verification_state).toBe('pending');
    const candidateRow = (await handle.select().from(schema.authPayloads).where(eq(schema.authPayloads.id, pending.pending_payload_id)))[0]!;
    const candidate = validation.validateCanonicalPayload(candidateRow)!;
    return {
      retry: (next: RunnerVerifyResult) => {
        verdict = next;
        return store.ensureServedVerification({ accountId: 1, engine: 'claude', hostId: null, row: candidateRow, auth: candidate.auth, digest: candidate.digest, lastRefresh: candidate.last_refresh, ttlSeconds: 0, forceLive: true });
      },
      candidate: () => ownerRuntimeFor(handle).state.snapshot().table('authPayloads').get(candidateRow.id),
      head: () => ownerRuntimeFor(handle).state.snapshot().table('providerAccounts').get(1)?.payloadId,
    };
  };
  return { handle, verify, invalidated, stored, quarantined, headId: row.id };
}

/** The rotated credential's own canonical write is lost; later writes land. */
function loseFirstCanonicalWrite(handle: Database) {
  const runtime = ownerRuntimeFor(handle);
  const execute = runtime.execute.bind(runtime);
  let lost = false;
  runtime.execute = async (command) => {
    if (command.kind === 'auth.canonical.write' && !lost) {
      lost = true;
      throw new Error('write lost');
    }
    return execute(command);
  };
  return () => lost;
}

describe('auth.invalidated from launch verification', () => {
  it('names the engine and account when an unsafe readback fails the head', async () => {
    const { verify, invalidated, stored } = await verifiedHead();
    const result = await verify({ ...verified, auth_readback: 'error', auth_readback_error: 'credential file malformed' });
    expect(result.state).toBe('failed');
    expect(stored()?.verificationState).toBe('failed');
    expect(invalidated).toEqual([{ engine: 'claude', account_id: 1 }]);
  });

  it('publishes when a verified rotation cannot be stored and the head is failed', async () => {
    const { handle, verify, invalidated, stored } = await verifiedHead();
    const lost = loseFirstCanonicalWrite(handle);
    const result = await verify({ ...verified, auth_readback: 'updated', updated_auth: login('rotated', new Date(Date.now() - 1000).toISOString()) });
    expect(lost()).toBe(true);
    expect(result).toMatchObject({ state: 'failed', reason: 'runner refreshed auth but canonical persistence failed' });
    expect(stored()).toMatchObject({ verificationState: 'failed', verificationReason: 'runner refreshed auth but canonical persistence failed' });
    expect(invalidated).toEqual([{ engine: 'claude', account_id: 1 }]);
  });

  describe('retrying a quarantined candidate', () => {
    it('publishes nothing when the candidate is retired after its verified replacement became the head', async () => {
      const { quarantined, invalidated, headId } = await verifiedHead();
      const q = await quarantined();
      const result = await q.retry({ ...verified, auth_readback: 'updated', updated_auth: login('rotated', new Date(Date.now() - 1000).toISOString()) });
      expect(result).toMatchObject({ state: 'verified', refreshed: true });
      expect(q.head()).not.toBe(headId);
      expect(q.candidate()).toMatchObject({ verificationState: 'failed', verificationReason: 'runner refreshed credential; verified replacement promoted' });
      expect(invalidated).toEqual([]);
    });

    it('publishes nothing when the replacement cannot be stored and only the candidate is failed', async () => {
      const { handle, quarantined, invalidated, stored, headId } = await verifiedHead();
      const q = await quarantined();
      const lost = loseFirstCanonicalWrite(handle);
      const result = await q.retry({ ...verified, auth_readback: 'updated', updated_auth: login('rotated', new Date(Date.now() - 1000).toISOString()) });
      expect(lost()).toBe(true);
      expect(result).toMatchObject({ state: 'failed', reason: 'runner refreshed auth but canonical persistence failed' });
      expect(q.candidate()).toMatchObject({ verificationState: 'failed' });
      expect(q.head()).toBe(headId);
      expect(stored()?.verificationState).toBe('verified');
      expect(invalidated).toEqual([]);
    });

    it('publishes nothing when the runner rejects only the candidate', async () => {
      const { quarantined, invalidated, stored } = await verifiedHead();
      const q = await quarantined();
      const result = await q.retry({ ok: false, status: 'fail', reachable: true, definitive: true, reason: 'revoked' });
      expect(result.state).toBe('failed');
      expect(q.candidate()).toMatchObject({ verificationState: 'failed', verificationReason: 'revoked' });
      expect(stored()?.verificationState).toBe('verified');
      expect(invalidated).toEqual([]);
    });

    it('publishes nothing when an unsafe readback fails only the candidate', async () => {
      const { quarantined, invalidated, stored } = await verifiedHead();
      const q = await quarantined();
      const result = await q.retry({ ...verified, auth_readback: 'error', auth_readback_error: 'credential file malformed' });
      expect(result.state).toBe('failed');
      expect(q.candidate()).toMatchObject({ verificationState: 'failed' });
      expect(stored()?.verificationState).toBe('verified');
      expect(invalidated).toEqual([]);
    });
  });
});
