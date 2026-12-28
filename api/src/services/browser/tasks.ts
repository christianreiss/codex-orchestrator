/**
 * Browser tasks: whose tabs are whose.
 *
 * Every run carries a task id Iris minted, and Neo (`tabs.scope: task`) shows a
 * run only that task's tabs. The row binds the id to the host and, when the
 * call carries one, the agent that opened it; anybody else gets the same answer
 * as for a task that does not exist.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, lt } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { browserTasks, type BrowserTask, type Host } from '../../db/schema.js';
import { NotFoundError } from '../../http/errors.js';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import { currentNativePrincipal } from '../../control-plane/state/native-principal.js';
import { mutateOwnerState, ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { nowIso } from '../../util/timestamp.js';
import type { BrowserSource } from './config.js';

/** Neo closes a task's idle tabs after 30 minutes; the row follows a day later. */
export const TASK_IDLE_MS = 24 * 3_600_000;
/** Closed rows stay this long for the console's "recently closed". */
export const TASK_KEEP_MS = 30 * 24 * 3_600_000;

export interface BrowserCaller {
  host: Host;
  addressId: string | null;
  agentName: string | null;
}

/** The id Neo knows the task by. The prefix keeps it apart from tasks a script creates. */
export const neoTaskId = (id: string) => `iris-${id}`;

export function browserCaller(db: Database, host: Host): BrowserCaller {
  const native = currentNativePrincipal();
  const snapshot = ownerRuntimeFor(db).state.snapshot();
  const session = native ? snapshot.sessions.get(native.sessionId) : undefined;
  const address = session?.hostId === host.id && session.agentBusAddressId ? snapshot.addresses.get(session.agentBusAddressId) : undefined;
  return { host, addressId: address?.id ?? null, agentName: address ? address.displayAlias || address.launchName || address.address : null };
}

export class BrowserTasks {
  constructor(private readonly db: Database) {}

  /** The table is cold, and after hydration every write runs inside an owner command. */
  private async write<T>(operation: (tx: PersistenceTransaction) => Promise<T>): Promise<T> {
    let committed!: T;
    await mutateOwnerState(ownerRuntimeFor(this.db), {
      kind: 'browser.write',
      payload: {},
      prepare(ctx) {
        ctx.write(async (tx) => {
          committed = await operation(tx);
        });
        return null;
      },
    });
    return committed;
  }

  async create(caller: BrowserCaller, name: string, source: BrowserSource): Promise<BrowserTask> {
    const at = nowIso();
    const row: BrowserTask = {
      id: randomUUID(), name, hostId: caller.host.id, addressId: caller.addressId, agentName: caller.agentName, source,
      status: 'open', runCount: 0, lastRunId: null, lastRunStatus: null, createdAt: at, updatedAt: at, closedAt: null,
    };
    await this.write((tx) => tx.insert(browserTasks).values(row));
    return row;
  }

  async byId(id: string): Promise<BrowserTask | null> {
    return (await this.db.select().from(browserTasks).where(eq(browserTasks.id, id)).limit(1))[0] ?? null;
  }

  owns(task: BrowserTask, caller: BrowserCaller): boolean {
    return task.hostId === caller.host.id && (task.addressId === null || task.addressId === caller.addressId);
  }

  async owned(id: string, caller: BrowserCaller): Promise<BrowserTask> {
    const task = await this.byId(id);
    if (!task || !this.owns(task, caller)) throw new NotFoundError('No such browser task of yours. Leave `task` out to open a new one.', 'browser_task_not_found');
    if (task.status !== 'open') throw new NotFoundError('This browser task is closed. Leave `task` out to open a new one.', 'browser_task_closed');
    return task;
  }

  async ran(task: BrowserTask, runId: string, status: string): Promise<void> {
    task.runCount += 1;
    await this.write((tx) => tx.update(browserTasks).set({ runCount: task.runCount, lastRunId: runId, lastRunStatus: status, updatedAt: nowIso() }).where(eq(browserTasks.id, task.id)));
  }

  async close(id: string): Promise<void> {
    const at = nowIso();
    await this.write((tx) => tx.update(browserTasks).set({ status: 'closed', updatedAt: at, closedAt: at }).where(eq(browserTasks.id, id)));
  }

  async list(limit = 100): Promise<BrowserTask[]> {
    return this.db.select().from(browserTasks).orderBy(desc(browserTasks.updatedAt)).limit(limit);
  }

  /** Closes what nobody used for a day and drops old closed rows; returns the closed ids. */
  async sweep(now = Date.now()): Promise<string[]> {
    const idle = await this.db.select({ id: browserTasks.id }).from(browserTasks)
      .where(and(eq(browserTasks.status, 'open'), lt(browserTasks.updatedAt, new Date(now - TASK_IDLE_MS).toISOString())));
    for (const row of idle) await this.close(row.id);
    const cutoff = new Date(now - TASK_KEEP_MS).toISOString();
    const old = await this.db.select({ id: browserTasks.id }).from(browserTasks)
      .where(and(eq(browserTasks.status, 'closed'), lt(browserTasks.updatedAt, cutoff))).limit(1);
    if (old.length) await this.write((tx) => tx.delete(browserTasks).where(and(eq(browserTasks.status, 'closed'), lt(browserTasks.updatedAt, cutoff))));
    return idle.map((row) => row.id);
  }
}
