/**
 * The control-plane owner for tests. Production never runs a service without
 * one, so a test database must not either: `createBareDbFake` binds one by itself,
 * and a MySQL suite asks for one with `sqlOwner`.
 *
 * Both are the real `CommandExecutor` and `OwnerStateStore`. Only the parts
 * around them are missing: the database lock, stored receipts and the workers.
 */
import { randomUUID } from 'node:crypto';
import * as schema from '../../src/db/schema.js';
import { scopedDatabase } from '../../src/db/fresh-read.js';
import type { Database } from '../../src/db/client.js';
import { CommandExecutor } from '../../src/control-plane/commands.js';
import { ConnectionCredentials } from '../../src/control-plane/credentials.js';
import { DeadlineQueue } from '../../src/control-plane/deadlines.js';
import type { PersistenceTransaction } from '../../src/control-plane/persistence.js';
import { ConnectionPresence, bindOwnerPresence } from '../../src/control-plane/presence.js';
import { OWNED_TABLE_NAMES, type StateSeed } from '../../src/control-plane/state/catalog.js';
import type { OwnerStateLimits } from '../../src/control-plane/state/limits.js';
import { hydrateOwnerState } from '../../src/control-plane/state/hydrate.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../src/control-plane/state/runtime.js';
import { OwnerStateSnapshot, OwnerStateStore, type PreparedOwnerState } from '../../src/control-plane/state/store.js';
import { testKeyring } from './test-keyring.js';

type Executor = CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>;

const rethrow = (error: unknown): never => {
  throw error;
};

/** The owner itself. `load` runs at the first access, so a test can still fill its tables after binding. */
export function ownerOver(load: () => OwnerStateStore, transaction: (run: (tx: PersistenceTransaction) => Promise<void>) => Promise<void>) {
  let current: { state: OwnerStateStore; executor: Executor; credentials: ConnectionCredentials } | undefined;
  const deadlines = new DeadlineQueue(rethrow);
  const presence = new ConnectionPresence(rethrow);
  const open = () => {
    if (current) return current;
    const state = load();
    const executor: Executor = new CommandExecutor({
      state,
      assertOwner() {},
      loseOwner: rethrow,
      committed() {},
      notificationError: rethrow,
      persistence: { receipt: async () => undefined, transaction, record: async () => {} },
    });
    current = { state, executor, credentials: undefined as never };
    current.credentials = new ConnectionCredentials(runtime, presence, { session: 120_000, relay: 120_000 });
    return current;
  };
  const runtime: OwnerRuntime = {
    get state() {
      return open().state;
    },
    deadlines,
    assertOwner() {},
    execute: (command) => open().executor.execute(command),
  };
  bindOwnerPresence(runtime, presence);
  return {
    runtime,
    presence,
    deadlines,
    reset() {
      current?.credentials.close();
      current = undefined;
    },
    close() {
      // First the connections: their end is still observed by the owner.
      presence.close();
      current?.credentials.close();
      deadlines.close();
    },
  };
}

type FakeTables = { tables: Map<unknown, Record<string, unknown>[]> };

/**
 * Binds an owner to a `db-fake` and returns the handle services get. Its state
 * is read from the fake's tables when it is first used; rows a test adds later
 * need `fake.syncOwner()`. Like in production, the handle refuses writes
 * outside the owner.
 */
export function bindFakeOwner<T extends FakeTables>(fake: T, limits?: Partial<OwnerStateLimits>): { handle: T; owner: ReturnType<typeof ownerOver> } {
  const owner = ownerOver(
    () => {
      const seed: Record<string, unknown[]> = {};
      for (const name of OWNED_TABLE_NAMES) {
        const rows = fake.tables.get((schema as unknown as Record<string, unknown>)[name]);
        if (rows?.length) seed[name] = structuredClone(rows);
      }
      return new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as StateSeed), limits);
    },
    (run) => run(fake as unknown as PersistenceTransaction),
  );
  const handle = scopedDatabase(fake);
  bindOwnerRuntime(handle, owner.runtime);
  return { handle, owner };
}

export interface SqlOwner {
  /** Give this handle to services and routes. It refuses writes outside the owner, as in production. */
  db: Database;
  runtime: OwnerRuntime;
  presence: ConnectionPresence;
  /** Reads the tables again after the test changed them through its own handle. */
  sync(): Promise<void>;
  close(): void;
}

/**
 * An owner over a real MySQL schema. `raw` stays the test's own handle for
 * seeding and for checking stored rows; call `sync()` after seeding more.
 */
export async function sqlOwner(raw: Database): Promise<SqlOwner> {
  const read = async () =>
    (await hydrateOwnerState(raw, { epoch: randomUUID(), sequence: 0n }, { keyring: testKeyring() })).store;
  let store = await read();
  const owner = ownerOver(() => store, (run) => raw.transaction((tx) => run(tx as unknown as PersistenceTransaction)));
  const db = scopedDatabase(raw);
  bindOwnerRuntime(db, owner.runtime);
  return {
    db,
    runtime: owner.runtime,
    presence: owner.presence,
    async sync() {
      store = await read();
      owner.reset();
    },
    close: owner.close,
  };
}
