import { accountProof, proofInput } from '../../../src/services/account-proof.js';
import { describe, expect, it } from 'vitest';
import { loginHealth, type LoginHealthInput } from '../../../src/services/account-login-health.js';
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

  it('is ok exactly while the login is proven: a check older than the proof window is unchecked', () => {
    expect(loginHealth(base({ verificationCheckedAt: iso(-10 * MIN) }), now)).toBe('ok');
    // Agrees with the proof the switch gate applies (PROOF_MAX_AGE_MS = 30 min).
    expect(loginHealth(base({ verificationCheckedAt: iso(-31 * MIN) }), now)).toBe('unchecked');
    expect(loginHealth(base({ verificationCheckedAt: iso(-2 * HOUR) }), now)).toBe('unchecked');
    expect(loginHealth(base({ verificationCheckedAt: null }), now)).toBe('unchecked');
  });

  it('an access token about to expire is not proven, so not ok', () => {
    expect(loginHealth(base({ accessExpiresAt: iso(5 * MIN) }), now)).toBe('unchecked');
    expect(loginHealth(base({ accessExpiresAt: iso(-MIN) }), now)).toBe('unchecked');
  });

  it('never reads ok for a login whose refresh token expired, and the proof agrees', () => {
    const input = base({ refreshExpiresAt: iso(-MIN) });
    expect(loginHealth(input, now)).toBe('rejected');
    expect(accountProof({ ...input, state: 'enabled', accessExpiresAt: input.accessExpiresAt }, now)).toEqual({ proven: false, gap: 'login_required' });
  });

  it('never treats an OAuth head with unknown expiry as an API key', () => {
    const payload = { ...base(), accessExpiresAt: null };
    expect(loginHealth({ ...payload, ...proofInput('enabled', { ...payload, credentialKind: 'claude_oauth' }) }, now)).toBe('unchecked');
    expect(loginHealth({ ...payload, ...proofInput('enabled', { ...payload, credentialKind: 'api_key' }) }, now)).toBe('ok');
  });
});

describe('hostLoginRejectionHost', () => {
  it('reads the host from the reason the server wrote, and nothing else', () => {
    expect(hostLoginRejectionHost(hostLoginRejectionReason('host01.example.org', '2026-11-29T07:54:00Z'))).toBe('host01.example.org');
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
