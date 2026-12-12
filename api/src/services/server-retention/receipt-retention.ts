import { sql, type SQL } from 'drizzle-orm';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { INTERNAL_RECEIPT_DAYS, RECEIPT_RECORD_DAYS, RECEIPT_RESULT_DAYS } from './policy.js';
import { RETENTION_BATCH_SIZE, RETENTION_BATCH_YIELD_MS } from './guards.js';
import type { RetentionClockSnapshot } from './deadlines.js';

/** `settled` is an external receipt whose result expired: its ID and checksum leave last. */
type Class = 'internal' | 'external' | 'settled';
interface Key {
  at: string;
  class: string;
  principal: string;
  id: string;
}
interface Page {
  keys: Key[];
  after?: Key;
  readAt: number | null;
  parked: Set<string>;
}
const fresh = (): Page => ({ keys: [], readAt: 0, parked: new Set<string>() });
const classes = ['external', 'internal', 'settled'] as const;
const DAYS = { internal: INTERNAL_RECEIPT_DAYS, external: RECEIPT_RESULT_DAYS, settled: RECEIPT_RECORD_DAYS };
const days = (kind: Class) => DAYS[kind] * 86400000;
const INTERNAL_SWEEP_INTERVAL_MS = 30_000;
/** Records of settled receipts leave in hourly groups, not one transaction per record. */
const SETTLED_SWEEP_INTERVAL_MS = 3_600_000;
export function selectableTimestamp(at: string): number {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return NaN;
  return at === new Date(ms).toISOString() ? ms : Math.floor(ms / 1000) * 1000 + 1000;
}
function validReceiptTimestamp(at: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$/.test(at) && Number.isFinite(Date.parse(at));
}
const min = (a: number | null, b: number) => (a === null ? b : Math.min(a, b));
const category = (kind: Class) =>
  kind === 'internal'
    ? sql`replay_class='internal'`
    : sql`result_state=${kind === 'external' ? 'available' : 'expired'} AND replay_class<>'internal'`;
function after(key: Key) {
  // Expanded lexicographic range so MySQL can start an index seek past equal timestamps.
  return sql`AND (created_at>${key.at} OR (created_at=${key.at} AND
    (replay_class>${key.class} OR (replay_class=${key.class} AND
      (principal>${key.principal} OR (principal=${key.principal} AND request_id>${key.id}))))))`;
}
function protectedReceipts(state: OwnerStateSnapshot) {
  const pending = new Set<string>();
  for (const effect of state.table('controlPlaneOutbox').all())
    if (!effect.completedAt) pending.add(JSON.stringify([effect.principal, effect.requestId]));
  for (const action of state.table('chattyActions').all())
    if (['executing', 'unknown'].includes(action.status)) pending.add(action.id);
  for (const message of state.messages.all())
    if (
      ['queued', 'leased', 'accepted', 'reboot_hold', 'batched', 'ambiguous'].includes(message.status) ||
      message.taskResultStatus === 'unknown'
    ) {
      if (message.clientMessageId) pending.add(message.clientMessageId);
      if (message.claimId) pending.add(message.claimId);
    }
  for (const message of state.table('agentMessages').all())
    if (
      message.clientMessageId &&
      ['queued', 'leased', 'accepted', 'reboot_hold', 'ambiguous'].includes(message.status)
    )
      pending.add(message.clientMessageId);
  return pending;
}
function blockingKey(pins: Set<string>, key: Key) {
  if (pins.has(key.id)) return key.id;
  const effect = JSON.stringify([key.principal, key.id]);
  return pins.has(effect) ? effect : undefined;
}

/** Only the last confirmed transaction advances these bounded epoch-local pages. */
export class ReceiptRetention {
  private pages: Record<Class, Page> = { internal: fresh(), external: fresh(), settled: fresh() };
  private generation = 0;
  // A forced cutoff stays valid while later pages are fetched.
  private internalCutoff: number | null = null;
  private yieldToInternal = false;
  private guards?: { views: WeakRef<object>[]; keys: Set<string> };

  private pins(state: OwnerStateSnapshot): Set<string> {
    const views = [
      state.table('controlPlaneOutbox'),
      state.table('chattyActions'),
      state.messages,
      state.table('agentMessages'),
    ];
    const cached = this.guards;
    if (cached && views.every((view, index) => cached.views[index]?.deref() === view)) return cached.keys;
    const keys = protectedReceipts(state);
    // Unchanged owner tables reuse immutable views. A parked worker must not
    // retain a superseded table solely for this identity check.
    this.guards = { views: views.map((view) => new WeakRef(view)), keys };
    return keys;
  }

  append(at: string): number {
    const page = this.pages.external;
    const due = Date.parse(at) + days('external');
    // Equal timestamps can contain a newly inserted primary key before our cursor.
    if (page.after && at <= page.after.at) this.pages.external = fresh();
    else page.readAt = min(page.readAt, due);
    this.generation++;
    return due;
  }

  releaseGuards(snapshot: OwnerStateSnapshot): boolean {
    if (classes.every((kind) => !this.pages[kind].parked.size)) return false;
    const pins = this.pins(snapshot);
    let changed = false;
    for (const kind of classes)
      if ([...this.pages[kind].parked].some((key) => !pins.has(key))) {
        this.pages[kind] = fresh();
        if (kind === 'internal') this.internalCutoff = null;
        changed = true;
      }
    if (changed) this.generation++;
    return changed;
  }

  reset() {
    this.internalCutoff = null;
    this.yieldToInternal = false;
    this.pages = { internal: fresh(), external: fresh(), settled: fresh() };
    this.generation++;
  }

  async sweep(tx: PersistenceTransaction, state: OwnerStateSnapshot, now: number, immediate = false, internalNotBefore: number | null = null) {
    const generation = this.generation;
    const pages = structuredClone(this.pages);
    const pins = this.pins(state);
    const internalCutoff = immediate || this.internalCutoff === null ? now
      : Math.min(now, Math.max(this.internalCutoff, Math.floor(now / INTERNAL_SWEEP_INTERVAL_MS) * INTERNAL_SWEEP_INTERVAL_MS));
    const resumeInternalAt = !immediate && internalNotBefore !== null && now < internalNotBefore
      ? internalNotBefore : null;
    // External results go first. If they took most of a full batch, give a
    // competing internal backlog up to half of the next one.
    const order: readonly Class[] = this.yieldToInternal ? ['internal', 'external', 'settled'] : classes;
    let changed = 0, externalChanged = 0;
    for (const kind of order) {
      if (kind !== 'external' && resumeInternalAt !== null) continue;
      const page = pages[kind];
      if (!page.keys.length && page.readAt !== null && page.readAt <= now) {
        const index = kind === 'internal' ? 'command_receipts_class_age' : 'command_receipts_state_age';
        const [raw] =
          await tx.execute(sql`SELECT created_at AS at,replay_class AS class,principal,request_id AS id
          FROM control_plane_command_receipts FORCE INDEX (${sql.identifier(index)})
          WHERE ${category(kind)} ${page.after ? after(page.after) : sql``}
          ORDER BY created_at,replay_class,principal,request_id LIMIT ${RETENTION_BATCH_SIZE + 1}`);
        const rows = raw as unknown as Key[];
        const keys = rows.slice(0, RETENTION_BATCH_SIZE);
        if (keys.length) page.after = keys.at(-1);
        // Bad historical timestamp values never block valid rows later in the index.
        page.keys = keys.filter((key) => validReceiptTimestamp(key.at));
        page.readAt = rows.length > RETENTION_BATCH_SIZE ? now + RETENTION_BATCH_YIELD_MS : null;
      }
      const candidates: Key[] = [];
      const eligibleAt = kind === 'internal' ? internalCutoff : now;
      const cutoff = new Date(eligibleAt - days(kind)).toISOString();
      const limit = this.yieldToInternal && kind === 'internal' ? Math.floor(RETENTION_BATCH_SIZE / 2) : RETENTION_BATCH_SIZE;
      page.keys = page.keys.filter((key) => {
        if (
          key.at > cutoff ||
          Date.parse(key.at) + days(kind) > eligibleAt ||
          candidates.length + changed >= limit
        )
          return true;
        const pin = blockingKey(pins, key);
        if (pin) page.parked.add(pin);
        else candidates.push(key);
        return false;
      });
      if (!candidates.length) continue;
      const match = sql.join(
        candidates.map(
          (key) => sql`(principal=${key.principal} AND request_id=${key.id}
        AND BINARY principal=BINARY ${key.principal} AND BINARY request_id=BINARY ${key.id})`,
        ),
        sql` OR `,
      );
      const where: SQL = sql`WHERE (${match}) AND (${category(kind)}) AND created_at<=${cutoff}`;
      const [result] = await tx.execute(
        kind === 'external'
          ? sql`UPDATE control_plane_command_receipts SET result_state='expired', result_enc=NULL ${where}`
          : sql`DELETE FROM control_plane_command_receipts ${where}`,
      );
      const affected = Number((result as unknown as { affectedRows: number }).affectedRows);
      if (kind === 'external') {
        externalChanged = affected;
        // These rows are settled now. One older than the settled cursor needs a new page.
        const first = candidates[0]!.at, settled = pages.settled;
        if (settled.after && first <= settled.after.at) pages.settled = fresh();
        else settled.readAt = min(settled.readAt, Date.parse(first) + days('settled'));
      }
      changed += affected;
    }
    let next: number | null = null, externalDeadline: number | null = null, firstInternalDue: number | null = null;
    let past = false;
    for (const kind of classes) {
      const page = pages[kind];
      let dueAt = !page.keys.length ? page.readAt : null;
      for (const key of page.keys) {
        const due = selectableTimestamp(key.at) + days(kind);
        if (due <= (kind === 'internal' ? internalCutoff : now)) {
          if (kind !== 'external' && resumeInternalAt !== null) dueAt = min(dueAt, resumeInternalAt);
          else past = true;
        } else if (kind === 'internal') {
          firstInternalDue = min(firstInternalDue, Date.parse(key.at) + days('internal'));
          dueAt = min(dueAt, Math.ceil(due / INTERNAL_SWEEP_INTERVAL_MS) * INTERNAL_SWEEP_INTERVAL_MS);
        } else dueAt = min(dueAt, kind === 'settled' ? Math.ceil(due / SETTLED_SWEEP_INTERVAL_MS) * SETTLED_SWEEP_INTERVAL_MS : due);
      }
      if (kind !== 'external' && resumeInternalAt !== null && dueAt !== null) dueAt = Math.max(dueAt, resumeInternalAt);
      if (dueAt !== null) next = min(next, dueAt);
      if (kind === 'external') externalDeadline = dueAt;
    }
    // Combine adjacent known deadlines when the first internal row stays
    // within its 30-second allowance. An unexpectedly slow COMMIT is handled
    // separately by the deadline index using the actual completion time.
    if (!past && next !== null && firstInternalDue !== null && externalDeadline !== null &&
        externalDeadline > next && externalDeadline < next + RETENTION_BATCH_YIELD_MS &&
        externalDeadline <= firstInternalDue + INTERNAL_SWEEP_INTERVAL_MS) next = externalDeadline;
    // Parked IDs have their own guard-release wake. Only runnable remaining
    // work should request another transaction at the one-second backlog cadence.
    const clock: RetentionClockSnapshot = { past, next };
    return {
      changed, clock,
      externalDeadline: !immediate && changed > 0 && !externalChanged ? externalDeadline : null,
      publish: () => {
        if (this.generation !== generation) {
          this.reset();
          return false;
        }
        this.pages = pages;
        this.internalCutoff = internalCutoff;
        this.yieldToInternal = changed === RETENTION_BATCH_SIZE && externalChanged > RETENTION_BATCH_SIZE / 2;
        this.generation++;
        return true;
      },
    };
  }
}
