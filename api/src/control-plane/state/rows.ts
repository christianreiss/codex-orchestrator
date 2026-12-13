import { recordMessagingRowChange } from './messaging-totals.js';
import { and, eq, getTableColumns, type SQL } from 'drizzle-orm';
import type { AnyMySqlColumn, AnyMySqlTable } from 'drizzle-orm/mysql-core';
import * as schema from '../../db/schema.js';
import { stateKeyFields, type OwnedTableName, type Row, type StateRow } from './catalog.js';
import type { OwnerMutationContext } from './runtime.js';
import { canonicalCommand, type Json } from '../commands.js';

type RowKey = string | number | bigint | readonly (string | number | bigint)[];

/** Explicit row persistence used by domain commands, never a SQL query adapter. */
function identity<K extends OwnedTableName>(name: K, row: Readonly<StateRow<K>>): SQL {
  const columns: Record<string, AnyMySqlColumn> = getTableColumns(schema[name]);
  const values = row as Record<string, unknown>;
  return and(...stateKeyFields(name).map((field) => eq(columns[field]!, values[field])))!;
}

export function stageUpdate<K extends OwnedTableName>(
  context: OwnerMutationContext,
  name: K,
  key: RowKey,
  patch: Partial<Row<K>>,
): Readonly<StateRow<K>> {
  // Point reads: composing the whole table here would make every staged write cost O(table).
  const previous = context.draft.get(name, key);
  if (!previous) throw new Error(`Cannot update missing owned row ${name}`);
  for (const field of stateKeyFields(name))
    if (
      Object.hasOwn(patch, field) &&
      (patch as Record<string, unknown>)[field] !== (previous as Record<string, unknown>)[field]
    )
      throw new Error('Owned row identity cannot change');
  if (name === 'agentBusMessages' || name === 'agentMessages')
    recordMessagingRowChange(
      context.draft,
      name,
      previous as unknown as { status: string },
      { ...previous, ...patch } as unknown as { status: string },
    );
  context.draft.upsert(name, { ...previous, ...patch } as StateRow<K>);
  if (context.persistence === 'volatile') return context.draft.get(name, key)!;
  context.write(async (tx) => {
    await tx
      .update(schema[name] as AnyMySqlTable)
      .set(patch)
      .where(identity(name, previous));
  });
  return context.draft.get(name, key)!;
}

function sameField(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  // JSON columns: MySQL hands them back with its own key order.
  try {
    return canonicalCommand(a as Json) === canonicalCommand(b as Json);
  } catch {
    return false;
  }
}

/**
 * `stageUpdate` for a patch that may restate what the row already holds: only
 * the fields that differ are staged, and `updatedAt` only alongside one of them.
 * A patch that changes nothing stages nothing, so a command made of such patches
 * needs no transaction and publishes no state change.
 */
export function stageChanges<K extends OwnedTableName>(
  context: OwnerMutationContext,
  name: K,
  key: RowKey,
  patch: Partial<Row<K>>,
): Readonly<StateRow<K>> {
  const previous = context.draft.get(name, key);
  if (!previous) throw new Error(`Cannot update missing owned row ${name}`);
  const changed: Record<string, unknown> = {};
  let any = false;
  for (const [field, value] of Object.entries(patch)) {
    if (field === 'updatedAt' || sameField(value, (previous as Record<string, unknown>)[field])) continue;
    changed[field] = value;
    any = true;
  }
  if (!any) return previous;
  if (Object.hasOwn(patch, 'updatedAt')) changed.updatedAt = (patch as Record<string, unknown>).updatedAt;
  return stageUpdate(context, name, key, changed as Partial<Row<K>>);
}

/** Caller also stages every affected FK cascade or SET NULL projection. */
export function stageDelete<K extends OwnedTableName>(
  context: OwnerMutationContext,
  name: K,
  key: RowKey,
): boolean {
  const previous = context.draft.get(name, key);
  if (!previous) return false;
  if (name === 'agentBusMessages' || name === 'agentMessages')
    recordMessagingRowChange(context.draft, name, previous as unknown as { status: string }, null);
  context.draft.remove(name, key);
  if (context.persistence === 'volatile') return true;
  context.write(async (tx) => {
    await tx.delete(schema[name]).where(identity(name, previous));
  });
  return true;
}
