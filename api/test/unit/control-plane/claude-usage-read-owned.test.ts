import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { CommandExecutor } from '../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { OwnerStateSnapshot, OwnerStateStore, type PreparedOwnerState } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../src/control-plane/persistence.js';
import type { Database } from '../../../src/db/client.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { claudeUsageReadObligations } from '../../../src/ops/provider-obligations.js';
import {
  claudeUsageReadKey,
  readClaudeAccountUsage,
  setClaudeUsageFetch,
} from '../../../src/services/claude-usage-read.js';
import { forgetClaudeReadingConfirmations } from '../../../src/services/claude-usage.js';
import { RESET_READ_GRACE_MS } from '../../../src/services/account-selection.js';
import type { RunnerValidationService } from '../../../src/services/runner-validation.js';

const HOUR = 3_600_000;
const queues: DeadlineQueue[] = [];
afterEach(() => {
  queues.splice(0).forEach((q) => q.close());
  setClaudeUsageFetch(null);
  forgetClaudeReadingConfirmations();
});

/** The in-memory owner runtime the production worker runs on (as in daemon-owned.test.ts). */
function harness(seed: Record<string, Record<string, unknown>[]>) {
  const fake = createDbFake(
    new Map(
      Object.entries(seed).map(([name, values]) => [(schema as unknown as Record<string, unknown>)[name], structuredClone(values)]),
    ),
  );
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed));
  const deadlines = new DeadlineQueue((e) => {
    throw e;
  });
  queues.push(deadlines);
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(e) {
      throw e;
    },
    committed() {},
    notificationError(e) {
      throw e;
    },
    persistence: {
      async receipt() {
        return undefined;
      },
      async transaction(run) {
        await run(fake as unknown as PersistenceTransaction);
      },
      async record() {},
    },
  });
  const runtime: OwnerRuntime = { state, deadlines, assertOwner() {}, execute: (command) => executor.execute(command) };
  bindOwnerRuntime(fake, runtime);
  return { state, db: fake as unknown as Database };
}

/** The canonical head as the validation service hands it over; credentials are fixtures. */
function validation(expiresAt: number): RunnerValidationService {
  const auth = { claudeAiOauth: { accessToken: 'sk-ant-oat01-owned-fixture', refreshToken: 'sk-ant-ort01-owned', expiresAt } };
  return {
    resolveCanonicalPayload: async () => ({ id: 70, accountId: 7, engine: 'claude', verificationState: 'verified' }),
    canonicalAuthFromPayload: () => auth,
  } as unknown as RunnerValidationService;
}

describe('Claude usage read on the owner runtime', () => {
  const at = Date.now();
  const passed = new Date(at - 6 * HOUR).toISOString();
  const seed = () => ({
    versions: [{ name: 'agent_messaging_enabled', version: '1', updatedAt: new Date(at).toISOString() }],
    providerAccounts: [{ id: 7, engine: 'claude', label: 'Private', state: 'enabled', mergedIntoAccountId: null, payloadId: 70 }],
    claudeUsageSnapshots: [
      {
        id: 1, accountId: 7, hostId: 1, source: 'statusline', fiveHourUsedPercent: null, fiveHourResetsAt: null,
        sevenDayUsedPercent: 99, sevenDayResetsAt: passed, fetchedAt: new Date(at - 7 * HOUR).toISOString(),
        createdAt: new Date(at - 7 * HOUR).toISOString(),
      },
    ],
  });

  it('runs from the obligation to a stored server reading and re-arms at the new reset', async () => {
    const h = harness(seed());
    const [due] = claudeUsageReadObligations(h.state.snapshot());
    expect(due).toMatchObject({ key: '7', dueAt: Date.parse(passed) + RESET_READ_GRACE_MS });
    const week = new Date(at + 7 * 86_400_000 - HOUR).toISOString();
    const request = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ five_hour: null, seven_day: { utilization: 4, resets_at: week } })),
    );
    setClaudeUsageFetch(request);
    const result = await readClaudeAccountUsage({ db: h.db, validation: validation(at + 4 * HOUR) }, 7);
    expect(result.outcome).toBe('read');
    const rows = [...h.state.snapshot().table('claudeUsageSnapshots').by('accountId', 7)].sort((a, b) => b.id - a.id);
    expect(rows[0]).toMatchObject({ source: 'server_read', hostId: null, sevenDayUsedPercent: 4, sevenDayResetsAt: week });
    expect(JSON.parse(h.state.snapshot().table('versions').get(claudeUsageReadKey(7))!.version)).toMatchObject({ outcome: 'read', row_id: 1 });
    // The obligation moved to the new window's reset; nothing is asked again before it.
    const [next] = claudeUsageReadObligations(h.state.snapshot());
    expect(next!.dueAt).toBe(Date.parse(week) + RESET_READ_GRACE_MS);
    await expect(readClaudeAccountUsage({ db: h.db, validation: validation(at + 4 * HOUR) }, 7)).resolves.toEqual({ outcome: 'not_due' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retires the obligation on an expired access token until a new login', async () => {
    const h = harness(seed());
    const request = vi.fn<typeof fetch>();
    setClaudeUsageFetch(request);
    const result = await readClaudeAccountUsage({ db: h.db, validation: validation(at - HOUR) }, 7);
    expect(result.outcome).toBe('access_expired');
    expect(request).not.toHaveBeenCalled();
    expect(claudeUsageReadObligations(h.state.snapshot())).toEqual([]);
  });
});
