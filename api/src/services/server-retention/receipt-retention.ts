import { sql, type SQL } from 'drizzle-orm';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { INTERNAL_RECEIPT_DAYS, RECEIPT_RESULT_DAYS } from './policy.js';
import { RETENTION_BATCH_SIZE, RETENTION_BATCH_YIELD_MS } from './guards.js';
import type { RetentionClockSnapshot } from './deadlines.js';

type Class = 'internal' | 'external';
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
const classes = ['external', 'internal'] as const;
const days = (kind: Class) => (kind === 'internal' ? INTERNAL_RECEIPT_DAYS : RECEIPT_RESULT_DAYS) * 86400000;
const INTERNAL_SWEEP_INTERVAL_MS = 30_000;
/** Keep the original order when delaying a physical delete could consume the
 * shared batch budget or the one-second yield at an external deadline/refill. */
function nextReceiptSweepAt(internal: number | null, other: number | null, page: Page): number | null {
  if (internal === null) return other;
  const grouped = Math.ceil(internal / INTERNAL_SWEEP_INTERVAL_MS) * INTERNAL_SWEEP_INTERVAL_MS;
  let through = grouped + RETENTION_BATCH_YIELD_MS;
  if (other !== null && other <= through) return Math.min(internal, other);
  if (other !== null && other <= through + page.keys.length * RETENTION_BATCH_YIELD_MS) {
    // Each occupied following second can make the worker yield once more.
    // As soon as one is empty, the normal schedule has caught up.
    const occupied = new Set<number>();
    for (const key of page.keys) {
      const due = selectableTimestamp(key.at) + days('internal');
      if (due > grouped && due < other) occupied.add(Math.ceil((due - grouped) / RETENTION_BATCH_YIELD_MS));
    }
    for (let second = 1; occupied.has(second); second++) through += RETENTION_BATCH_YIELD_MS;
    if (other <= through) return internal;
  }
  // An unseen tail at this boundary could turn a single wake into several
  // back-to-back transactions. Compare whole seconds: the index orders the
  // accepted fractional and UTC spellings lexically within each second.
  if (page.readAt !== null && page.after) {
    const cursor = page.after.at;
    const cutoff = new Date(through - days('internal')).toISOString();
    if (!validReceiptTimestamp(cursor) || cursor.slice(0, 19) <= cutoff.slice(0, 19)) return internal;
  }
  return grouped;
}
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
    : sql`result_state='available' AND replay_class<>'internal'`;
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
  private pages: Record<Class, Page> = { internal: fresh(), external: fresh() };
  private generation = 0;
  private first: Class = 'external';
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
        changed = true;
      }
    if (changed) this.generation++;
    return changed;
  }

  reset() {
    this.pages = { internal: fresh(), external: fresh() };
    this.generation++;
  }

  async sweep(tx: PersistenceTransaction, state: OwnerStateSnapshot, now: number) {
    const generation = this.generation;
    const pages = structuredClone(this.pages);
    const pins = this.pins(state);
    let changed = 0;
    for (const kind of [this.first, this.first === 'external' ? 'internal' : 'external'] as const) {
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
      const cutoff = new Date(now - days(kind)).toISOString();
      page.keys = page.keys.filter((key) => {
        if (
          key.at > cutoff ||
          Date.parse(key.at) + days(kind) > now ||
          candidates.length + changed >= RETENTION_BATCH_SIZE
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
        kind === 'internal'
          ? sql`DELETE FROM control_plane_command_receipts ${where}`
          : sql`UPDATE control_plane_command_receipts SET result_state='expired', result_enc=NULL ${where}`,
      );
      changed += Number((result as unknown as { affectedRows: number }).affectedRows);
    }
    let internalDue: number | null = null, next: number | null = null;
    let past = false;
    for (const kind of classes) {
      const page = pages[kind];
      past ||= page.parked.size > 0;
      if (!page.keys.length && page.readAt !== null) next = min(next, page.readAt);
      for (const key of page.keys) {
        const due = selectableTimestamp(key.at) + days(kind);
        if (due <= now) past = true;
        else if (kind === 'internal') internalDue = min(internalDue, due);
        else next = min(next, due);
      }
    }
    const clock: RetentionClockSnapshot = { past, next: nextReceiptSweepAt(internalDue, next, pages.internal) };
    return {
      changed,
      clock,
      publish: () => {
        if (this.generation !== generation) {
          this.reset();
          return false;
        }
        this.pages = pages;
        if (changed) this.first = this.first === 'external' ? 'internal' : 'external';
        this.generation++;
        return true;
      },
    };
  }
}
