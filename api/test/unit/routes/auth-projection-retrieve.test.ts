/**
 * Characterization: `POST /auth` retrieve for the two server-refreshed engines
 * (Grok, Kimi), startup (`metadata_only`) form. The answer for a host with no
 * account yet is recorded as a golden so that the shared retrieve helper keeps
 * both engines' wire shape.
 */
import { describe, expect, it } from 'vitest';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { authPayloads, authEntries, hostAuthDigests, hostAuthStates, hosts as hostsTable, versions as versionsTable } from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';

const env = {
  INSTALLATION_ID: 'inst',
  ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  INSECURE_GRACE_MINUTES: 60,
  STATIC_ROOT: '',
  PUBLIC_BASE_URL: 'https://o.example',
} as unknown as Parameters<typeof buildHostApiTestApp>[0]['env'];

const keyring = Keyring.fromEnv({
  ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
} as unknown as Parameters<typeof Keyring.fromEnv>[0]);

function hostRow(apiKey: string): Record<string, unknown> {
  return {
    id: 1, fqdn: 'host.example', apiKey, apiKeyHash: hashApiKey(apiKey), apiKeyEnc: null, status: 'active',
    secure: 1, allowRoamingIps: 0, reverseDnsMode: null, apiCalls: 0,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', engines: 'codex,claude,grok,kimi',
    vip: 0, curlInsecure: 0, browserosMcpEnabled: 0, browserAccess: 1, configVersion: 0, wrapperCanary: 0, internalRole: null,
    lastRefresh: null, authDigest: null, ip4: null, ip6: null, insecureEnabledUntil: null, insecureGraceUntil: null,
    insecureWindowMinutes: null, insecureRequestedAt: null, lanePreference: null, modelOverride: null,
    reasoningEffortOverride: null, autoUpdateOverride: 0, lastCronCheck: null, claudeLastRefresh: null,
    claudeClientVersion: null, claudeClientVersionOverride: null, claudeWrapperVersion: null, claudeAuthDigest: null,
    claudeModelOverride: null, claudeReasoningEffortOverride: null, clientVersion: null, clientVersionOverride: null,
    wrapperVersion: null, agentsDocumentIdOverride: null,
  };
}

describe('POST /auth retrieve metadata_only (Grok, Kimi)', () => {
  it.each(['grok', 'kimi'])('answers %s with no account the same way as recorded', async (engine) => {
    const apiKey = `sk-projection-${engine}`;
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    for (const t of [versionsTable, authPayloads, authEntries, hostAuthDigests, hostAuthStates]) db.tables.set(t, []);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/auth',
        headers: { authorization: `Bearer ${apiKey}`, 'x-engine': engine },
        payload: { command: 'retrieve', metadata_only: true },
      });
      const body = JSON.parse(res.body) as Record<string, unknown>;
      // Volatile parts: the version snapshot and the host block (timestamps).
      const data = { ...(body.data as Record<string, unknown>), versions: undefined, host: undefined };
      const stable = { status: res.statusCode, keys: Object.keys(data), data };
      await expect(JSON.stringify(stable, null, 2)).toMatchFileSnapshot(`./__golden__/auth-projection-${engine}.json`);
    } finally {
      await app.close();
    }
  });
});
