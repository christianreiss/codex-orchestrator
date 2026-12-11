import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../../src/services/chatty/tools.js';
const mocks = vi.hoisted(() => ({
  retentionStatus: vi.fn(),
  saveRetentionPolicy: vi.fn(),
  previewRetention: vi.fn(),
  requestRetentionRun: vi.fn(),
  retentionRun: vi.fn(),
}));
vi.mock('../../../src/services/server-retention/admin.js', () => mocks);
import { retentionTools } from '../../../src/services/chatty/retention-tools.js';
const context = { db: {}, env: {}, keyring: {}, actor: { userId: 37, sessionId: 81 } } as ToolContext;
const tool = (name: string) => retentionTools().find((t) => t.name === name)!;
const id = 'e4007300-d648-48ef-94c5-f3ebce079831';
const revision = 'a'.repeat(64);
beforeEach(() => vi.clearAllMocks());
describe('retention administration tools', () => {
  it('requires explicit confirmation for every mutation with the owning capability', () => {
    const tools = retentionTools();
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const t of tools) {
      expect(t.capability).toBe(`settings.${t.write ? 'manage' : 'read'}`);
      expect(t.confirm).toBe(t.write);
      if (t.write) expect(t.snapshot).toBeTypeOf('function');
      expect(() => t.parse({ unexpected: true })).toThrow();
    }
  });
  it('rejects invalid bounds and missing concurrency revisions', () => {
    expect(() =>
      tool('server_retention_policy_set').parse({
        policy: { audit_days: 0, history_hours: 24, quota_days: 7, armed: true },
        expected_revision: revision,
      }),
    ).toThrow();
    expect(() => tool('server_retention_run').parse({ client_request_id: id })).toThrow();
  });
  it('snapshots policy/revision/run while excluding observation clocks and due flags', async () => {
    const policy = { audit_days: 14, history_hours: 24, quota_days: 7, armed: true },
      run = { id, status: 'running' };
    mocks.retentionStatus.mockReturnValue({
      policy,
      revision,
      run,
      observed_at: 'later',
      obligations: [{ due: true }],
    });
    expect(
      await tool('server_retention_run').snapshot!(context, {
        client_request_id: id,
        expected_revision: revision,
      }),
    ).toEqual({ policy, revision, run });
    expect(mocks.requestRetentionRun).not.toHaveBeenCalled();
  });
  it('returns asynchronous cleanup admission without claiming completed deletion', async () => {
    const accepted = { id, status: 'running', counts: {} };
    mocks.requestRetentionRun.mockResolvedValue(accepted);
    expect(
      await tool('server_retention_run').run(context, { client_request_id: id, expected_revision: revision }),
    ).toEqual(accepted);
    expect(mocks.requestRetentionRun).toHaveBeenCalledWith(context.db, {
      client_request_id: id,
      expected_revision: revision,
    });
    expect(tool('server_retention_run').description).toContain(
      'Acceptance does not prove deletion completed',
    );
  });
});
