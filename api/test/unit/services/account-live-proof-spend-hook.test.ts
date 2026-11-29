import { describe, expect, it } from 'vitest';
import { spendRefreshHook } from '../../../src/services/account-live-proof.js';
import type { SpendRefresh, SpendRefreshResult } from '../../../src/services/account-refresh-spend.js';

const hook = (result: SpendRefreshResult, seen: unknown[] = []) =>
  spendRefreshHook((async (...args: Parameters<SpendRefresh>) => { seen.push(args); return result; }) as SpendRefresh);

describe('refresh spend in the live proof', () => {
  it('maps a spent and probed refresh to proven and passes actor and trigger', async () => {
    const seen: unknown[] = [];
    expect(await hook({ ok: true }, seen)('claude', 8, { reason: 'drain', actor: 'admin@x', trigger: 'drain_start' })).toEqual({ ok: true, code: 'proven' });
    expect(seen).toEqual([['claude', 8, { actor: 'admin@x', trigger: 'drain_start' }]]);
  });

  it('maps every refusal without inventing a failure', async () => {
    const cases: Array<[SpendRefreshResult['ok'] extends true ? never : string, string]> = [
      ['login_rejected', 'rejected'],
      ['rotated_elsewhere', 'rotated_elsewhere'],
      ['runner_unavailable', 'unavailable'],
      ['holder_present', 'unverifiable'],
      ['unverifiable', 'unverifiable'],
    ];
    for (const [from, to] of cases) {
      const out = await hook({ ok: false, code: from as never, reason: from })('codex', 2, { reason: 'policy' });
      expect(out).toEqual({ ok: false, code: to, reason: from });
    }
  });
});
