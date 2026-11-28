import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexIdentityParts, codexIdentityValue, codexWorkspaceKey } from '../../../src/services/codex-identity.js';
import { kimiIdentityValue, lookupKimiIdentity, setKimiIdentityFetch } from '../../../src/services/kimi-identity.js';
import { providerIdentity } from '../../../src/services/provider-accounts.js';

const jwt = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Codex identity (workspace and seat)', () => {
  const seat = (user: string | null, workspace = 'ws-1') => ({
    tokens: {
      account_id: workspace,
      access_token: jwt({ exp: 1 }),
      id_token: user ? jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: workspace } }) : jwt({}),
    },
  });

  it('keys a login by workspace plus seat and keeps the workspace-only key for logins without a seat', () => {
    expect(codexIdentityParts(seat('user-a'))).toEqual({ workspace: 'ws-1', user: 'user-a' });
    expect(codexIdentityValue(seat('user-a'))).toBe('ws-1:user-a');
    expect(providerIdentity(seat('user-a'), 'codex')).toBe(sha('codex:ws-1:user-a'));
    expect(providerIdentity(seat('user-a'), 'codex')).not.toBe(providerIdentity(seat('user-b'), 'codex'));
    // Without a seat claim the key is the one every account had before seats.
    expect(providerIdentity(seat(null), 'codex')).toBe(sha('codex:ws-1'));
    expect(codexWorkspaceKey(seat('user-a'))).toBe(sha('codex:ws-1'));
  });

  it('falls back to user_id and the access token, accepts the raw_jwt object form and ignores API-key logins', () => {
    const fallback = { tokens: { account_id: 'ws-2', id_token: jwt({ 'https://api.openai.com/auth': { user_id: 'user-x' } }) } };
    expect(codexIdentityValue(fallback)).toBe('ws-2:user-x');
    const access = { tokens: { account_id: 'ws-3', access_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'user-y' } }) } };
    expect(codexIdentityValue(access)).toBe('ws-3:user-y');
    const object = { tokens: { account_id: 'ws-4', id_token: { raw_jwt: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'user-z' } }) } } };
    expect(codexIdentityValue(object)).toBe('ws-4:user-z');
    expect(codexIdentityValue({ OPENAI_API_KEY: 'sk-test' })).toBeNull();
    expect(codexIdentityValue({ tokens: { account_id: 'ws-5', id_token: 'not-a-jwt' } })).toBe('ws-5');
  });
});

describe('Kimi identity lookup', () => {
  afterEach(() => setKimiIdentityFetch(null));
  const login = (tag: string, extra: Record<string, unknown> = {}) => ({
    kimi_code: {
      access_token: `fixture-${tag}-access-token-123456789`,
      refresh_token: `fixture-${tag}-refresh-token-123456789`,
      expires_at: Math.floor(Date.now() / 1000) + 600,
      expires_in: 1800,
      scope: 'kimi-code',
      token_type: 'Bearer',
    },
    device_id: '3f9c5d7e-2a4b-4c6d-8e0f-1a2b3c4d5e6f',
    last_refresh: new Date().toISOString(),
    ...extra,
  });

  it('asks {base_url}/me with only the bearer, keys by OAuth host and user id, and caches the answer', async () => {
    const fetcher = vi.fn(async () => json({ user_id: 'u-1', email: 'one@example.invalid', user_level_name: 'Moderato' }));
    setKimiIdentityFetch(fetcher as unknown as typeof fetch);
    const lookup = await lookupKimiIdentity(login('a'));
    expect(lookup).toEqual({ status: 'resolved', identity: { userId: 'u-1', email: 'one@example.invalid', oauthHost: 'https://auth.kimi.com' } });
    if (lookup.status !== 'resolved') throw new Error('unreachable');
    expect(kimiIdentityValue(lookup.identity)).toBe('https://auth.kimi.com:u-1');
    await lookupKimiIdentity(login('a'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.kimi.com/coding/v1/me');
    expect(init.headers).toEqual({ Authorization: 'Bearer fixture-a-access-token-123456789', Accept: 'application/json' });
    expect(init.redirect).toBe('error');
    // The other region is another identity for the same user id.
    await lookupKimiIdentity(login('b', { base_url: 'https://api.kimi.ai/coding/v1', oauth_host: 'https://auth.kimi.ai' }));
    expect((fetcher.mock.calls as unknown as [string][])[1]?.[0]).toBe('https://api.kimi.ai/coding/v1/me');
  });

  it('tells a refusal from an outage and never sends the token to an unofficial origin', async () => {
    setKimiIdentityFetch((async () => json({}, 401)) as unknown as typeof fetch);
    expect(await lookupKimiIdentity(login('revoked'))).toEqual({ status: 'unidentifiable' });
    setKimiIdentityFetch((async () => json({}, 503)) as unknown as typeof fetch);
    expect(await lookupKimiIdentity(login('down'))).toEqual({ status: 'unavailable', reason: 'http_503' });
    setKimiIdentityFetch((async () => json({ email: 'no-id@example.invalid' })) as unknown as typeof fetch);
    expect(await lookupKimiIdentity(login('shape'))).toEqual({ status: 'unavailable', reason: 'profile_shape' });
    setKimiIdentityFetch((async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch);
    expect(await lookupKimiIdentity(login('offline'))).toEqual({ status: 'unavailable', reason: 'network' });
    const fetcher = vi.fn(async () => json({ user_id: 'u-1' }));
    setKimiIdentityFetch(fetcher as unknown as typeof fetch);
    expect(await lookupKimiIdentity(login('evil', { base_url: 'https://evil.example/coding/v1' }))).toEqual({ status: 'skipped' });
    expect(await lookupKimiIdentity(login('mixed', { base_url: 'https://api.kimi.com/coding/v1', oauth_host: 'https://auth.kimi.ai' }))).toEqual({ status: 'skipped' });
    expect(await lookupKimiIdentity({ kimi_code: { access_token: 'x' } })).toEqual({ status: 'skipped' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('is skipped in test runs without an injected transport', async () => {
    expect(await lookupKimiIdentity(login('plain'))).toEqual({ status: 'skipped' });
  });
});
