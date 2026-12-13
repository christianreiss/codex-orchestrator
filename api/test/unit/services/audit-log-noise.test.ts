import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendAuditLog, LATEST_LOG_HEAD, persistAuditLog } from '../../../src/services/audit-log.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { logs } from '../../../src/db/schema.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';

const createdAt = '2026-12-12T08:00:00.000Z';
let memory: MemoryOwner;

beforeEach(() => {
  memory = memoryOwner();
});
afterEach(() => memory.close());

/** As a domain command writes its audit row: inside its own transaction. */
const persistInCommand = (row: typeof logs.$inferInsert) =>
  mutateOwnerState(memory.owner, {
    kind: 'test.audit',
    payload: null,
    prepare(ctx) {
      ctx.write((tx) => persistAuditLog(tx, row));
      return null;
    },
  });
const newestLog = () => memory.state.snapshot().setting(LATEST_LOG_HEAD);

describe('audit noise suppression', () => {
  it.each(['cron.update_reported', 'cron.update_available', 'agent_message.delivery', 'agent_message.completed'])(
    'does not persist redundant %s observations', async (action) => {
      await appendAuditLog(memory.db, { action, createdAt });
      await persistInCommand({ action, createdAt });
      expect(persisted(memory.fake, logs)).toEqual([]);
      expect(newestLog()).toBeNull();
    },
  );
  it.each(['auth.store', 'auth.validate', 'agent_message.ambiguous', 'agent_message.dead', 'admin.host.insecure_extend'])(
    'retains %s audit records', async (action) => {
      await appendAuditLog(memory.db, { action, createdAt });
      await persistInCommand({ action, createdAt });
      expect(persisted(memory.fake, logs)).toEqual([
        expect.objectContaining({ action, createdAt }),
        expect.objectContaining({ action, createdAt }),
      ]);
      expect(newestLog()).toBe(createdAt);
    },
  );
  it('refuses a row outside the command that owns it', async () => {
    await expect(persistAuditLog(memory.db, { action: 'auth.store', createdAt })).rejects.toThrow(
      'Audit writes require the current owner transaction',
    );
    expect(persisted(memory.fake, logs)).toEqual([]);
  });
});
