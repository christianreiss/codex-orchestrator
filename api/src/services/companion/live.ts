import { wsPublisher } from '../../ws/publisher.js';
import { trafficCensus } from '../../observability/traffic-census.js';
import type { OwnedTableName, StateRow } from '../../control-plane/state/catalog.js';
import { semanticTableToken, type OwnerStateChanges, type OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { ConnectionPresence, PresenceChange } from '../../control-plane/presence.js';
import { OBSERVATION_FIELDS } from '../../control-plane/state/observation-fields.js';

export type CompanionScope = 'me' | 'agents' | 'approvals' | 'hosts' | 'rooms' | 'quotas' | 'chat';
/** What a source change without a scope list wakes (the pre-API-2 behaviour). */
const LEGACY_SCOPES: readonly CompanionScope[] = ['me', 'agents', 'approvals', 'hosts', 'rooms'];
const ALL_SCOPES: readonly CompanionScope[] = [...LEGACY_SCOPES, 'quotas'];
export interface CompanionSocket {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  close(code?: number): void;
  on(event: 'close' | 'error', listener: () => void): unknown;
}
export interface RoomActivity {
  room_id: string;
  actors: ReadonlyArray<{ address_id: string; name: string; state: string }>;
}
export interface CompanionRevisions {
  agents: string;
  approvals: string;
  hosts?: string;
  quotas?: string;
}
export interface CompanionLiveSources {
  authorize(token: string | undefined): Promise<readonly string[] | { userId?: number; capabilities: readonly string[]; expiresAt: string }>;
  /**
   * `listener()` without scopes wakes every pre-API-2 scope. `unknownSessions`
   * describes transcript changes: `true` when they cannot be attributed (no session
   * hint is sent), or the ids of the sessions whose transcript advanced (hinted).
   */
  subscribe?(listener: (scopes?: readonly CompanionScope[], options?: { unknownSessions?: boolean | readonly string[]; chats?: ReadonlyMap<number, ReadonlySet<string>> }) => void): () => void;
  revisions(): Promise<CompanionRevisions>;
  /** Rooms whose members are currently working; ephemeral, never persisted. */
  roomActivity?(): Promise<readonly RoomActivity[]>;
  /** Extra conversation ids a physical Portal session is listed under (daemon bindings). */
  sessionAliases?(sessionIds: readonly string[]): readonly string[];
}

/** Every scope needs all of its capabilities; a scope missing here is never sent. */
export const SCOPE_CAPABILITIES: Readonly<Record<CompanionScope, readonly string[]>> = Object.freeze({
  me: [],
  rooms: ['agent_messaging.read'],
  agents: ['agent_portal.read'],
  hosts: ['admin.read'],
  approvals: ['hosts.activate_insecure'],
  quotas: ['admin.read', 'auth.read_metadata'],
  chat: ['chat.use'],
});
export function scopeAllowed(scope: string, capabilities: readonly string[]): boolean {
  const required = Object.hasOwn(SCOPE_CAPABILITIES, scope) ? SCOPE_CAPABILITIES[scope as CompanionScope] : undefined;
  return !!required && required.every((capability) => capabilities.includes(capability));
}

/** Admin event types that change the companion accounts/quota read. */
const QUOTA_EVENTS = new Set([
  'accounts.updated',
  'accounts.login.updated',
  'chatgpt.usage.updated',
  'claude.usage.updated',
  'quota.pace.updated',
  'quota.policy.updated',
  'quota.stops.changed',
  'provider.scope.switch',
]);
/** The scopes one admin event type invalidates. Payloads never reach a frame (except UUID hints). */
export function publisherScopes(type: string): CompanionScope[] {
  if (type === 'companion.devices.changed') return ['me'];
  if (type === 'chat.changed') return ['chat'];
  if (QUOTA_EVENTS.has(type)) return ['quotas'];
  if (type === 'engine.state.changed') return ['agents', 'hosts', 'approvals', 'quotas'];
  if (/^(host\.|engine\.)/.test(type)) return ['agents', 'hosts', 'approvals'];
  if (/^agent_room_chat\./.test(type)) return ['rooms'];
  if (/^(agent_portal\.|agent_messaging\.)/.test(type)) return ['agents', 'rooms'];
  if (/^insecure\./.test(type)) return ['approvals'];
  if (/^(companion\.|user\.|admin\.user\.|settings\.)/.test(type)) return [...LEGACY_SCOPES];
  return [];
}

/** Owned table -> scopes for the owner state watch (table identity changes). */
export const OWNED_TABLE_SCOPES = Object.freeze({
  adminUsers: ['me'],
  hosts: ['hosts', 'agents', 'approvals'],
  hostDaemons: ['hosts', 'agents'],
  hostDaemonSessions: ['agents', 'hosts'],
  agentSessions: ['agents'],
  agentPrompts: ['agents'],
  agentMessages: ['agents'],
  insecureAuthRequests: ['approvals', 'hosts'],
  insecureDomainAllows: ['approvals'],
  agentBusConferences: ['rooms'],
  agentRoomEvents: ['rooms'],
  agentBusMessages: ['rooms'],
  providerAccounts: ['quotas'],
  providerAccountSessions: ['quotas'],
  quotaEmulationStates: ['quotas'],
  authCanonicalHeads: ['quotas'],
  chatgptUsageSnapshots: ['quotas'],
  claudeUsageSnapshots: ['quotas'],
  grokUsageSnapshots: ['quotas'],
  kimiUsageSnapshots: ['quotas'],
} satisfies Partial<Record<OwnedTableName, readonly CompanionScope[]>>);
/** `versions` keys the accounts/quota read depends on (policies, drains, pace, engine switches). */
const QUOTA_SETTING = /^(quota_|account_|engine_)|_engine_disabled$/u;
const PORTAL_EVENT_HEAD = 'owner_portal_event_id';
const ROOM_CHANGE_HEAD = 'owner_room_change_seq';
/** Device columns `/me` reports; push cursors, token digests and visibility never wake `me`. */
const ME_DEVICE_FIELDS = ['userId', 'name', 'notifications', 'pushProtocol', 'readSyncProtocol', 'expiresAt', 'revokedAt'] as const;
const mappedScopes: Partial<Record<OwnedTableName, readonly CompanionScope[]>> = OWNED_TABLE_SCOPES;
const observedTables: readonly OwnedTableName[] = [
  ...(Object.keys(OWNED_TABLE_SCOPES) as OwnedTableName[]),
  'companionDevices', 'companionFollows', 'companionDaemonFollows', 'versions',
];

function addSettingScopes(scopes: Set<CompanionScope>, key: string) {
  if (!key.startsWith('owner_')) scopes.add('me');
  if (key === PORTAL_EVENT_HEAD) scopes.add('agents');
  if (key === ROOM_CHANGE_HEAD) scopes.add('rooms');
  if (QUOTA_SETTING.test(key)) scopes.add('quotas');
  if (key.startsWith('insecure_')) scopes.add('approvals');
}

function changedSettings(previous: OwnerStateSnapshot, next: OwnerStateSnapshot): string[] {
  const old = new Map(previous.settings.all().map((row) => [row.name, row.version]));
  const current = new Map(next.settings.all().map((row) => [row.name, row.version]));
  return [...new Set([...old.keys(), ...current.keys()])].filter((key) => old.get(key) !== current.get(key));
}
function visibleDeviceChanged(
  before?: Readonly<StateRow<'companionDevices'>>,
  after?: Readonly<StateRow<'companionDevices'>>,
): boolean {
  if (!before || !after) return before !== after;
  return ME_DEVICE_FIELDS.some(field => before[field] !== after[field]);
}
function devicesChangedForMe(previous: OwnerStateSnapshot, next: OwnerStateSnapshot): boolean {
  const before = previous.table('companionDevices'), after = next.table('companionDevices');
  if (before.size !== after.size) return true;
  return after.all().some(row => visibleDeviceChanged(before.get(row.id), row));
}
function followKeys(snapshot: OwnerStateSnapshot, table: 'companionFollows' | 'companionDaemonFollows'): string {
  return snapshot
    .table(table)
    .all()
    .map((row) => { const r = row as { deviceId: string; sessionId?: string; daemonSessionId?: string }; return `${r.deviceId}:${r.sessionId ?? r.daemonSessionId}`; })
    .sort()
    .join(',');
}
/**
 * Every changed row of `table` moved only `OBSERVATION_FIELDS`. Narrower than the
 * reconcilers' `semanticTableToken`: a renewed activity record (its sequence and
 * expiry) is a change here, because phones show the activity until it expires.
 */
function observationOnly(
  table: OwnedTableName, previous: OwnerStateSnapshot, next: OwnerStateSnapshot, changes: OwnerStateChanges | undefined,
): boolean {
  const fields = OBSERVATION_FIELDS[table] as readonly string[] | undefined;
  if (!fields || semanticTableToken(previous, table) !== semanticTableToken(next, table)) return false;
  const moved = (before: object | undefined, after: object | undefined) => {
    if (!before || !after) return true;
    const a = before as Record<string, unknown>, b = after as Record<string, unknown>;
    return Object.keys({ ...a, ...b }).some((field) => !fields.includes(field) && a[field] !== b[field] &&
      JSON.stringify(a[field]) !== JSON.stringify(b[field]));
  };
  let substantive = false;
  if (changes) changes.forEach(table, (before, after) => { substantive ||= moved(before, after); });
  else {
    const before = previous.table(table) as unknown as { all(): object[]; get(key: unknown): object | undefined };
    const after = next.table(table) as unknown as { all(): Array<{ id: unknown }> };
    substantive = before.all().length !== after.all().length ||
      after.all().some((row) => moved(before.get(row.id), row));
  }
  return !substantive;
}
/** The scopes an owner state transition invalidates. */
export function ownedScopeChanges(
  previous: OwnerStateSnapshot, next: OwnerStateSnapshot, changes?: OwnerStateChanges,
): Set<CompanionScope> {
  const scopes = new Set<CompanionScope>();
  for (const table of changes?.tables() ?? observedTables) {
    if (!changes && previous.table(table) === next.table(table)) continue;
    const mapped = mappedScopes[table];
    if (mapped) {
      // Only observation fields moved (heartbeat, bridge expiry, contact time,
      // call counter). Views show them as of their last real change: a host's
      // last contact is live from its connection while it is connected, and a
      // session's presence comes from its attachments (presenceChangeScopes).
      if (observationOnly(table, previous, next, changes)) continue;
      for (const scope of mapped) scopes.add(scope);
      continue;
    }
    if (table === 'companionDevices') {
      if (changes) {
        changes.forEach(table, (before, after) => {
          if (visibleDeviceChanged(before, after)) scopes.add('me');
        });
      } else if (devicesChangedForMe(previous, next)) scopes.add('me');
    } else if (table === 'companionFollows' || table === 'companionDaemonFollows') {
      // Both device/target pairs are primary keys, so a re-follow keeps the same membership.
      if (changes) {
        changes.forEach(table, (before, after) => {
          if (Boolean(before) !== Boolean(after)) scopes.add('me');
        });
      } else if (followKeys(previous, table) !== followKeys(next, table)) scopes.add('me');
    } else if (table === 'versions') {
      if (changes) {
        changes.forEach(table, (before, after) => {
          const row = after ?? before;
          if (row && before?.version !== after?.version) addSettingScopes(scopes, row.name);
        });
      } else {
        for (const key of changedSettings(previous, next)) addSettingScopes(scopes, key);
      }
    }
  }
  return scopes;
}
/**
 * Transcript changes between two owner snapshots: `false` when the portal event head
 * stayed, otherwise the sessions whose `portalEventCursor` moved, or `true` when the
 * head moved and no remaining session's cursor did (unattributable, so no hint).
 */
export function portalEventsAdvanced(
  previous: OwnerStateSnapshot, next: OwnerStateSnapshot, changes?: OwnerStateChanges,
): boolean | string[] {
  if (previous.setting(PORTAL_EVENT_HEAD) === next.setting(PORTAL_EVENT_HEAD)) return false;
  if (changes) {
    const ids: string[] = [];
    changes.forEach('agentSessions', (before, after) => {
      if (after && before?.portalEventCursor !== after.portalEventCursor) ids.push(after.id);
    });
    return ids.length ? ids : true;
  }
  const before = previous.sessions;
  const ids = next.sessions
    .all()
    .filter((session) => before.get(session.id)?.portalEventCursor !== session.portalEventCursor)
    .map((session) => session.id);
  return ids.length ? ids : true;
}

/** Conversations of Iris Chat that look different now, by their user; an empty set for one of their projects or tasks. */
export function chatChanges(previous: OwnerStateSnapshot, next: OwnerStateSnapshot, changes?: OwnerStateChanges): Map<number, Set<string>> {
  interface Owned { id: string; userId: number }
  const found = new Map<number, Set<string>>();
  const of = (userId: number) => found.get(userId) ?? found.set(userId, new Set()).get(userId)!;
  const each = <N extends 'chatConversations' | 'chatProjects' | 'chatTasks'>(table: N, tell: (row: Owned) => void) => {
    if (previous.table(table) === next.table(table)) return;
    if (changes) return changes.forEach(table, (before, after) => { const row = after ?? before; if (row) tell(row as unknown as Owned); });
    const rows = (snapshot: OwnerStateSnapshot) => new Map((snapshot.table(table).all() as unknown as readonly Owned[]).map((row) => [row.id, row]));
    const before = rows(previous), after = rows(next);
    for (const row of [...before.values(), ...after.values()]) if (before.get(row.id) !== after.get(row.id)) tell(row);
  };
  each('chatConversations', (row) => of(row.userId).add(row.id));
  each('chatProjects', (row) => void of(row.userId));
  each('chatTasks', (row) => void of(row.userId));
  return found;
}

export function daemonSessionAliases(snapshot: OwnerStateSnapshot, portalIds: readonly string[]): string[] {
  const bindings = snapshot.table('hostDaemonPortalBindings');
  return portalIds.flatMap(id => {
    const binding = bindings.get(id);
    return binding ? [binding.daemonSessionId] : [];
  });
}
/** Owner connection presence by attachment topic. */
export function presenceScopes(topic: string | undefined): CompanionScope[] {
  if (topic === 'daemon') return ['agents', 'hosts'];
  if (topic === 'provider') return ['agents', 'quotas'];
  return ['agents', 'rooms'];
}
/**
 * Scopes one presence change wakes. A connection that joins an already
 * connected session, receiver, relay or daemon, or leaves one that stays
 * connected, changes nothing a view shows (presence is per session, not per
 * connection), so it wakes nothing; a first attach, a last detach and a
 * changed attachment state do.
 */
export function presenceChangeScopes(change: PresenceChange, presence: ConnectionPresence): CompanionScope[] {
  const scopes = presenceScopes(change.attachment.scope.topic);
  if (change.kind === 'metadata') return scopes;
  const remaining = sameRoleAttachments(change.attachment, presence);
  if (remaining === null) return scopes;
  return remaining === (change.connected ? 1 : 0) ? scopes : [];
}
/** Live attachments sharing the changed attachment's role; null when the topic has no such count. */
function sameRoleAttachments(attachment: PresenceChange['attachment'], presence: ConnectionPresence): number | null {
  const { scope } = attachment;
  if ((scope.topic === 'session' || scope.topic === 'receiver') && scope.session_id && scope.binding_generation !== undefined)
    return presence.session(scope.session_id, scope.binding_generation, scope.topic).length;
  if (scope.topic === 'daemon' && scope.native_instance_id)
    return presence.all().filter((other) =>
      other.hostId === attachment.hostId && other.scope.topic === 'daemon' && other.scope.native_instance_id === scope.native_instance_id).length;
  return null;
}
/** Per-scope `epoch:sequence` revisions, advanced only by changes mapped to that scope. */
export class ScopeRevisions {
  private readonly counts = new Map<CompanionScope, number>();
  bump(scopes: Iterable<CompanionScope>): void {
    for (const scope of scopes) this.counts.set(scope, (this.counts.get(scope) ?? 0) + 1);
  }
  value(epoch: string, scope: CompanionScope): string {
    return `${epoch}:${this.counts.get(scope) ?? 0}`;
  }
}

/** At most this many ids per hint; a larger set is omitted (the client refreshes what is open). */
export const MAX_FRAME_HINTS = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
interface Hints {
  sessions: Set<string>;
  rooms: Set<string>;
  /** A change of that scope with no id was seen: the frame carries no hint. */
  sessionsUnknown: boolean;
  roomsUnknown: boolean;
  /** Changed conversations of Iris Chat by their user: nobody else hears that something changed at all. */
  chats: Map<number, Set<string>>;
}
const emptyHints = (): Hints => ({ sessions: new Set(), rooms: new Set(), sessionsUnknown: false, roomsUnknown: false, chats: new Map() });
function hintId(payload: unknown, key: string): string | undefined {
  const value = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
}

/** A `room_activity` frame is valid for this long unless renewed; clients expire it themselves. */
export const ROOM_ACTIVITY_TTL_S = 8;
const ROOM_ACTIVITY_RENEW_MS = 4_000;

interface Client {
  socket: CompanionSocket;
  token: string | undefined;
  capabilities: readonly string[];
  userId?: number;
  lastPing: number;
  expiry?: ReturnType<typeof setTimeout>;
}

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Companion live check timed out')), 10_000);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Event-driven authorization and invalidations; periodic frames are transport-only. */
export class CompanionLive {
  private readonly clients = new Set<Client>();
  private readonly interval: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeState?: () => void;
  private scheduled?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private pending = new Set<CompanionScope>();
  private previous?: CompanionRevisions;
  private hints = emptyHints();
  private stopped = false;
  /** room id -> signature of the last frame sent; renewed while the room stays active. */
  private activeRooms = new Map<string, string>();
  private activity?: ReturnType<typeof setInterval>;
  private activityRunning?: Promise<void>;

  constructor(private readonly sources: CompanionLiveSources) {
    this.interval = setInterval(() => trafficCensus.tick('companion-ping', () => { for (const client of this.clients) this.send(client, { type: 'ping' }); }), 15_000);
    if (this.sources.roomActivity) {
      this.activity = setInterval(() => {
        if (this.activeRooms.size) void trafficCensus.tick('companion-room-activity', () => this.refreshActivity());
      }, ROOM_ACTIVITY_RENEW_MS);
      this.activity.unref();
    }
    // A watched table change carries no ids and leaves collected hints in place:
    // the publishes that accompany session and room actions supply them.
    this.unsubscribeState = this.sources.subscribe?.((scopes, options) => {
      const sessions = options?.unknownSessions;
      if (this.clients.size) for (const [user, ids] of options?.chats ?? []) this.chatHint(user, ids);
      if (!scopes) this.unknownHints();
      else if (sessions === true && this.clients.size) this.hints.sessionsUnknown = true;
      else if (Array.isArray(sessions) && this.clients.size)
        for (const id of sessions) {
          if (UUID.test(id)) this.hints.sessions.add(id.toLowerCase());
          else this.hints.sessionsUnknown = true;
        }
      this.schedule(...(scopes ?? LEGACY_SCOPES));
    });
    this.interval.unref();
    this.unsubscribe = wsPublisher.subscribe(({ type, payload }) => {
      const scopes = publisherScopes(type);
      if (!scopes.length) return;
      this.schedule(...scopes);
      if (this.stopped || !this.clients.size) return;
      // Only events about transcript or room content touch the hints; an event
      // of that kind without a usable id means "unknown", so the frame drops them.
      if (type.startsWith('agent_portal.')) {
        const id = hintId(payload, 'session_id');
        if (id) this.hints.sessions.add(id);
        else this.hints.sessionsUnknown = true;
      }
      if (type.startsWith('agent_room_chat.') || type.startsWith('agent_messaging.')) {
        const id = type.startsWith('agent_room_chat.') ? hintId(payload, 'room_id') : undefined;
        if (id) this.hints.rooms.add(id);
        else this.hints.roomsUnknown = true;
      }
      if (type === 'chat.changed') {
        const id = hintId(payload, 'conversation_id'), user = (payload as { user_id?: unknown }).user_id;
        if (id && typeof user === 'number') this.chatHint(user, [id]);
      }
    });
  }

  private chatHint(user: number, ids: Iterable<string>): void {
    const known = this.hints.chats.get(user) ?? new Set();
    for (const id of ids) known.add(id);
    this.hints.chats.set(user, known);
  }

  private unknownHints(): void {
    this.hints.sessionsUnknown = true;
    this.hints.roomsUnknown = true;
  }

  attach(socket: CompanionSocket, token: string | undefined): void {
    const client: Client = { socket, token, capabilities: [], lastPing: Date.now() };
    this.clients.add(client);
    const cleanup = () => { clearTimeout(client.expiry); this.clients.delete(client); };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    this.send(client, { type: 'hello', ...wsPublisher.cursor(), resync: true });
    this.schedule(...ALL_SCOPES);
    this.unknownHints();
  }

  private send(client: Client, frame: Record<string, unknown>): void {
    if (this.stopped || !this.clients.has(client)) return;
    try {
      if (client.socket.readyState !== 1 || client.socket.bufferedAmount > 64 * 1024) {
        this.close(client, 1013);
        return;
      }
      client.socket.send(JSON.stringify({ ...frame, ts: new Date().toISOString() }));
      trafficCensus.wsOut('companion', String(frame.type));
    } catch {
      this.close(client, 1013);
    }
  }

  private close(client: Client, code: number): void {
    this.clients.delete(client); clearTimeout(client.expiry);
    try {
      client.socket.close(code);
    } catch {
      /* disconnected */
    }
  }

  private schedule(...scopes: CompanionScope[]): void {
    if (this.stopped || !this.clients.size) return;
    for (const scope of scopes) this.pending.add(scope);
    if (this.running || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      this.running = trafficCensus.tick('companion-flush', () => this.flush()).finally(() => {
        this.running = undefined;
        if (this.pending.size) this.schedule();
      });
    }, 50);
    this.scheduled.unref();
  }

  private async flush(): Promise<void> {
    const scopes = this.pending;
    this.pending = new Set();
    const hints = this.hints;
    this.hints = emptyHints();
    try {
      const checked = await Promise.all(
        [...this.clients].map(async (client) => {
          try {
            const authorization = await bounded(this.sources.authorize(client.token));
            const capabilities = 'capabilities' in authorization ? authorization.capabilities : authorization;
            if ('expiresAt' in authorization) {
              const remaining = Date.parse(authorization.expiresAt) - Date.now();
              if (!Number.isFinite(remaining) || remaining <= 0) { this.close(client, 4001); return null; }
              clearTimeout(client.expiry);
              client.expiry = setTimeout(() => remaining <= 2_147_483_647 ? this.close(client, 4001) : this.schedule('me'), Math.min(remaining, 2_147_483_647)); client.expiry.unref();
            }
            if (JSON.stringify(capabilities) !== JSON.stringify(client.capabilities)) scopes.add('me');
            client.capabilities = capabilities;
            return this.clients.has(client) ? client : null;
          } catch (error) {
            this.close(client, (error as { status?: number }).status === 401 ? 4001 : 1013);
            return null;
          }
        }),
      );
      const authorized = checked.filter((client): client is Client => client !== null);
      if (!authorized.length || this.stopped) return;
      const next = await bounded(this.sources.revisions());
      if (next.agents !== this.previous?.agents) scopes.add('agents');
      if (next.quotas !== this.previous?.quotas) scopes.add('quotas');
      if (next.approvals !== this.previous?.approvals) scopes.add('approvals');
      if (next.hosts !== this.previous?.hosts) {
        scopes.add('hosts');
        // Remote conversation presence is projected from daemon health too.
        // A lost daemon can leave its durable session unchanged, so refresh
        // agent cards even when no Portal event or agent revision changed.
        scopes.add('agents');
      }
      this.previous = next;
      const sessions = this.hintList(hints.sessionsUnknown, hints.sessions, true);
      const rooms = this.hintList(hints.roomsUnknown, hints.rooms, false);
      for (const client of authorized) {
        // The revision snapshot may await I/O in legacy fixtures. Recheck before delivery.
        try {
          const current = await bounded(this.sources.authorize(client.token));
          client.capabilities = 'capabilities' in current ? current.capabilities : current;
          client.userId = 'capabilities' in current ? current.userId : undefined;
          if ('expiresAt' in current && Date.parse(current.expiresAt) <= Date.now()) { this.close(client, 4001); continue; }
        } catch (error) { this.close(client, (error as { status?: number }).status === 401 ? 4001 : 1013); continue; }
        const chats = client.userId === undefined ? undefined : hints.chats.get(client.userId);
        const allowed = [...scopes].filter((scope) => scopeAllowed(scope, client.capabilities) && (scope !== 'chat' || chats));
        if (allowed.length)
          this.send(client, {
            type: 'changed',
            scopes: allowed,
            ...(sessions && allowed.includes('agents') ? { sessions } : {}),
            ...(rooms && allowed.includes('rooms') ? { rooms } : {}),
            ...(chats && allowed.includes('chat') && chats.size <= MAX_FRAME_HINTS ? { chats: [...chats].sort() } : {}),
            ...wsPublisher.cursor(),
          });

      }
      if (scopes.has('agents') || scopes.has('rooms')) await this.refreshActivity();
    } catch {
      for (const client of this.clients) this.close(client, 1013);
    }
  }

  /** Hint ids for one frame, or undefined when unknown, empty or above the bound. */
  private hintList(unknown: boolean, ids: ReadonlySet<string>, aliases: boolean): string[] | undefined {
    if (unknown || !ids.size) return undefined;
    const all = new Set(ids);
    if (aliases && this.sources.sessionAliases)
      for (const id of this.sources.sessionAliases([...ids])) if (UUID.test(id)) all.add(id.toLowerCase());
    return all.size <= MAX_FRAME_HINTS ? [...all].sort() : undefined;
  }

  /**
   * Send `room_activity` frames to clients holding `agent_messaging.read`: one per active
   * room (renewed every few seconds while it stays active, TTL 8 s) and one with an empty
   * actor list when a room stops being active. Outside the revision path; never persisted.
   */
  private refreshActivity(): Promise<void> {
    if (!this.sources.roomActivity || this.stopped) return Promise.resolve();
    if (this.activityRunning) return this.activityRunning;
    this.activityRunning = (async () => {
      const readers = [...this.clients].filter((c) => c.capabilities.includes('agent_messaging.read'));
      if (!readers.length) {
        this.activeRooms.clear();
        return;
      }
      let rooms: readonly RoomActivity[];
      try {
        rooms = await bounded(this.sources.roomActivity!());
      } catch {
        return;
      }
      const next = new Map<string, string>();
      const frames: Record<string, unknown>[] = [];
      for (const room of rooms) {
        const actors = room.actors.map((a) => ({ address_id: a.address_id, name: a.name, state: a.state }));
        next.set(room.room_id, JSON.stringify(actors));
        frames.push({ type: 'room_activity', room_id: room.room_id, actors, ttl_s: ROOM_ACTIVITY_TTL_S });
      }
      for (const id of this.activeRooms.keys())
        if (!next.has(id)) frames.push({ type: 'room_activity', room_id: id, actors: [], ttl_s: 0 });
      this.activeRooms = next;
      for (const client of this.clients)
        if (client.capabilities.includes('agent_messaging.read')) for (const frame of frames) this.send(client, frame);
    })().finally(() => {
      this.activityRunning = undefined;
    });
    return this.activityRunning;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.interval);
    clearInterval(this.activity);
    clearTimeout(this.scheduled);
    this.pending.clear();
    this.unsubscribe(); this.unsubscribeState?.();
    for (const client of this.clients) this.close(client, 1001);
    await this.running;
  }
}
