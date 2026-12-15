import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startAgedRecordsWorker } from '../../../src/ops/aged-records-worker.js';
import { ownerWorkerFixture } from '../../helpers/owner-worker.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('looks for old transfers, Git records and finished plans ten minutes after boot, then once a day', async () => {
  const f = await ownerWorkerFixture(), execute = vi.mocked(f.runtime.execute);
  const kinds = () => execute.mock.calls.map(([command]) => command.kind).sort();
  startAgedRecordsWorker(f.app, f.db);
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(kinds()).toEqual([]);
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect(kinds()).toEqual(['retention.git', 'retention.plans', 'retention.transfers']);
  await vi.advanceTimersByTimeAsync(23 * 3_600_000);
  expect(kinds()).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(2 * 3_600_000);
  expect(kinds()).toEqual(['retention.git', 'retention.git', 'retention.plans', 'retention.plans', 'retention.transfers', 'retention.transfers']);
  expect(f.error).not.toHaveBeenCalled();
  await f.close();
});

it('goes on one second after a batch that deleted something', async () => {
  const f = await ownerWorkerFixture(), execute = vi.mocked(f.runtime.execute);
  let batches = 2;
  execute.mockImplementation(async (command) => {
    if (command.kind !== 'retention.transfers' || !batches) return null;
    batches--;
    const at = new Date(0).toISOString(), id = `transfer-${batches}`;
    const draft = f.state.begin();
    draft.upsert('agentTransfers', { id, status: 'expired', purgedAt: at, updatedAt: at } as never);
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
    const prepared = await command.prepare(f.state.snapshot(), { ...f.state.revision(), sequence: f.state.revision().sequence + 1n });
    const tx = { delete: () => ({ where: () => Object.assign(Promise.resolve([{ affectedRows: 1 }]), { limit: async () => [{ affectedRows: 1 }] }) }) };
    await prepared.persist(tx as never);
    return null;
  });
  startAgedRecordsWorker(f.app, f.db);
  await vi.advanceTimersByTimeAsync(10 * 60_000 + 5_000);
  expect(execute.mock.calls.filter(([command]) => command.kind === 'retention.transfers')).toHaveLength(3);
  expect(f.error).not.toHaveBeenCalled();
  await f.close();
});
