import { describe, expect, it } from 'vitest';
import { versions } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { draftEngine } from '../../../src/services/account-task.js';
import type { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import type { RunnerValidationService } from '../../../src/services/runner-validation.js';
import type { Engine } from '../../../src/util/engine.js';
import { createDbFake } from '../../helpers/db-fake.js';

function pick(leasable: Partial<Record<Engine, number>>, heads: Engine[] = [], disabled: Engine[] = []) {
  const db = createDbFake(new Map([[versions, disabled.map((engine) => ({ name: `${engine}_engine_disabled`, version: '1' }))]]));
  const accounts = { countLeasable: async (engine: Engine) => leasable[engine] ?? 0 } as unknown as ProviderAccountsService;
  const validation = {
    resolveCanonicalPayload: async (engine: Engine) => (heads.includes(engine) ? { id: 1 } : null),
  } as unknown as RunnerValidationService;
  return draftEngine(accounts, db as unknown as Database, validation);
}

describe('draftEngine', () => {
  it('drafts on Codex while it has an account', async () => {
    expect(await pick({ codex: 1, claude: 2 })).toBe('codex');
  });

  it('moves to Claude when Codex has no credential or is switched off', async () => {
    expect(await pick({ claude: 1 })).toBe('claude');
    expect(await pick({}, ['claude'])).toBe('claude');
    expect(await pick({ codex: 1, claude: 1 }, [], ['codex'])).toBe('claude');
  });

  it('keeps Codex, and its clear refusal, when neither engine can draft', async () => {
    expect(await pick({ grok: 1, kimi: 1 })).toBe('codex');
  });
});
