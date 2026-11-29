import { describe, expect, it } from 'vitest';
import { ACCESS_PROOF_MARGIN_MS, PROOF_MAX_AGE_MS, accountProof } from '../../../src/services/account-proof.js';

const now = Date.parse('2026-11-29T08:00:00Z');
const iso = (ms: number) => new Date(now + ms).toISOString();
const good = { state: 'enabled', verificationState: 'verified', verificationCheckedAt: iso(-60_000), accessExpiresAt: iso(4 * 3_600_000) };

describe('account proof', () => {
  it('proves an enabled, verified account with a valid access token and a recent check', () => {
    expect(accountProof(good, now)).toEqual({ proven: true, gap: null });
    expect(accountProof({ ...good, accessExpiresAt: null }, now).proven).toBe(true);
  });

  it('does not prove the incident case: verified, access expired days ago, check days old', () => {
    expect(accountProof({ ...good, accessExpiresAt: iso(-3 * 86_400_000), verificationCheckedAt: iso(-3 * 86_400_000) }, now).gap).toBe('access_expired');
  });

  it('names each gap', () => {
    expect(accountProof({ ...good, state: 'paused' }, now).gap).toBe('account_unusable');
    expect(accountProof({ ...good, verificationState: 'failed' }, now).gap).toBe('not_verified');
    expect(accountProof({ ...good, verificationState: null }, now).gap).toBe('not_verified');
    expect(accountProof({ ...good, refreshState: 'login_required' }, now).gap).toBe('login_required');
    expect(accountProof({ ...good, accessExpiresAt: iso(ACCESS_PROOF_MARGIN_MS - 1) }, now).gap).toBe('access_expired');
    expect(accountProof({ ...good, verificationCheckedAt: iso(-PROOF_MAX_AGE_MS - 1) }, now).gap).toBe('check_stale');
    expect(accountProof({ ...good, verificationCheckedAt: null }, now).gap).toBe('never_checked');
  });
});
