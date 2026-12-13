/**
 * Changes rows through the bound owner, as a service does: its state and the
 * stored tables move together, and caches tied to the old state see the change.
 */
import { getTableColumns, getTableName, SQL } from 'drizzle-orm';
import type { MySqlTable } from 'drizzle-orm/mysql-core';
import * as schema from '../../src/db/schema.js';
import type { OwnedTableName, Row } from '../../src/control-plane/state/catalog.js';
import { recordMessagingRowChange } from '../../src/control-plane/state/messaging-totals.js';
import { stageDelete, stageUpdate } from '../../src/control-plane/state/rows.js';
import { hostAuthFingerprint } from '../../src/services/agent-messaging/internals.js';
import { mutateOwnerState, requireOwnerRuntime } from '../../src/control-plane/state/runtime.js';
import { sha256Hex } from '../../src/security/hash.js';

export async function changeRow<K extends OwnedTableName>(db: object, name: K, key: string | number, patch: Partial<Row<K>>) {
  await mutateOwnerState(requireOwnerRuntime(db), {
    kind: 'test.row.change',
    payload: null,
    prepare(context) {
      stageUpdate(context, name, key, patch);
      return null;
    },
  });
}

export async function addRow<K extends OwnedTableName>(db: object, name: K, row: Row<K>) {
  await mutateOwnerState(requireOwnerRuntime(db), {
    kind: 'test.row.add',
    payload: null,
    prepare(context) {
      context.draft.upsert(name, row);
      recordMessagingRowChange(context.draft, name, null, row as never);
      context.write((tx) => tx.insert(schema[name]).values(row as never));
      return null;
    },
  });
}

export async function removeRow(db: object, name: OwnedTableName, key: string | number) {
  await mutateOwnerState(requireOwnerRuntime(db), {
    kind: 'test.row.remove',
    payload: null,
    prepare(context) {
      stageDelete(context, name, key);
      return null;
    },
  });
}

/** The whole row as MySQL would return it: a column the test leaves out gets its default, or null. */
export function storedRow<T extends MySqlTable>(table: T, values: Partial<T['$inferSelect']>): T['$inferSelect'] {
  const row: Record<string, unknown> = { ...values };
  for (const [name, column] of Object.entries(getTableColumns(table))) {
    if (row[name] !== undefined) continue;
    if (column.default !== undefined && !(column.default instanceof SQL)) row[name] = column.default;
    else if (!column.notNull) row[name] = null;
    else if (name === 'createdAt' || name === 'updatedAt') row[name] = '2026-01-01T00:00:00Z';
    else throw new Error(`${getTableName(table)}.${name} needs a value`);
  }
  return row as T['$inferSelect'];
}

/** An open agent session of one host, as a launch registers it. */
export function bridgeSession(
  id: string,
  token: string,
  host: { id: number; apiKey: string },
  values: Partial<Row<'agentSessions'>> = {},
): Row<'agentSessions'> {
  const at = new Date().toISOString();
  return storedRow(schema.agentSessions, {
    id,
    hostId: host.id,
    engine: 'codex',
    engineSessionId: `${id}-native`,
    username: 'worker',
    cwd: '/srv/work',
    invocationKind: 'interactive',
    bridgeTokenHash: sha256Hex(token),
    hostAuthFingerprint: hostAuthFingerprint(host as never),
    bridgeExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    bindingGeneration: 1,
    startedAt: at,
    heartbeatAt: at,
    ...values,
  } as never) as unknown as Row<'agentSessions'>;
}

/** A reachable agent address. */
export function busAddress(id: string, hostId: number, values: Partial<Row<'agentBusAddresses'>> = {}): Row<'agentBusAddresses'> {
  return storedRow(schema.agentBusAddresses, {
    id,
    address: `agent:${id}`.slice(0, 48),
    hostId,
    engine: 'codex',
    username: 'worker',
    cwd: '/srv/work',
    cwdHash: 'c'.repeat(64),
    enabled: 1,
    lastSeenAt: new Date().toISOString(),
    ...values,
  } as never) as unknown as Row<'agentBusAddresses'>;
}

/** A message on the bus between two addresses. */
export function busMessage(id: string, targetAddressId: string, values: Partial<Row<'agentBusMessages'>> = {}): Row<'agentBusMessages'> {
  const at = new Date().toISOString();
  return storedRow(schema.agentBusMessages, {
    id,
    dispatchOrder: 1,
    conversationId: `conversation-${id}`.slice(0, 36),
    sequence: 1,
    senderAddressId: 'sender',
    targetAddressId,
    sourceEngine: 'codex',
    targetEngine: 'codex',
    contentEnc: '',
    contentBytes: 0,
    clientMessageId: id,
    nextAttemptAt: at,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    createdAt: at,
    updatedAt: at,
    ...values,
  } as never) as unknown as Row<'agentBusMessages'>;
}
