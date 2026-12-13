/** An in-process control-plane owner over `db-fake`, seeded by table name. */
import * as schema from '../../src/db/schema.js';
import type { DeadlineQueue } from '../../src/control-plane/deadlines.js';
import type { ConnectionPresence } from '../../src/control-plane/presence.js';
import type { OwnerStateLimits } from '../../src/control-plane/state/limits.js';
import type { OwnerStateStore } from '../../src/control-plane/state/store.js';
import type { OwnerRuntime } from '../../src/control-plane/state/runtime.js';
import type { Database } from '../../src/db/client.js';
import { createBareDbFake, type DbFake } from './db-fake.js';
import { bindFakeOwner } from './test-owner.js';

export interface MemoryOwner {
  /** For services. Refuses writes outside the owner. */
  db: Database;
  /** The tables below it. */
  fake: DbFake;
  owner: OwnerRuntime;
  state: OwnerStateStore;
  deadlines: DeadlineQueue;
  presence: ConnectionPresence;
  close(): void;
}

export function memoryOwner(
  seed: Record<string, Record<string, unknown>[]> = {},
  limits?: Partial<OwnerStateLimits>,
): MemoryOwner {
  const fake = createBareDbFake(
    new Map(
      Object.entries(seed).map(([name, rows]) => [(schema as unknown as Record<string, unknown>)[name], structuredClone(rows)]),
    ),
  );
  const { handle, owner } = bindFakeOwner(fake, limits);
  return {
    db: handle as unknown as Database,
    fake,
    owner: owner.runtime,
    state: owner.runtime.state,
    deadlines: owner.deadlines,
    presence: owner.presence,
    close: owner.close,
  };
}

/** Rows the fake persisted for one table. */
export function persisted(fake: DbFake, table: unknown): Record<string, unknown>[] {
  return (fake.tables.get(table) ?? []) as Record<string, unknown>[];
}
