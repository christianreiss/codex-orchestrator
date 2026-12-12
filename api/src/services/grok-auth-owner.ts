import { setOwnedGrokState } from '../control-plane/streams/canonical-state.js';
import { grokAuthRefreshState } from '../db/schema.js';
import { GROK_KEY_BOUND_MESSAGE, grokLoginKeyBound, grokNativeAuth, grokProjectionMetadata, GROK_OIDC_ISSUER, normalizeGrokAuth, projectGrokAuth, selectGrokCredential, type GrokCredential } from './grok-auth.js';
import { withGrokAccountLock } from './grok-auth-lock.js';
import { createRefreshOwner, type AuthOwnerDeps, type RefreshProvider } from './refresh-owner.js';

let discovery: { endpoint: string; until: number } | null = null;

async function discoverEndpoint(request: typeof fetch, deadline: number): Promise<string> {
  if (discovery && discovery.until > Date.now()) return discovery.endpoint;
  const response = await request(`${GROK_OIDC_ISSUER}/.well-known/openid-configuration`, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))) });
  if (!response.ok) throw new Error('discovery unavailable');
  const document = await response.json() as { issuer?: string; token_endpoint?: string };
  if (document.issuer !== GROK_OIDC_ISSUER || !document.token_endpoint || new URL(document.token_endpoint).origin !== GROK_OIDC_ISSUER) throw new Error('invalid issuer metadata');
  discovery = { endpoint: document.token_endpoint, until: Date.now() + 3600_000 };
  return discovery.endpoint;
}

const grok: RefreshProvider<GrokCredential> = {
  engine: 'grok',
  label: 'Grok',
  table: grokAuthRefreshState,
  stateTable: 'grokAuthRefreshState',
  setState: setOwnedGrokState,
  withLock: withGrokAccountLock,
  defaultMinValiditySeconds: 600,
  select: selectGrokCredential,
  renewBelowSeconds: (_credential, minValidity) => minValidity,
  // A key-bound (DPoP) login needs a proof this owner cannot make; a plain
  // grant would spend or strand it.
  refuse: (auth, credential) => (grokLoginKeyBound(auth, credential.native) ? { errorCode: 'key_bound_login', message: GROK_KEY_BOUND_MESSAGE } : null),
  endpoint: (_auth, request, deadline) => discoverEndpoint(request, deadline),
  renewed(answer, { auth, credential, receivedAt, lastRefresh }) {
    if (typeof answer.access_token !== 'string' || answer.access_token.trim().length < 8 || typeof answer.expires_in !== 'number' || !Number.isFinite(answer.expires_in) || answer.expires_in <= 0) throw new Error('invalid response');
    // An answer without a refresh token keeps the old one valid.
    if (answer.refresh_token !== undefined && (typeof answer.refresh_token !== 'string' || !answer.refresh_token.trim())) throw new Error('invalid refresh response');
    const native = structuredClone(grokNativeAuth(auth));
    native[credential.scope] = { ...credential.native, key: answer.access_token, refresh_token: answer.refresh_token ?? credential.refresh, create_time: receivedAt, expires_at: new Date(Date.parse(receivedAt) + answer.expires_in * 1000).toISOString(), auth_mode: 'oidc', oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: credential.clientId };
    return normalizeGrokAuth({ last_refresh: lastRefresh, grok_auth: native }, true);
  },
  hostProjection: projectGrokAuth,
  runnerProjection: projectGrokAuth,
  projectionMetadata: grokProjectionMetadata,
  verify: (runner) => runner.verifyGrok?.bind(runner),
  stage: (store, auth, base) => store.recordGrokRefreshCandidate(auth, base),
  promote: (store, payloadId, base) => store.promoteGrokRefreshCandidate(payloadId, base),
};

/** Only this owner spends Grok refresh credentials. Neither hosts nor the runner receive them. */
export const createGrokAuthOwner = (deps: AuthOwnerDeps) => createRefreshOwner(deps, grok);
