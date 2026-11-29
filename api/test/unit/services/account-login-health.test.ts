import { describe, expect, it } from 'vitest';
import { DEFAULT_LOGIN_CHECK_MAX_AGE_MS, loginHealth, proofAccessExpiry, type LoginHealthInput } from '../../../src/services/account-login-health.js';
import { codexEmail } from '../../../src/services/codex-identity.js';
import { hostLoginRejectionHost, hostLoginRejectionReason } from '../../../src/services/host-login-rejection.js';

const now = Date.parse('2026-11-29T08:00:00Z');
const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A healthy Claude OAuth head checked five minutes ago with eight hours of access left. */
const base = (patch: Partial<LoginHealthInput> = {}): LoginHealthInput => ({
  hasHead: true,
  verificationState: 'verified',
  verificationCheckedAt: iso(-5 * MIN),
  accessExpiresAt: iso(8 * HOUR),
  refreshExpiresAt: null,
  refreshState: null,
  oauth: true,
  ...patch,
});

describe('loginHealth', () => {
  it('is ok for a proven login', () => {
    expect(loginHealth(base(), now)).toBe('ok');
  });

  it('incident 2026-11-29: verified, access expired three days ago, never re-probed → unchecked, never ok', () => {
    expect(loginHealth(base({ accessExpiresAt: iso(-3 * DAY), verificationCheckedAt: iso(-3 * DAY - HOUR) }), now)).toBe('unchecked');
  });

  it('incident 2026-11-29 after a host reported the refresh rejection → rejected', () => {
    expect(
      loginHealth(base({ verificationState: 'failed', refreshState: 'login_required', accessExpiresAt: iso(-3 * DAY), verificationCheckedAt: iso(-MIN) }), now),
    ).toBe('rejected');
  });

  it('is rejected for Grok/Kimi central login_required and for an expired refresh token', () => {
    expect(loginHealth(base({ refreshState: 'login_required' }), now)).toBe('rejected');
    expect(loginHealth(base({ refreshExpiresAt: iso(-MIN) }), now)).toBe('rejected');
    // A refresh token still valid changes nothing.
    expect(loginHealth(base({ refreshExpiresAt: iso(30 * DAY) }), now)).toBe('ok');
  });

  it('is failed for another verification failure and pending without a verified head', () => {
    expect(loginHealth(base({ verificationState: 'failed' }), now)).toBe('failed');
    expect(loginHealth(base({ verificationState: 'pending' }), now)).toBe('pending');
    expect(loginHealth(base({ hasHead: false, verificationState: null, verificationCheckedAt: null, accessExpiresAt: null }), now)).toBe('pending');
  });

  it('keeps ok while the verification worker ladder has not passed its longest interval, then unchecked', () => {
    expect(loginHealth(base({ verificationCheckedAt: iso(-2 * HOUR) }), now)).toBe('ok');
    expect(loginHealth(base({ verificationCheckedAt: iso(-DEFAULT_LOGIN_CHECK_MAX_AGE_MS - MIN), accessExpiresAt: iso(3 * DAY) }), now)).toBe('unchecked');
    expect(loginHealth(base({ verificationCheckedAt: iso(-2 * HOUR), checkMaxAgeMs: HOUR }), now)).toBe('unchecked');
    expect(loginHealth(base({ verificationCheckedAt: null }), now)).toBe('unchecked');
  });

  it('access about to expire is not proven but still ok while valid; past expiry it is unchecked', () => {
    expect(loginHealth(base({ accessExpiresAt: iso(5 * MIN) }), now)).toBe('ok');
    expect(loginHealth(base({ accessExpiresAt: iso(-MIN) }), now)).toBe('unchecked');
  });

  it('never treats an OAuth head with unknown expiry as an API key', () => {
    expect(loginHealth(base({ accessExpiresAt: null }), now)).toBe('unchecked');
    expect(loginHealth(base({ accessExpiresAt: null, oauth: false }), now)).toBe('ok');
    expect(proofAccessExpiry(null, true)).toBe('');
    expect(proofAccessExpiry(null, false)).toBeNull();
  });
});

describe('hostLoginRejectionHost', () => {
  it('reads the host from the reason the server wrote, and nothing else', () => {
    expect(hostLoginRejectionHost(hostLoginRejectionReason('biest.example.org', '2026-11-29T07:54:00Z'))).toBe('biest.example.org');
    expect(hostLoginRejectionHost('Runner said no')).toBeNull();
    expect(hostLoginRejectionHost(null)).toBeNull();
  });
});

describe('codexEmail', () => {
  const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
  it('reads the id token email, or the profile claim, never a non-address', () => {
    expect(codexEmail({ tokens: { id_token: jwt({ email: 'dev@example.test' }) } })).toBe('dev@example.test');
    expect(codexEmail({ tokens: { id_token: { raw_jwt: jwt({ 'https://api.openai.com/profile': { email: 'seat@example.test' } }) } } })).toBe('seat@example.test');
    expect(codexEmail({ tokens: { id_token: jwt({ email: 'not-an-address' }) } })).toBeNull();
    expect(codexEmail({})).toBeNull();
  });
});
