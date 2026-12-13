import { afterEach, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { engineDisabled, readFleetEngineState } from '../../../src/services/engine-switch.js';
import { chatGptUsageObligations, grokUsageObligations, kimiUsageObligations } from '../../../src/ops/provider-obligations.js';
import { accountPolicyObligations } from '../../../src/ops/account-policy-worker.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { ChatGptUsageService } from '../../../src/services/chatgpt-usage.js';
import type { Engine } from '../../../src/util/engine.js';

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));

const at = '2026-12-10T12:00:00.000Z';
function owner(engine: Engine, flag: string | null) {
  const memory = memoryOwner({
    providerAccounts: [1, 2].map((id) => storedRow(schema.providerAccounts, { id, engine, label: `a${id}`, state: 'enabled', payloadId: id, createdAt: at, updatedAt: at })),
    authPayloads: [1, 2].map((id) => storedRow(schema.authPayloads, { id, accountId: id, engine, lastRefresh: at, sha256: String(id).padStart(64, '0'), createdAt: at, verificationState: 'verified' })),
    versions: flag === null ? [] : [storedRow(schema.versions, { name: `${engine}_engine_disabled`, version: flag, updatedAt: at })],
  });
  open.push(memory.close);
  return memory;
}

describe('engine master switch, read from a snapshot', () => {
  it('reads every stored value the way the fleet switch does', async () => {
    for (const flag of [null, '', '0', '1', ' 1', '1 ', 'TRUE', 'True ', 'yes', 'ON', 'off', 'false', '2']) {
      const h = owner('kimi', flag);
      const snapshot = h.state.snapshot();
      expect(engineDisabled(snapshot, 'kimi'), String(flag)).toBe(!(await readFleetEngineState(h.db)).kimi);
    }
  });

  it('stops the usage polls of an engine switched off with a padded or upper-case value', () => {
    expect(grokUsageObligations(owner('grok', ' 1').state.snapshot())).toEqual([]);
    expect(kimiUsageObligations(owner('kimi', 'TRUE ').state.snapshot())).toEqual([]);
    expect(chatGptUsageObligations(owner('codex', ' yes').state.snapshot(), 60_000)).toEqual([]);
    // Enabled: the same accounts are polled.
    expect(grokUsageObligations(owner('grok', '0').state.snapshot())).toHaveLength(2);
  });

  it('keeps no policy pass for the pool of an engine switched off that way', () => {
    expect(accountPolicyObligations(owner('claude', ' 1').state.snapshot(), Date.parse(at))).toEqual([]);
    expect(accountPolicyObligations(owner('claude', '0').state.snapshot(), Date.parse(at))).toHaveLength(1);
  });

  it('stores no ChatGPT reading while Codex is switched off that way', async () => {
    const h = owner('codex', 'TRUE ');
    const service = new ChatGptUsageService(h.db, undefined, { accountId: 1, keyring: testKeyring() });
    const insert = (
      service as unknown as { insertSnapshot(v: Record<string, unknown>): Promise<{ id: number }> }
    ).insertSnapshot.bind(service);
    await expect(insert({ status: 'ok', fetchedAt: at, nextEligibleAt: at, createdAt: at })).rejects.toThrow(
      'Codex engine is disabled',
    );
  });
});
