import { coldClock, isColdFamily } from './cold.js';
import { DEFAULT_SERVER_RETENTION, type ServerRetentionPolicy } from './policy.js';
import { sql, type SQL } from 'drizzle-orm';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import type { OwnerWorkObligation } from '../../ops/owner-worker.js';
import { RETENTION_BATCH_YIELD_MS, SERVER_RETENTION_SECONDS } from './guards.js';
import { CHATTY_HISTORY_MS } from '../chatty/contracts.js';

const DAY = SERVER_RETENTION_SECONDS * 1000;
/** Each input is an overapproximation of a real retention branch. Eligibility
 * guards stay in the deletion command; this index never grants deletion authority. */
export const RETENTION_CLOCKS = {
  auditlogs: [], adminaudit: [], quota: [], receipts: [],
  turns: [],
  credentials: [
    { table: 'mcp_session_tokens', column: 'expires_at', delay: 0 },
    { table: 'admin_sessions', column: 'expires_at', delay: 0 },
    { table: 'provider_account_sessions', column: 'expires_at', delay: 0 },
  ],
  relays: [
    { table: 'agent_bus_relays', column: 'heartbeat_at', delay: DAY },
    { table: 'agent_bus_relays', column: 'token_expires_at', delay: 0 },
  ],
  conversations: [{ table: 'agent_bus_conversations', column: 'last_activity_at', delay: DAY }],
  daemons: [{ table: 'host_daemon_sessions', column: 'last_activity_at', delay: DAY }],
  // Chatty history keeps its own 90-day window (operator decision 2026-11-29); only
  // the stale-run reconciliation follows history_hours (the DAY sentinel).
  chatty: [
    { table: 'chatty_sessions', column: 'updated_at', delay: CHATTY_HISTORY_MS },
    { table: 'chatty_runs', column: 'updated_at', delay: DAY },
    { table: 'chatty_runs', column: 'updated_at', delay: CHATTY_HISTORY_MS },
    { table: 'chatty_runs', column: 'lease_until', delay: DAY },
    { table: 'chatty_events', column: 'created_at', delay: CHATTY_HISTORY_MS },
    { table: 'chatty_conversations', column: 'updated_at', delay: CHATTY_HISTORY_MS },
  ],
  rooms: [
    { table: 'agent_room_events', column: 'created_at', delay: DAY },
    { table: 'agent_bus_conferences', column: 'adjourned_at', delay: DAY },
    { table: 'agent_bus_conferences', column: 'created_at', delay: DAY },
    { table: 'agent_chat_attachments', column: 'updated_at', delay: DAY },
    { table: 'agent_room_reads', column: 'read_at', delay: DAY },
    { table: 'agent_room_operations', column: 'created_at', delay: DAY },
  ],
  addresses: [
    { table: 'agent_bus_addresses', column: 'last_seen_at', delay: DAY },
    { table: 'agent_bus_publications', column: 'created_at', delay: DAY },
  ],
  portal: [
    { table: 'agent_sessions', column: 'expires_at', delay: 0 },
    { table: 'agent_chat_notices', column: 'created_at', delay: DAY },
    // Released claims of ended sessions leave before their session does.
    { table: 'agent_resource_claims', column: 'updated_at', delay: DAY },
  ],
  attachments: [{ table: 'agent_chat_attachments', column: 'updated_at', delay: DAY + 1 }],
} as const;
export type RetentionFamily = keyof typeof RETENTION_CLOCKS;
export const RETENTION_FAMILIES = Object.keys(RETENTION_CLOCKS) as RetentionFamily[];
export interface RetentionClockSnapshot {
  past: boolean;
  next: number | null;
}
export type RetentionClockReader = (family: RetentionFamily, now: number) => Promise<RetentionClockSnapshot>;

/** Bounded aggregate result, no bodies or unbounded history hydrated. The future
 * minimum is independent of past protected rows, which must not hide later work. */
export async function readRetentionClock(
  tx: PersistenceTransaction,
  family: RetentionFamily,
  now: number,
  workingTurnMs = 900_000,
  policy: ServerRetentionPolicy = { ...DEFAULT_SERVER_RETENTION },
  includeDashboardHistory = true,
  dashboardExhausted?: () => void,
): Promise<RetentionClockSnapshot> {
  if (isColdFamily(family)) return coldClock(tx, family, now, policy, includeDashboardHistory, dashboardExhausted);
  if (family === 'turns') {
    const cutoff = new Date(now - workingTurnMs).toISOString();
    const [rows] =
      await tx.execute(sql`SELECT MAX(CASE WHEN started_at <= ${cutoff} THEN 1 ELSE 0 END) AS has_past,
      MIN(CASE WHEN started_at > ${cutoff} THEN started_at ELSE NULL END) AS next_stamp
      FROM (SELECT COALESCE((SELECT MAX(e.created_at) FROM agent_events e WHERE BINARY e.session_id = BINARY s.id AND e.event_type = 'message_accepted'), '1970-01-01T00:00:00.000Z') AS started_at
        FROM agent_sessions s WHERE s.ended_at IS NULL AND s.active_turn_id IS NOT NULL) active_turns`);
    const row = (rows as unknown as Array<{ has_past: number | null; next_stamp: string | null }>)[0];
    return {
      past: Number(row?.has_past) === 1,
      next: row?.next_stamp ? Date.parse(row.next_stamp) + workingTurnMs : null,
    };
  }
  // A protected row can become eligible merely as its latest contact ages.
  // These guard clocks prevent a parked past candidate from missing that date.
  const clocks = [
    ...RETENTION_CLOCKS[family].map((clock) => ({ ...clock, guard: false })),
    { table: 'agent_sessions', column: 'heartbeat_at', delay: DAY, guard: true },
    { table: 'agent_bus_addresses', column: 'last_seen_at', delay: DAY, guard: true },
  ];
  const queries: SQL[] = clocks.map((original) => {
    const clock = { ...original, delay: original.delay === DAY || original.delay === DAY + 1 ? policy.history_hours * 3600000 + (original.delay - DAY) : original.delay };
    const threshold = new Date(now - clock.delay).toISOString();
    const table = sql.identifier(clock.table),
      column = sql.identifier(clock.column);
    return sql`SELECT MAX(CASE WHEN ${column} <= ${threshold} THEN 1 ELSE 0 END) AS has_past,
      CONVERT(MIN(CASE WHEN ${column} > ${threshold} THEN ${column} ELSE NULL END) USING utf8mb4) COLLATE utf8mb4_bin AS next_stamp,
      ${clock.delay} AS delay_ms, ${clock.guard ? 1 : 0} AS is_guard FROM ${table}
      ${clock.table === 'provider_account_sessions' ? sql`WHERE ownership_mode = 'timed'` : sql``}`;
  });
  if (family === 'rooms') {
    const delay = policy.history_hours * 3600000;
    const cutoff = new Date(now - delay).toISOString();
    queries.push(sql`SELECT EXISTS (SELECT 1 FROM agent_scope_events WHERE dispatched=1 AND created_at<=${cutoff}) AS has_past,
      CONVERT((SELECT created_at FROM agent_scope_events WHERE dispatched=1 AND created_at>${cutoff}
        ORDER BY created_at,id LIMIT 1) USING utf8mb4) COLLATE utf8mb4_bin AS next_stamp,
      ${delay} AS delay_ms, 0 AS is_guard`);
  }
  const [rows] = await tx.execute(sql.join(queries, sql` UNION ALL `));
  let past = false,
    next: number | null = null,
    nextGuard: number | null = null;
  for (const row of rows as unknown as Array<{
    has_past: number | null;
    next_stamp: string | null;
    delay_ms: number;
    is_guard: number;
  }>) {
    const guard = Number(row.is_guard) === 1;
    if (!guard) past ||= Number(row.has_past) === 1;
    if (row.next_stamp) {
      const at = Date.parse(row.next_stamp) + Number(row.delay_ms);
      if (!Number.isFinite(at)) throw new Error(`Invalid ${family} retention timestamp`);
      if (guard) nextGuard = nextGuard === null ? at : Math.min(nextGuard, at);
      else next = next === null ? at : Math.min(next, at);
    }
  }
  if (past && nextGuard !== null) next = next === null ? nextGuard : Math.min(next, nextGuard);
  return { past, next };
}

/** Only boot and a due retention transaction may read clocks. Cold append/update
 * commands call stage() after commit (before ACK), and guard-changing commands
 * call invalidate(). A zero-change guarded pass rests until an actual input change. */
export class RetentionDeadlineIndex {
  private readonly clocks = new Map<
    RetentionFamily,
    { next: number | null; past: boolean; dirty: boolean; version: number; notBefore?: number }
  >();
  private readonly listeners = new Set<() => void>();
  private ready = false;
  private nextBatchAt = 0;
  private externalReceiptWake: number | null = null;
  async hydrate(read: RetentionClockReader, now = Date.now()): Promise<void> {
    if (this.ready) throw new Error('Retention index already hydrated');
    const values: Array<[RetentionFamily, RetentionClockSnapshot]> = [];
    for (const family of RETENTION_FAMILIES) values.push([family, await read(family, now)]);
    for (const [family, clock] of values)
      this.clocks.set(family, { ...clock, dirty: clock.past, version: 1 });
    this.ready = true;
  }
  force(families: readonly RetentionFamily[] = RETENTION_FAMILIES): void {
    this.assertReady();
    for (const family of families) { const clock = this.clocks.get(family)!; clock.dirty = true; clock.notBefore = 0; clock.version++; }
    this.emit();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  /** A known external expiry may interrupt a grouped internal write's yield.
   * The same exception may never admit another page of internal deletes. */
  internalReceiptNotBefore(now: number): number | null {
    return this.externalReceiptWake !== null && this.externalReceiptWake <= now && now < this.nextBatchAt ? this.nextBatchAt : null;
  }
  obligations(): OwnerWorkObligation[] {
    this.assertReady();
    return [...this.clocks].flatMap(([family, clock]) => {
      const candidate = clock.dirty ? (clock.notBefore ?? 0) : clock.next;
      const dueAt = candidate === null ? null : Math.max(candidate, family === 'turns' || family === 'credentials' ? 0 : this.nextBatchAt);
      if (dueAt === null) return [];
      const wake = family === 'receipts' && this.externalReceiptWake !== null ? Math.min(dueAt, this.externalReceiptWake) : dueAt;
      return [{ key: `history:${family}`, dueAt: wake, revision: String(clock.version) }];
    });
  }
  stage(family: RetentionFamily, dueAt: number, now = Date.now()): void {
    this.assertReady();
    if (!Number.isFinite(dueAt)) throw new Error('Invalid cold append retention deadline');
    const clock = this.clocks.get(family)!;
    const next = clock.next === null ? dueAt : Math.min(clock.next, dueAt);
    const past = clock.past || dueAt <= now;
    const dirty = clock.dirty || dueAt <= now;
    if (next === clock.next && past === clock.past && dirty === clock.dirty) return;
    clock.next = next;
    if (dueAt <= now) {
      clock.past = true;
      clock.dirty = true;
    }
    clock.version++;
    this.emit();
  }
  /** Contact age is a future eligibility guard, not a new past candidate. */
  stageGuard(dueAt: number, now = Date.now()): void {
    this.assertReady();
    if (!Number.isFinite(dueAt) || dueAt <= now) throw new Error('Invalid future retention guard');
    for (const [family, clock] of this.clocks)
      if (family !== 'turns' && !isColdFamily(family) && clock.past) this.stage(family, dueAt, now);
  }
  invalidate(families: readonly RetentionFamily[] = RETENTION_FAMILIES): void {
    this.assertReady();
    let changed = false;
    for (const family of families) {
      const clock = this.clocks.get(family)!;
      if (clock.past && !clock.dirty) {
        clock.dirty = true;
        clock.version++;
        changed = true;
      }
    }
    if (changed) this.emit();
  }
  /** Read in the same legitimate retention transaction, then publish after its
   * commit. deleted/changed>0 drains another bounded batch; zero parks protected
   * past candidates while retaining the independent next future deadline. */
  publishSweep(family: RetentionFamily, value: RetentionClockSnapshot, changed: number, externalReceiptDeadline: number | null = null): void {
    this.assertReady();
    const clock = this.clocks.get(family)!;
    if (family === 'receipts') this.externalReceiptWake = null;
    if (changed > 0 && !['turns','credentials'].includes(family)) {
      this.nextBatchAt = Date.now() + RETENTION_BATCH_YIELD_MS;
      // A grouped physical DELETE cannot impose a new post-COMMIT wait on an
      // external replay deadline. Every other family retains the shared yield.
      this.externalReceiptWake = family === 'receipts' && externalReceiptDeadline !== null && externalReceiptDeadline < this.nextBatchAt
        ? externalReceiptDeadline : null;
    }
    this.clocks.set(family, { ...value, dirty: value.past && changed > 0, notBefore: changed > 0 ? Date.now() + RETENTION_BATCH_YIELD_MS : 0, version: clock.version + 1 });
    this.emit();
  }
  private assertReady() {
    if (!this.ready) throw new Error('Retention deadline index must hydrate before owner readiness');
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }
}
