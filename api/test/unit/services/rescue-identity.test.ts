import { expect, it } from 'vitest';
import { rescueAccess, isRescueMediaHost, rescueHostId, rescueToken, verifyRescueToken } from '../../../src/services/rescue-identity.js';

it('projects access credentials without refresh tokens or unrelated account fields', () => {
  const tokens = { access_token: 'access', refresh_token: 'private', id_token: 'id' };
  expect(rescueAccess('codex', { tokens, OPENAI_API_KEY: 'private' })).toEqual({ access_token: 'access', id_token: 'id' });
  expect(rescueAccess('claude', { claudeAiOauth: { accessToken: 'access', refreshToken: 'private' } })).toEqual({ access_token: 'access' });
  expect(() => rescueAccess('codex', null)).toThrow();
});

it('reserves only named non-VIP insecure media', () => {
  for (const fqdn of ['rescue-owl', 'rescue-dalason', 'rescue-glacier']) {
    expect(isRescueMediaHost({ fqdn, secure: 0, vip: 0 })).toBe(true);
    expect(isRescueMediaHost({ fqdn, secure: 1, vip: 0 })).toBe(false);
    expect(isRescueMediaHost({ fqdn, secure: 0, vip: 1 })).toBe(false);
  }
  expect(isRescueMediaHost({ fqdn: 'ordinary-host', secure: 0, vip: 0 })).toBe(false);
});

it('issues exactly the token it verifies, for one host and one key', () => {
  // Pinned: media in the field carry this derivation.
  expect(rescueToken(7, 'fixture-key')).toBe('rescue1.7.2446ffdda888185d2ccf2483be56488439c63a2ecbd9e6d163aba03a1a05c751');
  const token = rescueToken(7, 'fixture-key');
  expect(rescueHostId(token)).toBe(7);
  expect(verifyRescueToken(7, 'fixture-key', token)).toBe(true);
  expect(verifyRescueToken(7, 'renewed-key', token)).toBe(false);
  expect(verifyRescueToken(8, 'fixture-key', token)).toBe(false);
});
