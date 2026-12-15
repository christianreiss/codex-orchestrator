/**
 * An owner over a real MySQL schema for the board suites. Unlike `sqlOwner`
 * it keeps command receipts the way production does (`reserve` inside the
 * transaction, the result recorded at its end, a duplicate refused), so replay,
 * `command_id_conflict` and "a refused write leaves the key unused" are real.
 * Deadlines run on a manual clock the test advances.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import * as schema from '../../src/db/schema.js';
import type { Database } from '../../src/db/client.js';
import { scopedDatabase } from '../../src/db/fresh-read.js';
import {
  CommandExecutor,
  ReceiptAlreadyExistsError,
  type CommandPersistence,
  type CommandReceipt,
} from '../../src/control-plane/commands.js';
import { DeadlineQueue, type DeadlineClock } from '../../src/control-plane/deadlines.js';
import type { PersistenceTransaction } from '../../src/control-plane/persistence.js';
import { ConnectionPresence, bindOwnerPresence } from '../../src/control-plane/presence.js';
import { hydrateOwnerState } from '../../src/control-plane/state/hydrate.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../src/control-plane/state/runtime.js';
import type { OwnerStateSnapshot, PreparedOwnerState } from '../../src/control-plane/state/store.js';
import { BoardService } from '../../src/services/board/index.js';
import type { BoardActor } from '../../src/services/board/principal.js';
import { testKeyring } from './test-keyring.js';

/** A clock whose timers fire only when the test advances it. */
export class ManualClock implements DeadlineClock {
  private current: number;
  private timers = new Map<number, { at: number; run: () => void }>();
  private next = 1;
  constructor(start = Date.parse('2026-12-15T10:00:00.000Z')) {
    this.current = start;
  }
  now(): number {
    return this.current;
  }
  set(callback: () => void, delayMs: number): unknown {
    const id = this.next++;
    this.timers.set(id, { at: this.current + delayMs, run: callback });
    return id;
  }
  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  /** Moves time forward and runs every timer that fell due. */
  advance(ms: number): void {
    this.current += ms;
    for (const [id, timer] of [...this.timers].sort((a, b) => a[1].at - b[1].at))
      if (timer.at <= this.current) {
        this.timers.delete(id);
        timer.run();
      }
  }
}

export interface BoardOwner {
  db: Database;
  raw: Database;
  runtime: OwnerRuntime;
  presence: ConnectionPresence;
  deadlines: DeadlineQueue;
  clock: ManualClock;
  service: BoardService;
  receipts: Map<string, CommandReceipt>;
  close(): void;
}

export async function boardOwner(raw: Database): Promise<BoardOwner> {
  const clock = new ManualClock();
  const rethrow = (error: unknown): never => {
    throw error;
  };
  const { store } = await hydrateOwnerState(raw, { epoch: randomUUID(), sequence: 0n }, { keyring: testKeyring() });
  const receipts = new Map<string, CommandReceipt>();
  let staged: Map<string, CommandReceipt> | undefined;
  const key = (principal: string, id: string) => `${principal}\u0000${id}`;
  const persistence: CommandPersistence<PersistenceTransaction> = {
    async receipt(principal, id) {
      const found = receipts.get(key(principal, id));
      return found ? structuredClone(found) : undefined;
    },
    async transaction(run) {
      const pending = new Map<string, CommandReceipt>();
      staged = pending;
      try {
        await raw.transaction((tx) => run(tx as unknown as PersistenceTransaction));
        for (const [name, receipt] of pending) receipts.set(name, receipt);
      } finally {
        staged = undefined;
      }
    },
    async reserve(_tx, receipt) {
      if (receipt.replayClass === 'internal') return;
      const name = key(receipt.principal, receipt.id);
      if (receipts.has(name) || staged?.has(name)) throw new ReceiptAlreadyExistsError();
      staged?.set(name, structuredClone(receipt));
    },
    async record(_tx, receipt) {
      if (receipt.replayClass === 'internal') return;
      staged?.set(key(receipt.principal, receipt.id), structuredClone(receipt));
    },
  };
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state: store,
    persistence,
    assertOwner() {},
    loseOwner: rethrow,
    committed() {},
    notificationError: rethrow,
  });
  const deadlines = new DeadlineQueue(rethrow, clock);
  const presence = new ConnectionPresence(rethrow);
  const runtime: OwnerRuntime = {
    state: store,
    deadlines,
    assertOwner() {},
    execute: (command) => executor.execute(command),
  };
  bindOwnerPresence(runtime, presence);
  const db = scopedDatabase(raw);
  bindOwnerRuntime(db, runtime);
  const service = new BoardService({ db, runtime, now: () => clock.now() });
  return {
    db,
    raw,
    runtime,
    presence,
    deadlines,
    clock,
    service,
    receipts,
    close() {
      presence.close();
      deadlines.close();
    },
  };
}

/** A project row in SQL; create the owner afterwards so it hydrates it. */
export async function seedProject(raw: Database, slug = `board-${randomUUID().slice(0, 8)}`): Promise<{ id: number; slug: string }> {
  const now = '2026-12-15T09:00:00.000Z';
  const [inserted] = await raw.insert(schema.coordProjects).values({ slug, latestEventSeq: 0, createdAt: now, updatedAt: now });
  return { id: Number(inserted.insertId), slug };
}

/** Removes a project's rows from every board table and its events. */
export async function dropProject(raw: Database, projectId: number): Promise<void> {
  const boards = await raw.select({ id: schema.boardBoards.id }).from(schema.boardBoards).where(sql`${schema.boardBoards.projectId} = ${projectId}`);
  for (const { id } of boards) {
    for (const table of [schema.boardColumns, schema.boardCards, schema.boardCardDeps, schema.boardLabels, schema.boardLeases, schema.boardEvidence, schema.boardComments])
      await raw.delete(table).where(sql`board_id = ${id}`);
  }
  await raw.delete(schema.boardBoards).where(sql`project_id = ${projectId}`);
  await raw.delete(schema.coordProjectEvents).where(sql`project_id = ${projectId}`);
  await raw.delete(schema.coordProjects).where(sql`id = ${projectId}`);
}

export const managerActor: BoardActor = Object.freeze({
  principalId: 'admin:1',
  kind: 'admin',
  role: 'manage',
  channel: 'console',
  display: 'Manager',
});

export const participantActor: BoardActor = Object.freeze({
  principalId: 'admin:2',
  kind: 'admin',
  role: 'participate',
  channel: 'console',
  display: 'Participant',
});

/** An agent actor; with `attach`, a proven native instance attached on the owner's presence. */
export function agentActor(owner: Pick<BoardOwner, 'presence'>, options: { attach?: boolean; name?: string } = {}) {
  const sessionId = randomUUID(),
    instance = randomUUID(),
    address = randomUUID();
  let live: { detach(): void } | undefined;
  const attach = () => {
    live = owner.presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'agent',
      scope: { topic: 'session', session_id: sessionId, binding_generation: 1, native_instance_id: instance },
    });
  };
  if (options.attach) attach();
  const actor: BoardActor = Object.freeze({
    principalId: `agent:${address}`,
    kind: 'agent',
    role: 'agent',
    channel: 'mcp',
    display: options.name ?? 'Agent',
    binding: Object.freeze({
      hostId: 1,
      sessionId,
      bindingGeneration: 1,
      nativeInstanceId: options.attach ? instance : null,
      worktreePath: '/work',
    }),
  });
  return {
    actor,
    attach,
    detach: () => {
      live?.detach();
      live = undefined;
    },
  };
}

let counter = 0;
/** A fresh request id. */
export const rid = () => `req-${Date.now().toString(36)}-${(counter++).toString(36)}-${randomUUID().slice(0, 8)}`;
