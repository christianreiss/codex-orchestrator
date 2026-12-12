import { setOwnedKimiState } from '../control-plane/streams/canonical-state.js';
import { kimiAuthRefreshState } from '../db/schema.js';
import { kimiDeviceHeaders, kimiProjectionMetadata, normalizeKimiAuth, projectKimiAuth, projectKimiRunnerAuth, selectKimiCredential, type KimiCredential } from './kimi-auth.js';
import { withKimiAccountLock } from './kimi-auth-lock.js';
import { createRefreshOwner, type AuthOwnerDeps, type RefreshProvider } from './refresh-owner.js';

const kimi: RefreshProvider<KimiCredential> = {
  engine: 'kimi',
  label: 'Kimi',
  table: kimiAuthRefreshState,
  stateTable: 'kimiAuthRefreshState',
  setState: setOwnedKimiState,
  withLock: withKimiAccountLock,
  defaultMinValiditySeconds: 0,
  select: selectKimiCredential,
  renewBelowSeconds: (credential, minValidity) => Math.max(minValidity, 300, credential.expiresIn / 2),
  endpoint: (auth) => `${String(auth.oauth_host)}/api/oauth/token`,
  headers: (auth) => kimiDeviceHeaders(String(auth.device_id)),
  renewed(answer, { auth, credential, receivedAt, lastRefresh }) {
    const expiresIn = Number(answer.expires_in);
    if (typeof answer.access_token !== 'string' || answer.access_token.trim().length < 8 || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error('invalid response');
    // Kimi rotates on every use: without a new refresh token the login is gone.
    if (typeof answer.refresh_token !== 'string' || !answer.refresh_token.trim()) throw new Error('missing rotated refresh token');
    return normalizeKimiAuth({
      ...auth,
      last_refresh: lastRefresh,
      kimi_code: { ...credential.native, access_token: answer.access_token, refresh_token: answer.refresh_token, expires_in: expiresIn, expires_at: Math.floor(Date.parse(receivedAt) / 1000) + expiresIn },
    }, true);
  },
  hostProjection: projectKimiAuth,
  runnerProjection: projectKimiRunnerAuth,
  projectionMetadata: kimiProjectionMetadata,
  verify: (runner) => runner.verifyKimi?.bind(runner),
  stage: (store, auth, base) => store.recordKimiRefreshCandidate(auth, base),
  promote: (store, payloadId, base) => store.promoteKimiRefreshCandidate(payloadId, base),
};

/** Only this owner spends Kimi refresh credentials. Neither hosts nor the runner receive them. */
export const createKimiAuthOwner = (deps: AuthOwnerDeps) => createRefreshOwner(deps, kimi);
