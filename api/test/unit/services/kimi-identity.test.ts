import { afterEach, describe, expect, it } from 'vitest';
import { lookupKimiIdentity, setKimiIdentityFetch } from '../../../src/services/kimi-identity.js';

// The `/me` shape is confirmed against kimi-code itself, not the live API:
// packages/oauth/src/managed-userinfo.ts `parseManagedUserInfoPayload`
// (kimi-code 2.8.1, commit 62402f17) requires a non-empty top-level string
// `user_id` and reads an optional `email`. The server parser is more tolerant
// (safe-integer ids, a `data`/`user` envelope); anything without an id is
// `unavailable`, so enrollment keeps refusing with 503
// `account_identity_unavailable` rather than guessing.
let token = 0;
const auth = () => ({
  kimi_code: { access_token: `fixture-me-${++token}-access-token-123456789`, expires_at: Math.floor(Date.now() / 1000) + 600, expires_in: 600, scope: 'kimi-code', token_type: 'Bearer' },
  device_id: '0123456789abcdef0123456789abcdef',
  last_refresh: new Date(Date.now() - 1000).toISOString(),
  oauth_host: 'https://auth.kimi.com',
  base_url: 'https://api.kimi.com/coding/v1',
});
const answer = (body: unknown, status = 200) => {
  const seen: string[] = [];
  setKimiIdentityFetch((async (url: unknown) => {
    seen.push(String(url));
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  return seen;
};

describe('Kimi /me identity parser', () => {
  afterEach(() => setKimiIdentityFetch(null));

  it('reads the kimi-code managed user-info payload', async () => {
    // Fields kimi-code's parser ignores are ignored here too.
    const seen = answer({ user_id: 'd0c3f1a2-0000-4000-8000-000000000001', email: 'one@example.invalid', nickname: 'one', avatar: null });
    await expect(lookupKimiIdentity(auth())).resolves.toEqual({
      status: 'resolved',
      identity: { userId: 'd0c3f1a2-0000-4000-8000-000000000001', email: 'one@example.invalid', oauthHost: 'https://auth.kimi.com' },
    });
    expect(seen).toEqual(['https://api.kimi.com/coding/v1/me']);
  });

  it('tolerates an email-less payload, integer ids and a data or user envelope', async () => {
    answer({ user_id: 'u-1' });
    await expect(lookupKimiIdentity(auth())).resolves.toMatchObject({ status: 'resolved', identity: { userId: 'u-1', email: null } });
    answer({ user_id: 4711, email: 'n@example.invalid' });
    await expect(lookupKimiIdentity(auth())).resolves.toMatchObject({ status: 'resolved', identity: { userId: '4711' } });
    answer({ data: { user_id: 'u-2' } });
    await expect(lookupKimiIdentity(auth())).resolves.toMatchObject({ status: 'resolved', identity: { userId: 'u-2' } });
    answer({ user: { user_id: 'u-3', email: 'three@example.invalid' } });
    await expect(lookupKimiIdentity(auth())).resolves.toMatchObject({ status: 'resolved', identity: { userId: 'u-3', email: 'three@example.invalid' } });
  });

  it('treats a payload without a user id, and an outage, as unavailable', async () => {
    for (const body of [{}, { user_id: '' }, { user_id: '   ' }, { id: 'u-4' }, [], 'not json']) {
      answer(body);
      await expect(lookupKimiIdentity(auth())).resolves.toMatchObject({ status: 'unavailable' });
    }
    answer({ error: 'down' }, 503);
    await expect(lookupKimiIdentity(auth())).resolves.toEqual({ status: 'unavailable', reason: 'http_503' });
    answer({ error: 'expired' }, 401);
    await expect(lookupKimiIdentity(auth())).resolves.toEqual({ status: 'unidentifiable' });
  });
});
