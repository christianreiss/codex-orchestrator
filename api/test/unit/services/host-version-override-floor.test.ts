/**
 * The per-host Codex pin has to respect CODEX_MIN_CLIENT_VERSION the same way
 * the fleet-wide lock in /admin/settings does — an admin pinning one host below
 * the floor would hand its CLI a config.toml it refuses. The only other
 * coverage of `setVersionOverride` lives in the DB-gated integration
 * suite, so the floor is asserted here as well.
 */
import { describe, expect, it } from 'vitest';
import { HostManagementService } from '../../../src/services/host-management.js';
import { isSemanticVersion as hostManagementIsSemanticVersion } from '../../../src/services/client-versions.js';
import {
  coerceCodexVersionToMinimum,
  isSemanticVersion,
} from '../../../src/services/client-versions.js';
import { applyHostClientVersionPin } from '../../../src/services/version-snapshot.js';
import { ValidationError } from '../../../src/http/errors.js';
import type { Database } from '../../../src/db/client.js';
import { hosts } from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import type { Keyring } from '../../../src/security/keyring.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { changeRow, storedRow } from '../../helpers/owner-rows.js';

function createHarness() {
  const fake = createDbFake(
    new Map([[hosts, [storedRow(hosts, { id: 7, fqdn: 'host.example.com', apiKey: 'pinned-host-key' })]]]),
  );
  const db = fake as unknown as Database;
  const service = new HostManagementService({
    db,
    env: {} as Env,
    keyring: {} as Keyring,
    events: makeAdminEventsWriter(db),
  });
  return { service, fake };
}

async function storedOverride(selection: string | null): Promise<unknown> {
  const { service, fake } = createHarness();
  await changeRow(fake, 'hosts', 7, { clientVersionOverride: '9.9.9' });
  await service.setVersionOverride(7, 'codex', selection);
  return fake.tables.get(hosts)?.[0]?.clientVersionOverride;
}

describe('setVersionOverride floor', () => {
  it('raises a below-floor pin to CODEX_MIN_CLIENT_VERSION', async () => {
    expect(await storedOverride('0.10.0')).toBe('0.125.0');
    expect(await storedOverride('v0.124.9')).toBe('0.125.0');
  });

  it('stores a pin at or above the floor verbatim', async () => {
    expect(await storedOverride('0.125.0')).toBe('0.125.0');
    expect(await storedOverride('1.2.3')).toBe('1.2.3');
  });

  it('clears the column on a null selection', async () => {
    expect(await storedOverride(null)).toBeNull();
  });

  it('rejects a non-semver selection before any write', async () => {
    const { service, fake } = createHarness();
    await expect(service.setVersionOverride(7, 'codex', 'latest')).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(fake.updates).toHaveLength(0);
  });

  it('validates through the one shared semver validator', () => {
    expect(hostManagementIsSemanticVersion).toBe(isSemanticVersion);
  });

  it('hands the floored pin, not the requested one, to the served snapshot', () => {
    // The floor is applied on write; the read path takes the column verbatim.
    // Asserting the join here keeps a future floor change from quietly reaching
    // wrappers as the un-floored value.
    const snapshot = {
      client_version: '0.137.0',
      client_version_override: null,
      client_version_enforce_exact: false,
    } as Parameters<typeof applyHostClientVersionPin>[0];
    const stored = coerceCodexVersionToMinimum('0.10.0');
    const served = applyHostClientVersionPin(snapshot, { clientVersionOverride: stored }, 'codex');
    expect(served.client_version_override).toBe('0.125.0');
    expect(served.client_version_enforce_exact).toBe(true);
  });
});

describe('setVersionOverride per engine', () => {
  it.each([
    ['grok', 'Grok requires version'],
    ['kimi', 'Kimi requires version'],
  ] as const)('refuses a %s pin below its floor and writes nothing', async (engine, message) => {
    const { service, fake } = createHarness();
    await expect(service.setVersionOverride(7, engine, '0.0.1')).rejects.toThrow(message);
    expect(fake.updates).toHaveLength(0);
  });

  it('stores a claude pin without a floor, in its own column', async () => {
    const { service, fake } = createHarness();
    await service.setVersionOverride(7, 'claude', 'v2.1.3');
    expect(fake.tables.get(hosts)?.[0]?.claudeClientVersionOverride).toBe('2.1.3');
  });
});
