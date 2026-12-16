import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RouteContext } from '../../../src/routes/index.js';
import { companionQuotas } from '../../../src/services/companion/quotas.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
vi.mock('../../../src/services/quota-observation.js', () => ({ quotaSnapshot: async () => null }));

const fleet = vi.hoisted(() => ({ state: { codex: true, claude: true, grok: true, kimi: true } }));
vi.mock('../../../src/services/engine-switch.js', () => ({
  readFleetEngineState: async () => fleet.state,
}));
vi.mock('../../../src/services/provider-accounts.js', () => ({
  ProviderAccountsService: class {
    async usage(_id: number, engine: string) {
      return {
        fetched_at: '2026-10-26T08:00:00Z',
        stale: false,
        secret: 'never disclose',
        short_used_percent: engine === 'claude' ? 12 : null,
        short_resets_at: null,
        short_limit_seconds: 18000,
        weekly_used_percent: engine === 'codex' ? 0 : null,
        weekly_resets_at: null,
        weekly_limit_seconds: 604800,
        ...(engine === 'grok'
          ? { current_window: { used_percent: 42, period: 'monthly', resets_at: '2026-11-01T00:00:00Z' } }
          : {}),
      };
    }
  },
}));

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));
function context(providerAccounts: Record<string, unknown>[]): RouteContext {
  const { db, close } = memoryOwner({ providerAccounts });
  open.push(close);
  return { db, keyring: {} } as unknown as RouteContext;
}

describe('companion quota projection', () => {
  it('keeps zero usage and provider window meanings, excludes removed accounts and private metadata', async () => {
    const rows = ['codex', 'claude', 'grok', 'kimi'].map((engine, index) => ({
      id: index + 1,
      engine,
      label: engine,
      state: 'enabled',
      credential: 'never disclose',
    }));
    rows.push({ id: 5, engine: 'codex', label: 'Removed', state: 'removed', credential: 'never disclose' });
    fleet.state = { codex: true, claude: true, grok: true, kimi: true };
    const result = await companionQuotas(context(rows));
    expect(result.engines.map((e) => e.engine)).toEqual(['codex', 'claude', 'grok', 'kimi']);
    expect(result.engines[0]!.accounts).toHaveLength(1);
    expect(result.engines[0]!.accounts[0]!.windows).toEqual([
      { kind: 'weekly', used_percent: 0, resets_at: null, limit_seconds: 604800 },
    ]);
    expect(result.engines[1]!.accounts[0]!.windows[0]).toMatchObject({
      kind: 'short',
      used_percent: 12,
      limit_seconds: 18000,
    });
    expect(result.engines[2]!).toMatchObject({
      enabled: true,
      accounts: [{ windows: [{ kind: 'monthly', used_percent: 42 }] }],
    });
    expect(JSON.stringify(result)).not.toContain('never disclose');
  });

  it('reads a refused window full, also one that has no reading (2026-12-16)', async () => {
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const marker = (window: string) => JSON.stringify({ at: new Date().toISOString(), until, window, source: 'provider_reset' });
    const rows = ['claude', 'grok'].map((engine, index) => ({ id: index + 1, engine, label: engine, state: 'enabled' }));
    fleet.state = { codex: true, claude: true, grok: true, kimi: true };
    const { db, close } = memoryOwner({
      providerAccounts: rows,
      versions: [
        { name: 'account_quota_exhausted_1', version: marker('long'), updatedAt: until },
        { name: 'account_quota_exhausted_2', version: marker('long'), updatedAt: until },
      ],
    });
    open.push(close);
    const result = await companionQuotas({ db, keyring: {} } as unknown as RouteContext);
    const windows = (engine: string) => result.engines.find((e) => e.engine === engine)!.accounts[0]!.windows;
    expect(windows('claude')).toEqual([
      expect.objectContaining({ kind: 'short', used_percent: 12 }),
      expect.objectContaining({ kind: 'weekly', used_percent: 100, resets_at: until }),
    ]);
    expect(windows('grok')).toEqual([expect.objectContaining({ kind: 'monthly', used_percent: 100 })]);
  });

  it('omits engines switched off fleet-wide, accounts included', async () => {
    const rows = ['codex', 'claude', 'grok', 'kimi'].map((engine, index) => ({ id: index + 1, engine, label: engine, state: 'enabled' }));
    fleet.state = { codex: true, claude: true, grok: false, kimi: false };
    const result = await companionQuotas(context(rows));
    expect(result.engines.map((e) => e.engine)).toEqual(['codex', 'claude']);
    expect(JSON.stringify(result)).not.toMatch(/grok|kimi/i);
  });
});
