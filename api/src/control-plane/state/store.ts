import { ALL_ROWS, PRIMARY_KEY, observeRowRead, OwnerReadSubscriptions } from './read-subscriptions.js';
import { emptyCompanionEventIndex } from './companion-index.js';
import { CORE_CONTENT_FIELDS, coreContentKey, type CoreContents } from './core-content.js';
import { OBSERVATION_FIELDS, OBSERVATION_SUBFIELDS } from './observation-fields.js';
import {
  messagingTotalsFromSeed,
  updateMessagingTotals,
  type MessagingTotals,
  type MessagingTotalsDelta,
} from './messaging-totals.js';
import {
  OWNED_TABLE_NAMES,
  stateColumns,
  stateIndexFields,
  type StateIndexField,
  stateKeyFields,
  type OwnedTableName,
  type StateRow,
  type StateSeed,
  type Row,
} from './catalog.js';
import { assertOwnerStateLimits, DEFAULT_OWNER_STATE_LIMITS, type OwnerStateLimits } from './limits.js';
import { sha256Hex } from '../../security/hash.js';
import { OverlayMap } from './overlay-map.js';
import { IndexBucket } from './index-bucket.js';
export interface StateMetadataUsage {
  readonly rows: number;
  readonly metadataBytes: number;
  readonly tables: Readonly<Record<OwnedTableName, number>>;
}
function metadataSize(value: unknown): number {
  return Buffer.byteLength(
    JSON.stringify(value, (_, item: unknown) => (typeof item === 'bigint' ? item.toString() : item)),
  );
}
/** A draft's composed table views, handed to its snapshot so they are not rebuilt from rows. */
const derivedSeedViews = new WeakMap<object, ReadonlyMap<OwnedTableName, EntityView<OwnedTableName>>>();
const entityRows = new WeakMap<object, OverlayMap<RecordRow>>();
const rowSizes = new WeakMap<object, number>();
/** Row order. A projected row gets the next ordinal when it enters a table (built in seed order,
 * or appended by a draft) and keeps its predecessor's when it replaces a row in place, so in every
 * view ascending ordinals are row-map order and an index bucket can be patched in that order. */
const rowOrdinals = new WeakMap<object, number>();
let nextRowOrdinal = 0;
const DELETED: unique symbol = Symbol('deleted owner row');
type DraftDelta<K extends OwnedTableName> = Map<string, StateRow<K> | typeof DELETED>;

export interface StateRevision {
  readonly epoch: string;
  readonly sequence: bigint;
}
export function sameStateRevision(a: StateRevision, b: StateRevision): boolean {
  return a.epoch === b.epoch && a.sequence === b.sequence;
}
function revision(value: StateRevision): StateRevision {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.epoch) ||
    value.sequence < 0n
  )
    throw new Error('Invalid owner state revision');
  return Object.freeze({ ...value });
}

type RecordRow = Record<string, unknown>;
type Key = string | number | bigint | readonly (string | number | bigint)[];
function keyOf(value: Key): string {
  // Fast paths produce exactly what the general form produces for a scalar key, or a one-field
  // row key; every get() and every staged row encodes its key, so the replacer call added up.
  if (typeof value === 'string') return `[${JSON.stringify(value)}]`;
  if (typeof value === 'number' && Number.isFinite(value)) return `[${JSON.stringify(value)}]`;
  if (Array.isArray(value)) {
    if (value.length === 1) {
      const only: unknown = value[0];
      if (typeof only === 'string' || (typeof only === 'number' && Number.isFinite(only))) return `[${JSON.stringify(only)}]`;
    }
    // Composite keys: the replacer only rewrites bigints, so without one the plain form is identical.
    if (value.every((part: unknown) => typeof part === 'string' || (typeof part === 'number' && Number.isFinite(part))))
      return JSON.stringify(value);
  }
  return JSON.stringify(Array.isArray(value) ? value : [value], (_, x: unknown) =>
    typeof x === 'bigint' ? { bigint: x.toString() } : x,
  );
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}
function copy<T>(value: T): T {
  const result = freeze(structuredClone(value));
  if (result !== null && typeof result === 'object' && shareable(result)) immutableReadRows.add(result);
  return result;
}
const immutableReadRows = new WeakSet<object>();
/** Frozen JSON metadata has no mutable internal slots. Dates, Maps and binary
 * views retain defensive copies, even when their containing object is frozen. */
function shareable(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) return false;
  return Object.isFrozen(value) && Object.values(value).every(shareable);
}
function readRow<T>(value: T): T {
  return value !== null && typeof value === 'object' && immutableReadRows.has(value) ? value : copy(value);
}
function scalarKey(value: unknown): string {
  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (value === null || ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value))
    return `${typeof value}:${String(value)}`;
  throw new Error('State index requires a scalar value');
}

/** Tables whose `body` stays out of owner state; the owner keeps its first 280 characters and length. */
const BODY_PREVIEW_TABLES: ReadonlySet<OwnedTableName> = new Set<OwnedTableName>([
  'coordProjectNotes',
  'coordProjectChangelog',
  'boardEvidence',
  'boardComments',
  'boardQuestionMessages',
]);

const projectionColumnCache = new Map<OwnedTableName, ReadonlySet<string>>();
/** Stored state columns plus the derived metadata fields a table keeps in owner state. */
function projectionColumns(name: OwnedTableName): ReadonlySet<string> {
  const cached = projectionColumnCache.get(name);
  if (cached) return cached;
  const columns = new Set(Object.keys(stateColumns(name)));
  if (['agentBusGroups', 'agentBusConferences', 'agentScopes'].includes(name)) columns.add('roomHead');
  if (name === 'agentScopes') columns.add('oldestDispatchedAt');
  if (name === 'agentRoomReads') columns.add('unreadCount');
  if (name === 'coordProjects') columns.add('recentEvents');
  if (name === 'authPayloads') columns.add('canonicalBodyProof');
  if (name === 'adminUsers') columns.add('credentialDigest');
  if (BODY_PREVIEW_TABLES.has(name)) {
    columns.add('bodyPreview');
    columns.add('bodyLength');
  }
  if (name === 'coordProjectMemories') {
    columns.add('contentPreview');
    columns.add('contentLength');
  }
  if (name === 'coordProjectFiles') {
    columns.add('sizeBytes');
    columns.add('contentTail');
  }
  if (name === 'companionDevices') columns.add('pushTokenDigest');
  if (name === 'chattySessions') columns.add('eventCursor');
  if (name === 'sharedMemories') {
    columns.add('contentPreview');
    columns.add('highestRevision');
  }
  if (name === 'agentBusConversations') {
    columns.add('lastToASequence');
    columns.add('lastToBSequence');
  }
  if (name === 'agentSessions') {
    columns.add('companionEvents');
    columns.add('taskTitle');
    columns.add('taskTitleNativeId');
    columns.add('taskTitleEventId');
    for (const field of [
      'portalEventCursor',
      'portalAttentionCursor',
      'portalAttentionClearedCursor',
      'portalAttentionClosedCursor',
      'portalLastEventType',
      'portalLastEventAt',
      'portalAcceptedAt',
    ])
      columns.add(field);
  }
  if (name === 'hosts') {
    columns.add('credentialLookupHash');
    columns.add('authFingerprint');
    columns.add('registrationAt');
  }
  projectionColumnCache.set(name, columns);
  return columns;
}

/** Projects one source row into its frozen owner-state shape. */
function projectRow<K extends OwnedTableName>(name: K, record: RecordRow): StateRow<K> {
  const projected: RecordRow = {};
  for (const field of projectionColumns(name))
    if (Object.hasOwn(record, field)) projected[field] = record[field];
  if (['agentBusGroups', 'agentBusConferences', 'agentScopes'].includes(name))
    projected.roomHead ??= { eventCount: 0, lastAt: null, actorCounts: {} };
  if (name === 'agentRoomReads') projected.unreadCount = Number(projected.unreadCount ?? 0);
  if (name === 'coordProjects') projected.recentEvents ??= [];
  if (BODY_PREVIEW_TABLES.has(name)) {
    if (typeof record.body === 'string') {
      projected.bodyPreview = record.body.slice(0, 280);
      projected.bodyLength = record.body.length;
    } else {
      projected.bodyPreview = String(projected.bodyPreview ?? '').slice(0, 280);
      projected.bodyLength = Number(projected.bodyLength ?? 0);
    }
  }
  if (name === 'coordProjectMemories') {
    if (typeof record.content === 'string') {
      projected.contentPreview = record.content.slice(0, 280);
      projected.contentLength = record.content.length;
    } else {
      projected.contentPreview = String(projected.contentPreview ?? '').slice(0, 280);
      projected.contentLength = Number(projected.contentLength ?? 0);
    }
  }
  if (name === 'coordProjectFiles') {
    if (typeof record.content === 'string') {
      projected.sizeBytes = Buffer.byteLength(record.content, 'utf8');
      projected.contentTail = record.content.slice(-2);
    } else {
      projected.sizeBytes = Number(projected.sizeBytes ?? 0);
      projected.contentTail ??= '';
    }
  }
  if (name === 'agentBusConversations') {
    projected.lastToASequence ??= 0;
    projected.lastToBSequence ??= 0;
  }
  if (name === 'authPayloads') {
    const proof = record.canonicalBodyProof as
      | { sha256: string; lastRefresh: string; engine: string; bodyDigest: string }
      | null
      | undefined;
    projected.canonicalBodyProof =
      proof &&
      proof.sha256 === record.sha256 &&
      proof.lastRefresh === record.lastRefresh &&
      proof.engine === record.engine &&
      (!Object.hasOwn(record, 'body') ||
        (typeof record.body === 'string' &&
          sha256Hex(record.body) === proof.bodyDigest))
        ? proof
        : null;
  }
  if (name === 'chattySessions') projected.eventCursor ??= 0;
  if (name === 'agentSessions') {
    projected.companionEvents ??= emptyCompanionEventIndex();
    projected.taskTitle ??= null;
    projected.taskTitleNativeId ??= null;
    projected.taskTitleEventId ??= null;
    projected.portalEventCursor ??= 0;
    projected.portalAttentionCursor ??= 0;
    projected.portalAttentionClearedCursor ??= 0;
    projected.portalAttentionClosedCursor ??= 0;
    projected.portalLastEventType ??= null;
    projected.portalLastEventAt ??= null;
    projected.portalAcceptedAt ??= null;
  }
  // Legacy credentials are reduced to a hash before entering owner state.
  if (name === 'hosts') {
    projected.registrationAt ??= null;
    const hash = typeof record.apiKeyHash === 'string' && record.apiKeyHash ? record.apiKeyHash : null;
    const key = typeof record.apiKey === 'string' ? record.apiKey : null;
    if (hash || key !== null) {
      projected.credentialLookupHash = hash ?? sha256Hex(key!);
      projected.authFingerprint = sha256Hex(hash || key!);
    }
  }
  if (name === 'sharedMemories') {
    if (typeof record.content === 'string') projected.contentPreview = record.content.slice(0, 400);
    else projected.contentPreview ??= '';
    projected.highestRevision ??= record.revision ?? 0;
  }
  if (name === 'companionDevices') {
    if (Object.hasOwn(record, 'fcmTokenEnc'))
      projected.pushTokenDigest =
        typeof record.fcmTokenEnc === 'string'
          ? sha256Hex(record.fcmTokenEnc)
          : null;
    else projected.pushTokenDigest ??= null;
  }
  if (name === 'adminUsers' && typeof record.passwordHash === 'string')
    projected.credentialDigest = sha256Hex(record.passwordHash);
  return copy(projected) as StateRow<K>;
}

function rowKey(name: OwnedTableName, row: RecordRow): string {
  const values = stateKeyFields(name).map((field) => row[field]);
  if (values.some((value) => !['string', 'number', 'bigint'].includes(typeof value)))
    throw new Error(`Missing stable state key in ${name}`);
  return keyOf(values as (string | number | bigint)[]);
}

/** Internal EntityView input: a base view plus a draft's changed keys. */
class Derivation<K extends OwnedTableName> {
  constructor(
    readonly base: EntityView<K>,
    readonly delta: ReadonlyMap<string, StateRow<K> | typeof DELETED>,
  ) {}
}
type RowChange<K extends OwnedTableName> = readonly [
  key: string,
  old: StateRow<K> | undefined,
  row: StateRow<K> | undefined,
];
interface ViewState<K extends OwnedTableName> {
  readonly rows: OverlayMap<StateRow<K>>;
  readonly rowBytes: number;
  readonly indexes: ReadonlyMap<string, OverlayMap<IndexBucket>>;
}

/** A typed row collection, not a SQL query interpreter. Every lookup is owned RAM. */
export class EntityView<K extends OwnedTableName> {
  readonly metadataBytes: number;
  /** Shares its base with the views derived from it (`OverlayMap`). */
  readonly #rows: OverlayMap<StateRow<K>>;
  /** Sum of the measured row sizes; metadataBytes adds the JSON array framing. */
  readonly #rowBytes: number;
  /** field → scalar value → keys, each bucket in row order. */
  readonly #indexes: ReadonlyMap<string, OverlayMap<IndexBucket>>;
  constructor(
    readonly name: K,
    rows: Iterable<StateRow<K> | Row<K>>,
    internal?: unknown,
  ) {
    const state =
      internal instanceof Derivation ? EntityView.#derive(internal as Derivation<K>) : this.#build(rows);
    this.#rows = state.rows;
    this.#rowBytes = state.rowBytes;
    this.#indexes = state.indexes;
    entityRows.set(this, state.rows as unknown as OverlayMap<RecordRow>);
    this.metadataBytes = 2 + Math.max(0, state.rows.size - 1) + state.rowBytes;
    Object.freeze(this);
  }
  #build(input: Iterable<StateRow<K> | Row<K>>): ViewState<K> {
    const stored = new Map<string, StateRow<K>>();
    let rowBytes = 0;
    for (const record of input) {
      const row = projectRow(this.name, record as RecordRow);
      const key = this.keyFor(row);
      if (stored.has(key)) throw new Error(`Duplicate owner state key in ${this.name}`);
      const size = metadataSize(row);
      rowSizes.set(row, size);
      rowOrdinals.set(row, nextRowOrdinal++);
      rowBytes += size;
      stored.set(key, row);
    }
    const indexes = new Map<string, OverlayMap<IndexBucket>>();
    for (const field of stateIndexFields(this.name)) {
      const index = new Map<string, string[]>();
      for (const [key, row] of stored) {
        const value = scalarKey((row as RecordRow)[field]);
        const keys = index.get(value);
        if (keys) keys.push(key);
        else index.set(value, [key]);
      }
      indexes.set(field, OverlayMap.of(new Map([...index].map(([value, keys]) => [value, IndexBucket.of(keys)]))));
    }
    return { rows: OverlayMap.of(stored), rowBytes, indexes };
  }
  /** The base table after a draft's writes, without revisiting unchanged rows: the row map and
   * each index derive from the base's (`OverlayMap`), changed keys are applied, and only the
   * index buckets they leave or join are derived again (`IndexBucket`). Nothing is changed in
   * place, so the base and earlier views never change. */
  static #derive<K extends OwnedTableName>({ base, delta }: Derivation<K>): ViewState<K> {
    const before = base.#rows;
    let rowBytes = base.#rowBytes;
    const changes: RowChange<K>[] = [];
    const rows = before.derive((edit) => {
      const appended: (readonly [key: string, row: StateRow<K>])[] = [];
      for (const [key, value] of delta) {
        const old = before.get(key);
        if (value === DELETED) {
          if (old === undefined) continue;
          edit.delete(key);
          rowBytes -= rowSizes.get(old)!;
          changes.push([key, old, undefined]);
          continue;
        }
        if (old !== undefined) rowBytes -= rowSizes.get(old)!;
        rowBytes += rowSizes.get(value)!;
        changes.push([key, old, value]);
        // An in-place replacement keeps its predecessor's ordinal and position. A row inserted
        // while its key was absent (new, or removed earlier in the draft) goes after every row.
        if (old !== undefined && rowOrdinals.get(old) === rowOrdinals.get(value)) edit.set(key, value);
        else {
          edit.delete(key);
          appended.push([key, value]);
        }
      }
      appended.sort((a, b) => rowOrdinals.get(a[1])! - rowOrdinals.get(b[1])!);
      for (const [key, row] of appended) edit.set(key, row);
    });
    if (!changes.length) return { rows, rowBytes, indexes: base.#indexes };
    const ordinal = (key: string) => rowOrdinals.get(rows.get(key)!)!;
    const baseOrdinal = (key: string) => rowOrdinals.get(before.get(key)!)!;
    const indexes = new Map(base.#indexes);
    for (const [field, source] of base.#indexes) {
      const leaving = new Map<string, Set<string>>();
      const joining = new Map<string, string[]>();
      for (const [key, old, row] of changes) {
        const from = old === undefined ? undefined : scalarKey((old as RecordRow)[field]);
        const to = row === undefined ? undefined : scalarKey((row as RecordRow)[field]);
        if (from === to && rowOrdinals.get(old!) === rowOrdinals.get(row!)) continue;
        if (from !== undefined) {
          const keys = leaving.get(from);
          if (keys) keys.add(key);
          else leaving.set(from, new Set([key]));
        }
        if (to !== undefined) {
          const keys = joining.get(to);
          if (keys) keys.push(key);
          else joining.set(to, [key]);
        }
      }
      if (!leaving.size && !joining.size) continue;
      const index = source.derive((edit) => {
        for (const value of new Set([...leaving.keys(), ...joining.keys()])) {
          const bucket = (source.get(value) ?? EMPTY_BUCKET).with(leaving.get(value), joining.get(value), baseOrdinal, ordinal);
          if (bucket) edit.set(value, bucket);
          else edit.delete(value);
        }
      });
      indexes.set(field, index);
    }
    return { rows, rowBytes, indexes };
  }
  get size(): number {
    observeRowRead(this.name, ALL_ROWS, '');
    return this.#rows.size;
  }
  keyFor(row: Readonly<StateRow<K>>): string {
    return rowKey(this.name, row as RecordRow);
  }
  get(key: Key): Readonly<StateRow<K>> | undefined {
    const encoded = keyOf(key);
    observeRowRead(this.name, PRIMARY_KEY, encoded);
    const value = this.#rows.get(encoded);
    return value === undefined ? undefined : readRow(value);
  }
  has(key: Key): boolean {
    const encoded = keyOf(key);
    observeRowRead(this.name, PRIMARY_KEY, encoded);
    return this.#rows.has(encoded);
  }
  /** Views are immutable. When every row is a shared immutable read row, the frozen result is
   * itself shareable, so owner workers that scan a table per event pay for it once per view. */
  #allCache: readonly Readonly<StateRow<K>>[] | undefined;
  all(): readonly Readonly<StateRow<K>>[] {
    observeRowRead(this.name, ALL_ROWS, '');
    if (this.#allCache) return this.#allCache;
    const rows = this.#rows.valueArray();
    const read = rows.map(readRow);
    const result = Object.freeze(read);
    // A copied row is a defensive clone the caller may keep; only cache pure shared results.
    if (read.every((row, i) => row === rows[i])) this.#allCache = result;
    return result;
  }
  by<F extends keyof StateRow<K> & StateIndexField<K>>(
    field: F,
    value: StateRow<K>[F],
  ): readonly Readonly<StateRow<K>>[] {
    const index = this.#indexes.get(field);
    if (!index) throw new Error(`No owner index ${this.name}.${field}`);
    const encoded = scalarKey(value);
    observeRowRead(this.name, field, encoded);
    return Object.freeze((index.get(encoded)?.keys() ?? []).map((key) => readRow(this.#rows.get(key)!)));
  }
}

const EMPTY_BUCKET = IndexBucket.of([]);

type Views = { [K in OwnedTableName]: EntityView<K> };
const privateContents = new WeakMap<object, CoreContents>();
const contentSizes = new WeakMap<CoreContents, number>();
const contentEntryBytes = (key: string, body: string | null | undefined) =>
  Buffer.byteLength(key) + (body == null ? 0 : Buffer.byteLength(body));
const snapshotScopes = new WeakMap<OwnerStateSnapshot, object>();
/** Private runtime metadata follows composed views, never serialized state or a reconstructed owner. */
export function ownerSnapshotScope(snapshot: OwnerStateSnapshot): object {
  return snapshotScopes.get(snapshot)!;
}
export class OwnerStateSnapshot {
  readonly #contents: CoreContents;
  readonly contentBytes: number;
  readonly revision: StateRevision;
  readonly #views: Views;
  readonly messagingTotals: MessagingTotals;
  readonly metadataUsage: StateMetadataUsage;
  constructor(
    value: StateRevision,
    seed: StateSeed = {},
    previous?: OwnerStateSnapshot,
    changed?: ReadonlySet<OwnedTableName>,
    totals?: MessagingTotals,
    contents?: CoreContents,
  ) {
    this.revision = revision(value);
    snapshotScopes.set(this, previous?.revision.epoch === this.revision.epoch
      ? ownerSnapshotScope(previous) : Object.freeze({}));
    this.messagingTotals = totals
      ? copy(totals)
      : (previous?.messagingTotals ?? copy(messagingTotalsFromSeed(seed)));
    const derived = derivedSeedViews.get(seed);
    this.#views = Object.fromEntries(
      OWNED_TABLE_NAMES.map((name) => [
        name,
        previous && !changed?.has(name)
          ? previous.table(name)
          : (derived?.get(name) ?? new EntityView(name, seed[name] ?? [])),
      ]),
    ) as Views;
    if (contents) this.#contents = contents;
    else {
      const bodies = new Map(previous ? previous.#contents : undefined);
      for (const name of OWNED_TABLE_NAMES)
        for (const row of seed[name] ?? []) {
          const key = this.table(name).keyFor(row as StateRow<typeof name>);
          for (const field of CORE_CONTENT_FIELDS[name] ?? []) {
            const value = (row as RecordRow)[field];
            if (typeof value === 'string' || value === null)
              bodies.set(coreContentKey(name, key, field), value);
          }
        }
      this.#contents = bodies;
    }
    privateContents.set(this, this.#contents);
    let bytes = contentSizes.get(this.#contents);
    if (bytes === undefined) {
      bytes = [...this.#contents].reduce((sum, [key, body]) => sum + contentEntryBytes(key, body), 0);
      contentSizes.set(this.#contents, bytes);
    }
    this.contentBytes = bytes;
    const tables = Object.fromEntries(
      OWNED_TABLE_NAMES.map((name) => [name, this.table(name).size]),
    ) as Record<OwnedTableName, number>;
    // Table sizes are cached. Derived aggregate rows are small, independently counted metadata.
    const aggregateRows =
      this.messagingTotals.bus.length +
      this.messagingTotals.portal.length +
      this.messagingTotals.responses.length;
    this.metadataUsage = Object.freeze({
      tables: Object.freeze(tables),
      rows: aggregateRows + OWNED_TABLE_NAMES.reduce((n, name) => n + tables[name], 0),
      metadataBytes:
        this.contentBytes +
        metadataSize(this.messagingTotals) +
        OWNED_TABLE_NAMES.reduce((n, name) => n + this.table(name).metadataBytes, 0),
    });
    Object.freeze(this);
  }
  table<K extends OwnedTableName>(name: K): EntityView<K> {
    return this.#views[name];
  }
  /** Only explicit domain readers expose a body, after their existing authority checks. */
  content(name: OwnedTableName, key: Key, field: string): string | null | undefined {
    const encoded = keyOf(key);
    observeRowRead(name, PRIMARY_KEY, encoded);
    return this.#contents.get(coreContentKey(name, encoded, field));
  }
  /** Measured size of each table with its bodies. Walks every body: for reports, not per commit. */
  bytesByTable(): Array<readonly [OwnedTableName, number]> {
    const bytes = new Map(OWNED_TABLE_NAMES.map((name) => [name, this.table(name).metadataBytes]));
    for (const [key, body] of this.#contents) {
      const name = (JSON.parse(key) as [OwnedTableName])[0];
      bytes.set(name, (bytes.get(name) ?? 0) + Buffer.byteLength(key) + (body === null ? 0 : Buffer.byteLength(body)));
    }
    return [...bytes];
  }
  /** Copy-on-write input for composed owner commands; never a wire field. */
  copyContents(): Map<string, string | null> {
    return new Map(this.#contents);
  }
  get hosts() {
    return this.table('hosts');
  }
  get settings() {
    return this.table('versions');
  }
  get accounts() {
    return this.table('providerAccounts');
  }
  get sessions() {
    return this.table('agentSessions');
  }
  get addresses() {
    return this.table('agentBusAddresses');
  }
  get messages() {
    return this.table('agentBusMessages');
  }
  get claims() {
    return this.table('agentResourceClaims');
  }
  get daemons() {
    return this.table('hostDaemons');
  }
  get adminSessions() {
    return this.table('adminSessions');
  }
  setting(name: string): string | null {
    return this.settings.get(name)?.version ?? null;
  }
}

/** Published with the new snapshot after commit. Entries are final row changes per key; a
 * staged update later rolled back never enters this index. The old row preserves moved bindings. */
export class OwnerStateChanges {
  readonly #base: OwnerStateSnapshot;
  readonly #deltas: ReadonlyMap<OwnedTableName, DraftDelta<OwnedTableName>>;
  constructor(base: OwnerStateSnapshot, deltas: ReadonlyMap<OwnedTableName, DraftDelta<OwnedTableName>>) {
    this.#base = base;
    this.#deltas = deltas;
  }
  tables(): Iterable<OwnedTableName> { return this.#deltas.keys(); }
  forEach<K extends OwnedTableName>(
    name: K, visit: (before: Readonly<StateRow<K>> | undefined, after: Readonly<StateRow<K>> | undefined, key: string) => void,
  ): void {
    const changes = this.#deltas.get(name);
    if (!changes) return;
    const previous = entityRows.get(this.#base.table(name))!;
    for (const [key, updated] of changes) {
      const old = previous.get(key);
      visit(old ? readRow(old as StateRow<K>) : undefined,
        updated === DELETED ? undefined : readRow(updated as StateRow<K>), key);
    }
  }
}

/** Per snapshot, the tables whose semantic token is an older view than their current one. */
const semanticTokens = new WeakMap<OwnerStateSnapshot, ReadonlyMap<OwnedTableName, object>>();
/**
 * Identity that changes when a table changes in a way a reconciler can act on.
 * It equals the table view, except that a write moving only observation fields
 * (`OBSERVATION_FIELDS`) from one non-null value to another keeps the previous
 * token. Compare it where a full rescan follows a change; compare the view itself
 * where the timestamps are shown.
 */
export function semanticTableToken(snapshot: OwnerStateSnapshot, name: OwnedTableName): object {
  return semanticTokens.get(snapshot)?.get(name) ?? snapshot.table(name);
}
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a, bigintSafe) === JSON.stringify(b, bigintSafe);
}
const bigintSafe = (_: string, x: unknown) => (typeof x === 'bigint' ? { bigint: x.toString() } : x);
const asObject = (value: unknown): Record<string, unknown> | null => {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
};
/** Two JSON objects differ only in `keys`, each present on both sides. */
function observedKeysOnly(before: unknown, after: unknown, keys: readonly string[]): boolean {
  const a = asObject(before), b = asObject(after);
  if (!a || !b) return false;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (sameValue(a[key], b[key])) continue;
    if (!keys.includes(key) || a[key] == null || b[key] == null) return false;
  }
  return true;
}
/** True when every staged row only moved observation fields between non-null values. */
function observationOnly(
  name: OwnedTableName,
  delta: DraftDelta<OwnedTableName>,
  base: OwnerStateSnapshot,
): boolean {
  const fields = (OBSERVATION_FIELDS[name] ?? []) as readonly string[];
  const subfields = (OBSERVATION_SUBFIELDS[name] ?? {}) as Readonly<Record<string, readonly string[]>>;
  if ((!fields.length && !Object.keys(subfields).length) || !delta.size) return false;
  const previous = entityRows.get(base.table(name))!;
  for (const [key, staged] of delta) {
    if (staged === DELETED) return false;
    const before = previous.get(key) as RecordRow | undefined;
    if (!before) return false;
    const after = staged as RecordRow;
    let observed = false;
    for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (sameValue(before[field], after[field])) continue;
      if (before[field] == null || after[field] == null) return false;
      if (subfields[field]) {
        if (!observedKeysOnly(before[field], after[field], subfields[field])) return false;
      } else if (!fields.includes(field)) return false;
      observed = true;
    }
    // A no-op write keeps its old meaning: touching a table is a change.
    if (!observed) return false;
  }
  return true;
}
const preparedSnapshots = new WeakMap<
  PreparedOwnerState,
  { base: OwnerStateSnapshot; snapshot: OwnerStateSnapshot; changes: OwnerStateChanges }
>();
export class PreparedOwnerState {
  private constructor(readonly revision: StateRevision) {
    Object.freeze(this);
  }
  static fromDraft(base: OwnerStateSnapshot, snapshot: OwnerStateSnapshot, changes: OwnerStateChanges): PreparedOwnerState {
    const result = new PreparedOwnerState(snapshot.revision);
    preparedSnapshots.set(result, { base, snapshot, changes });
    return result;
  }
}

export class OwnerStateDraft {
  #contents: Map<string, string | null> | undefined;
  /** The measured size of `#contents`, kept as it changes: measuring every body per commit
   * cost milliseconds once the owner held tens of megabytes of documents. */
  #contentBytes = 0;
  #contentsPublished = false;
  /** Only the keys this draft wrote, per touched table: a row, or DELETED. The base table is
   * never copied, so a write costs O(1) whatever the table's size. */
  readonly #deltas = new Map<OwnedTableName, DraftDelta<OwnedTableName>>();
  /** Reads between two writes see identical state. Reconciliation commands call view()/table()
   * once per row inside loops that mostly stage nothing; rebuilding every touched table each
   * time made one command block the event loop for seconds. A write drops only its own table's
   * view, and view() and seal() hand these views to the snapshot instead of rebuilding them. */
  readonly #tableViews = new Map<OwnedTableName, EntityView<OwnedTableName>>();
  #viewCache: OwnerStateSnapshot | undefined;
  #sealed = false;
  #messagingTotals: MessagingTotals | undefined;
  adjustMessagingTotals(delta: MessagingTotalsDelta): void {
    this.#assertOpen();
    this.#viewCache = undefined;
    this.#messagingTotals = updateMessagingTotals(this.#messagingTotals ?? this.base.messagingTotals, delta);
  }
  constructor(readonly base: OwnerStateSnapshot) {}
  hasChanges(): boolean {
    return this.#deltas.size > 0 || this.#messagingTotals !== undefined;
  }
  /** The rows staged so far, read against the base (command observers; see `observeOwnerCommands`). */
  changes(): OwnerStateChanges {
    return new OwnerStateChanges(this.base, this.#deltas);
  }
  #assertOpen(): void {
    if (this.#sealed) throw new Error('Owner state draft is sealed');
  }
  /** Touching a table marks it changed, even for a no-op write: its next view is a new identity. */
  #delta<K extends OwnedTableName>(name: K): DraftDelta<K> {
    this.#assertOpen();
    this.#viewCache = undefined;
    this.#tableViews.delete(name);
    let delta = this.#deltas.get(name);
    if (!delta) {
      delta = new Map();
      this.#deltas.set(name, delta);
    }
    return delta as DraftDelta<K>;
  }
  #current<K extends OwnedTableName>(name: K, key: string): StateRow<K> | undefined {
    const staged = this.#deltas.get(name)?.get(key);
    if (staged === DELETED) return undefined;
    return (staged ?? entityRows.get(this.base.table(name))!.get(key)) as StateRow<K> | undefined;
  }
  /** One row as table(name).get(key) would return it, without composing the table. */
  get<K extends OwnedTableName>(name: K, key: Key): Readonly<StateRow<K>> | undefined {
    const row = this.#current(name, keyOf(key));
    return row === undefined ? undefined : readRow(row);
  }
  table<K extends OwnedTableName>(name: K): EntityView<K> {
    const delta = this.#deltas.get(name);
    if (!delta) return this.base.table(name);
    let view = this.#tableViews.get(name) as EntityView<K> | undefined;
    if (!view) {
      view = new EntityView(name, [], new Derivation(this.base.table(name), delta as DraftDelta<K>));
      this.#tableViews.set(name, view as unknown as EntityView<OwnedTableName>);
    }
    return view;
  }
  upsert<K extends OwnedTableName>(name: K, row: StateRow<K> | Row<K>): void {
    const projected = projectRow(name, row as RecordRow);
    const key = rowKey(name, projected as RecordRow);
    for (const field of stateIndexFields(name)) scalarKey((projected as RecordRow)[field]);
    rowSizes.set(projected, metadataSize(projected));
    const delta = this.#delta(name);
    const previous = this.#current(name, key);
    // A replacement keeps its row's place; a row inserted while its key is absent (new, or
    // removed earlier in this draft) goes after every existing row, as Map#set orders a new key.
    rowOrdinals.set(projected, previous === undefined ? nextRowOrdinal++ : rowOrdinals.get(previous)!);
    delta.set(key, projected);
    for (const field of CORE_CONTENT_FIELDS[name] ?? []) {
      const value = (row as RecordRow)[field];
      if (typeof value === 'string' || value === null) {
        this.#setContent(coreContentKey(name, key, field), value);
      }
    }
  }
  remove(name: OwnedTableName, key: Key): void {
    this.#delta(name).set(keyOf(key), DELETED);
    this.#dropContents(name, keyOf(key));
  }
  removeRow<K extends OwnedTableName>(name: K, row: Readonly<StateRow<K>>): void {
    const delta = this.#delta(name);
    const key = rowKey(name, row as RecordRow);
    delta.set(key, DELETED);
    this.#dropContents(name, key);
  }
  /** The snapshot input for view() and seal(): every touched table's composed view, reused. */
  #derivedSeed(): StateSeed {
    const views = new Map<OwnedTableName, EntityView<OwnedTableName>>();
    for (const name of this.#deltas.keys()) views.set(name, this.table(name));
    const seed: StateSeed = {};
    derivedSeedViews.set(seed, views);
    return seed;
  }
  #dropContents(name: OwnedTableName, key: string): void {
    const fields = CORE_CONTENT_FIELDS[name];
    if (!fields?.length) return;
    for (const field of fields) this.#setContent(coreContentKey(name, key, field), undefined);
  }
  /** Sets one body, or removes it for `undefined`. */
  #setContent(key: string, value: string | null | undefined): void {
    const contents = this.#writableContents();
    if (contents.has(key)) this.#contentBytes -= contentEntryBytes(key, contents.get(key));
    if (value === undefined) contents.delete(key);
    else {
      contents.set(key, value);
      this.#contentBytes += contentEntryBytes(key, value);
    }
  }
  #writableContents(): Map<string, string | null> {
    this.#viewCache = undefined;
    if (!this.#contents) {
      this.#contents = this.base.copyContents();
      this.#contentBytes = this.base.contentBytes;
    } else if (this.#contentsPublished) this.#contents = new Map(this.#contents);
    this.#contentsPublished = false;
    return this.#contents;
  }
  /** The contents a snapshot of this draft gets, with their size already known. */
  #publishedContents(): CoreContents {
    if (!this.#contents) return privateContents.get(this.base)!;
    contentSizes.set(this.#contents, this.#contentBytes);
    return this.#contents;
  }
  /** Read the command's composed changes without sealing or publishing them. */
  view(): OwnerStateSnapshot {
    this.#assertOpen();
    if (this.#viewCache) return this.#viewCache;
    this.#contentsPublished = true;
    return (this.#viewCache = new OwnerStateSnapshot(
      this.base.revision,
      this.#derivedSeed(),
      this.base,
      new Set(this.#deltas.keys()),
      this.#messagingTotals,
      this.#publishedContents(),
    ));
  }
  seal(next: StateRevision): PreparedOwnerState {
    this.#assertOpen();
    if (next.epoch !== this.base.revision.epoch || next.sequence !== this.base.revision.sequence + 1n)
      throw new Error('Owner state revision must advance exactly once');
    const snapshot = new OwnerStateSnapshot(
      next,
      this.#derivedSeed(),
      this.base,
      new Set(this.#deltas.keys()),
      this.#messagingTotals,
      this.#publishedContents(),
    );
    this.#sealed = true;
    const tokens = new Map(semanticTokens.get(this.base) ?? []);
    for (const [name, delta] of this.#deltas) {
      if (observationOnly(name, delta, this.base)) tokens.set(name, semanticTableToken(this.base, name));
      else tokens.delete(name);
    }
    if (tokens.size) semanticTokens.set(snapshot, tokens);
    return PreparedOwnerState.fromDraft(this.base, snapshot, new OwnerStateChanges(this.base, this.#deltas));
  }
}

export class OwnerStateStore {
  #current: OwnerStateSnapshot;
  readonly #reads = new OwnerReadSubscriptions();
  readonly #listeners = new Set<
    (snapshot: OwnerStateSnapshot, persistence: 'volatile' | 'durable', changes: OwnerStateChanges) => void
  >();
  readonly limits: OwnerStateLimits;
  constructor(initial: OwnerStateSnapshot, overrides: Partial<OwnerStateLimits> = {}) {
    this.limits = Object.freeze({ ...DEFAULT_OWNER_STATE_LIMITS, ...overrides });
    for (const [name, value] of Object.entries(this.limits))
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid owner state limit ${name}`);
    assertOwnerStateLimits(initial, this.limits);
    this.#current = initial;
  }
  snapshot(): OwnerStateSnapshot {
    return this.#current;
  }
  revision(): StateRevision {
    return this.#current.revision;
  }
  subscribe(
    listener: (snapshot: OwnerStateSnapshot, persistence: 'volatile' | 'durable', changes: OwnerStateChanges) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  subscribeReads(listener: () => void) { return this.#reads.subscribe(listener); }
  begin(expected = this.#current.revision): OwnerStateDraft {
    if (!sameStateRevision(expected, this.#current.revision))
      throw new Error('Owner state revision conflict');
    return new OwnerStateDraft(this.#current);
  }
  /** Call before COMMIT; serialization guarantees it remains true until publish. */
  validate(prepared: PreparedOwnerState, expected?: StateRevision): void {
    if (expected && !sameStateRevision(prepared.revision, expected))
      throw new Error('Owner state publication revision conflict');
    const candidate = preparedSnapshots.get(prepared);
    if (candidate?.base !== this.#current) throw new Error('Owner state publication conflict');
    assertOwnerStateLimits(candidate.snapshot, this.limits, this.#current);
  }
  publish(prepared: PreparedOwnerState, persistence: 'volatile' | 'durable' = 'durable'): void {
    this.validate(prepared);
    const { snapshot, changes } = preparedSnapshots.get(prepared)!;
    const affected = this.#reads.affected(changes, scalarKey);
    this.#current = snapshot;
    preparedSnapshots.delete(prepared);
    const errors: unknown[] = [];
    for (const listener of this.#listeners) {
      try {
        listener(this.#current, persistence, changes);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const listener of affected) {
      try { listener(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Owner state subscriber failed; fence owner');
  }
}
