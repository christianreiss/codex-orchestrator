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
import { readFileSync } from 'node:fs';
import { bankedResetReadKey } from '../../../src/services/banked-resets/store.js';
import { bankedResetViews } from '../../../src/services/banked-resets/view.js';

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
  return { state, fake, db: fake as unknown as Database };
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

  it('stores the banked resets of the same answer, asked with the Claude Code User-Agent', async () => {
    const h = harness(seed());
    const week = new Date(at + 7 * 86_400_000 - HOUR).toISOString();
    const block = JSON.parse(readFileSync(new URL('../../fixtures/banked-resets/claude-cedar-ember-2026-12-01.json', import.meta.url), 'utf8'));
    const request = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ five_hour: null, seven_day: { utilization: 4, resets_at: week }, cedar_ember: block })),
    );
    setClaudeUsageFetch(request);
    const result = await readClaudeAccountUsage({ db: h.db, validation: validation(at + 4 * HOUR) }, 7);
    expect(result).toMatchObject({ outcome: 'read', bankedChanged: true });
    const [url, init] = request.mock.calls[0]!;
    expect(String(url)).toBe('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1');
    expect((init!.headers as Record<string, string>)['User-Agent']).toMatch(/^claude-cli\/2\.1\.\d+ \(external, cli\)$/);
    const rows = [...h.state.snapshot().table('providerBankedResets').by('accountId', 7)];
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.source === 'server_read' && /^[0-9a-f]{64}$/.test(r.grantKey))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('grant-fable');
    expect(JSON.parse(h.state.snapshot().table('versions').get(bankedResetReadKey(7))!.version)).toMatchObject({
      eligible: true,
      source: 'server_read',
      weekly_resets_at: '2026-12-06T15:00:00.000Z',
    });
    const view = (await bankedResetViews(h.db, [7], at)).get(7)!;
    expect(view).toMatchObject({ available: 1, usable: 1, used: 3, next_expiry_at: '2027-03-09T07:59:00.000Z' });
    expect(view.grants[0]).toMatchObject({ kind: 'fable', state: 'usable' });
  });

  it('records a spent reset with the weekly reset before and after', async () => {
    const h = harness(seed());
    const { applyBankedResetReading } = await import('../../../src/services/banked-resets/store.js');
    const grant = { id: 'grant-x', label: 'One full limit reset', resets_total: 1, starts_at: new Date(at - 48 * HOUR).toISOString(), ends_at: new Date(at + 240 * HOUR).toISOString(), clears: ['seven_day'], usable_now: true, use_requires_limit: false };
    const { parseCedarEmber } = await import('../../../src/services/banked-resets/claude.js');
    const before = parseCedarEmber({ eligible: true, weekly_resets_at: '2026-12-06T15:00:00Z', grants: [{ ...grant, resets_left: 1 }] })!;
    const after = parseCedarEmber({ eligible: true, weekly_resets_at: '2026-12-06T15:00:00Z', grants: [{ ...grant, resets_left: 0, usable_now: false }] })!;
    const first = await applyBankedResetReading(h.db, { accountId: 7, engine: 'claude', status: before, source: 'host', hostId: 1, at });
    expect(first).toMatchObject({ changed: true, spent: [] });
    expect(first.added).toHaveLength(1);
    const again = await applyBankedResetReading(h.db, { accountId: 7, engine: 'claude', status: before, source: 'host', hostId: 1, at: at + HOUR });
    expect(again).toMatchObject({ changed: false, spent: [], added: [] });
    const spent = await applyBankedResetReading(h.db, { accountId: 7, engine: 'claude', status: after, source: 'host', hostId: 1, at: at + 2 * HOUR });
    expect(spent.changed).toBe(true);
    expect(spent.spent).toEqual([
      expect.objectContaining({ kind: 'weekly', resets_left_before: 1, resets_left: 0, weekly_resets_at_before: '2026-12-06T15:00:00.000Z', weekly_resets_at: '2026-12-06T15:00:00.000Z' }),
    ]);
    const row = [...h.state.snapshot().table('providerBankedResets').by('accountId', 7)][0]!;
    expect(row).toMatchObject({ resetsLeft: 0, firstSeenAt: new Date(at).toISOString() });
  });
  it('stores only changes and reconstructs last observation and spend across hosts, gaps and delayed reports', async () => {
    const h = harness(seed());
    const { applyBankedResetReading, readBankedResets } = await import('../../../src/services/banked-resets/store.js');
    const { grantKey, parseCedarEmber } = await import('../../../src/services/banked-resets/claude.js');
    const grants = [{ id: 'a', resets_left: 2 }, { id: 'b', resets_left: 1 }];
    const report = (offset: number, status: Record<string, unknown>, hostId: number | null = 1) =>
      applyBankedResetReading(h.db, { accountId: 7, engine: 'claude', source: hostId === null ? 'server_read' : 'host', hostId,
        at: at + offset, status: parseCedarEmber(status)! });
    const writes = (table: unknown) => h.fake.inserts.filter((v) => v.table === table).length;
    const listed = (gs: unknown[]) => ({ eligible: true, grants: gs });
    await report(0, listed(grants));
    expect(writes(schema.providerBankedResets)).toBe(2);
    expect((await report(1, listed(grants), null)).changed).toBe(false);
    expect(writes(schema.providerBankedResets)).toBe(2);
    expect(writes(schema.versions)).toBe(2);
    const current = await readBankedResets(h.db, [7]);
    expect(current.rows.map((r) => [r.lastSeenAt, r.hostId, r.source])).toEqual(
      grants.map(() => [new Date(at + 1).toISOString(), null, 'server_read']));
    await report(2, { eligible: false, ineligible_reason: 'cli_version' }, 2);
    await report(3, listed([{ id: 'malformed' }]));
    expect((await readBankedResets(h.db, [7])).reads.get(7)).toMatchObject({
      checked_at: new Date(at + 2).toISOString(), eligible_at: new Date(at + 1).toISOString(),
    });
    expect((await report(4, listed([grants[0]!]), 2)).changed).toBe(true);
    expect(writes(schema.providerBankedResets)).toBe(3);
    const gone = (await readBankedResets(h.db, [7])).rows.find((r) => r.grantKey === grantKey('b'));
    expect(gone).toMatchObject({ firstSeenAt: new Date(at).toISOString(), lastSeenAt: new Date(at + 1).toISOString(), hostId: null, source: 'server_read' });
    expect((await bankedResetViews(h.db, [7], at + 4)).get(7)!.grants.find((r) => r.grant_key === grantKey('b'))?.state).toBe('gone');
    expect((await report(3, listed(grants))).changed).toBe(false);
    expect(writes(schema.providerBankedResets)).toBe(3);
    const again = await report(5, listed([{ id: 'a', resets_left: 1 }, grants[1]!]), 2);
    expect(again).toMatchObject({ changed: true, added: [], spent: [{ grant_key: grantKey('a'), resets_left_before: 2, resets_left: 1 }] });
    await report(5, listed(grants));
    expect(writes(schema.logs)).toBe(1);
    expect((await readBankedResets(h.db, [7])).rows.find((r) => r.grantKey === grantKey('a'))?.resetsLeft).toBe(1);
  });
});
