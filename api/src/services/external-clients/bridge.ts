/**
 * Runtime half of the external Communication Interface (docs/external-clients.md).
 *
 * An external client has no wrapper, so the server runs a *virtual native
 * session* on its behalf under the server-owned `external` host: a registered
 * session + address, a native-control row, and a presence attachment that exists
 * while the client's poll is open (plus a grace window). Delivery then uses the
 * ordinary owned-messaging claim/ack/reply services, unchanged.
 *
 * Everything here is deliberately thin: the messaging rules (FIFO, leases,
 * idempotency, task results) stay in `services/agent-messaging/owned-*`.
 */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { externalClients, type ExternalClient, type Host } from '../../db/schema.js';
import type { Env } from '../../env.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { pollOwnedControl, realignOwnedControl } from '../../control-plane/streams/native-control.js';
import { mutateOwnerState, ownerRuntimeFor, requireOwnerRuntime, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageReleaseFixedName } from '../../control-plane/state/names.js';
import { registerOwnedMessagingSession } from '../../control-plane/state/session-registration.js';
import { requestHost } from '../../control-plane/state/admission.js';
import { claimOwnedDelivery } from '../agent-messaging/owned-claim.js';
import { acknowledgeOwnedDelivery } from '../agent-messaging/owned-delivery.js';
import { replyOwnedMessage } from '../agent-messaging/owned-reply.js';
import { sendOwnedMessage } from '../agent-messaging/owned-send.js';
import { discoverOwnedAddresses } from '../agent-messaging/owned-discovery.js';
import { writeExternalClients } from './write.js';
import { AGENT_MESSAGING_MAX_BODY_BYTES as MAX_MESSAGE_BYTES } from '../agent-messaging/constants.js';
import type { MessageDelivery } from '../agent-messaging/types.js';
import type { Engine } from '../../util/engine.js';
import { ENGINE_EXTERNAL } from '../../util/engine.js';
import { EXTERNAL_ROLE } from '../internal-hosts.js';
import { nowIso } from '../../util/timestamp.js';
import { bridgeTokenFor } from './keys.js';
import { isExternalTrust, oneLine } from './normalize.js';
import { setExternalRoomEntry } from './room-index.js';
import { AgentRoomChat } from '../agent-room-chat/index.js';
import type { Room, RoomEvent } from '../agent-room-chat/contracts.js';
import { createAgentMessagingService } from '../agent-messaging.js';
import { SERVER_ADDRESS_ID } from '../agent-messaging/groups.js';
import { ownedAddressPresence } from '../../control-plane/state/presence-notices.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';

export const POLL_MAX_WAIT_SECONDS = 25;
/** An open poll or heartbeat keeps the client "listening" for this long. */
export const PRESENCE_GRACE_MS = 90_000;
/**
 * How often a poll's time is stored. Readers of `last_poll_at` (the console's
 * "listening" rule: a poll within 90 s) see the live time from memory
 * (`liveLastPoll`); the stored value only has to survive a restart, after which
 * a listening client polls again within seconds.
 */
const TOUCH_INTERVAL_MS = 10 * 60_000;
/** Per owner (or, without one, per handle): every service instance over it shares the map. */
function perOwner<T>(store: WeakMap<object, Map<string, T>>, db: Database): Map<string, T> {
  let key: object = db;
  try {
    key = ownerRuntimeFor(db);
  } catch {
    /* no owner bound (boot, tests): the handle itself */
  }
  let map = store.get(key);
  if (!map) store.set(key, (map = new Map()));
  return map;
}
const lastPolls = new WeakMap<object, Map<string, string>>();
function pollTimes(db: Database): Map<string, string> {
  return perOwner(lastPolls, db);
}
/**
 * Bumped when an admin change makes a client row stale (`forget`, `drop`,
 * `forgetPolls`). Shared like the poll times: admin changes reach only the admin
 * routes' service, while other services (the connector catalog) run their own bridge.
 */
const rowEpochs = new WeakMap<object, Map<string, number>>();
/** The newest poll time of a client: the stored one, or a later one seen by this owner. */
export function liveLastPoll(db: Database, clientId: string, stored: string | null): string | null {
  const live = pollTimes(db).get(clientId);
  return live && (!stored || Date.parse(live) > Date.parse(stored)) ? live : stored;
}
/** How long a registered virtual session is reused before it is re-registered. */
const ENSURE_CACHE_MS = 30_000;
export const ADAPTER_PROTOCOL = 'external-rest-v1';

export class ExternalCallError extends ApiError {
  constructor(status: number, code: string, message: string, headers?: Record<string, string>) {
    super(message, { status, code, headers });
  }
}

export interface DirectoryEntry {
  id: string;
  name: string | null;
  engine: string;
  fqdn: string;
  cwd: string | null;
  task_title: string | null;
  presence: string;
  last_seen_at: string;
}

interface Virtual {
  /** The client's stored row, read fresh by `ensure`: trust and description are never stale. */
  client: ExternalClient;
  runtime: OwnerRuntime;
  host: Host;
  sessionId: string;
  token: string;
  addressId: string;
  instanceId: string;
}

interface Presence {
  detach(): void;
  abort(): void;
  timer?: ReturnType<typeof setTimeout>;
}

export class ExternalBridge {
  private readonly presence = new Map<string, Presence>();
  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly keyring: Keyring,
  ) {}

  /**
   * The server-owned host that carries every external session; created at boot.
   * Read from owner state: `hosts.internal_role` has no index, and a query here
   * scanned the table on every re-registration.
   */
  private externalHost(runtime: OwnerRuntime): Host {
    const row = runtime.state.snapshot().hosts.all().find((host) => host.internalRole === EXTERNAL_ROLE);
    if (!row) throw new ServiceUnavailableError('External clients are not provisioned', 'external_host_missing');
    // No request presented a credential; registration uses the host's derived fingerprint.
    return requestHost(row, '');
  }

  private readonly ensuring = new Map<string, Promise<unknown>>();
  private readonly touched = new Map<string, number>();
  /** Clients whose newest poll time lives in memory only; written on shutdown. */
  private readonly unsaved = new Set<string>();
  private get rowEpoch(): Map<string, number> {
    return perOwner(rowEpochs, this.db);
  }
  private readonly cache = new Map<string, { at: number; value: Virtual }>();

  /**
   * Register (or refresh) the client's virtual session; stable address across
   * restarts. Serialised per client and re-reading the stored row, so concurrent
   * first calls (or a caller holding a stale row) never mint a second address.
   */
  async ensure(client: ExternalClient): Promise<Virtual> {
    const hit = this.cache.get(client.id);
    if (hit && Date.now() - hit.at < ENSURE_CACHE_MS) return hit.value;
    const previous = this.ensuring.get(client.id) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.ensureLocked(client));
    const tail = run.catch(() => undefined);
    this.ensuring.set(client.id, tail);
    void tail.then(() => {
      if (this.ensuring.get(client.id) === tail) this.ensuring.delete(client.id);
    });
    return run.then((value) => {
      this.cache.set(client.id, { at: Date.now(), value });
      return value;
    });
  }

  /** Forget the cached session binding, e.g. after the client row changed. */
  forget(clientId: string): void {
    this.cache.delete(clientId);
    this.rowEpoch.set(clientId, (this.rowEpoch.get(clientId) ?? 0) + 1);
  }

  /**
   * The client is gone: its in-memory poll time and write bookkeeping go with it.
   * Its row epoch is bumped, never dropped: a registration that read the row before
   * the delete must still see a change and re-read, or it would re-seat the client.
   */
  forgetPolls(clientId: string): void {
    pollTimes(this.db).delete(clientId);
    this.touched.delete(clientId);
    this.unsaved.delete(clientId);
    this.rowEpoch.set(clientId, (this.rowEpoch.get(clientId) ?? 0) + 1);
  }

  /** Store the poll times still held in memory; called when the server shuts down. */
  async flushPolls(): Promise<void> {
    const times = pollTimes(this.db);
    for (const id of [...this.unsaved]) {
      const at = times.get(id);
      this.unsaved.delete(id);
      if (!at) continue;
      await writeExternalClients(this.db, 'external_client.touch', { id }, (tx) =>
        tx.update(externalClients).set({ lastPollAt: at }).where(eq(externalClients.id, id)),
      );
    }
  }

  private async ensureLocked(given: ExternalClient): Promise<Virtual> {
    const epoch = this.rowEpoch.get(given.id) ?? 0;
    const [stored] = await this.db.select().from(externalClients).where(eq(externalClients.id, given.id)).limit(1);
    const client = stored ?? given;
    // A disable racing an in-flight call must not re-take the name it just released.
    if (client.enabled !== 1) throw new ExternalCallError(403, 'client_disabled', 'This client is disabled');
    const runtime = requireOwnerRuntime(this.db);
    const host = this.externalHost(runtime);
    const token = bridgeTokenFor(client.id, client.bridgeSecret);
    const attempt = async (sessionId: string) =>
      registerOwnedMessagingSession(
        runtime,
        host,
        {
          engine: ENGINE_EXTERNAL as unknown as Engine,
          username: `external-${client.id.slice(0, 8)}`,
          cwd: `/external/${client.id}`,
          invocationKind: 'interactive',
          sessionId,
          bridgeToken: token,
          requestedAddress: client.addressId ? `agent:${client.addressId}` : null,
          continuity: 'reset',
          // The address always carries the configured name; it is reserved against the pool.
          fixedName: client.name,
          adapterProtocol: ADAPTER_PROTOCOL,
          // Room chat over REST (docs/external-clients.md → Chat rooms): operator rounds are delivered.
          adapterCapabilities: { execution_contract_version: 2, shared_room_chat_version: 1 },
        },
        this.env,
      );
    let sessionId = client.sessionId ?? randomUUID();
    let result: Record<string, unknown>;
    try {
      result = await attempt(sessionId);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'agent_session_finished' && code !== 'agent_session_conflict') throw error;
      sessionId = randomUUID();
      result = await attempt(sessionId);
    }
    if (result.enabled === false)
      throw new ExternalCallError(503, 'messaging_disabled', 'Agent messaging is disabled on this server');
    const address = result.address as { id: string };
    if (client.sessionId !== sessionId || client.addressId !== address.id) {
      await writeExternalClients(this.db, 'external_client.bind_session', { id: client.id }, (tx) =>
        tx
          .update(externalClients)
          .set({ sessionId, addressId: address.id, updatedAt: nowIso() })
          .where(eq(externalClients.id, client.id)),
      );
    }
    // A disable or cleared project view during registration must not be re-seated. Admin changes
    // go through the service, which calls `forget`/`drop`: re-read only when one did, so the
    // common 30 s re-registration reads the row once.
    const changed = (this.rowEpoch.get(client.id) ?? 0) !== epoch;
    const [current] = changed
      ? await this.db.select().from(externalClients).where(eq(externalClients.id, client.id)).limit(1)
      : [client];
    setExternalRoomEntry(current ? { ...current, addressId: address.id } : null, client.id);
    const snapshot = runtime.state.snapshot();
    const instanceId = snapshot.table('agentNativeControls').get(sessionId)?.instanceId ?? randomUUID();
    // The control row only serves native stop, but the delivery claim requires it to match the session's
    // current binding. A re-registration can leave it stale (native_stop_binding_changed on every call,
    // agent_messaging_lease_lost on claim), so realign it: an external client has no process to stop.
    try {
      await pollOwnedControl(runtime, sessionId, instanceId);
    } catch (error) {
      if ((error as { code?: string }).code !== 'native_stop_binding_changed') throw error;
      await realignOwnedControl(runtime, sessionId, instanceId);
    }
    return { client, runtime, host, sessionId, token, addressId: address.id, instanceId };
  }

  /**
   * Attach presence for this client; a newer attachment replaces (and aborts) the older poll.
   * The new attachment comes first, so back-to-back polls never show the session
   * disconnected (each such edge was a `heartbeat_at` write).
   */
  private attach(client: ExternalClient, v: Virtual, graceMs = PRESENCE_GRACE_MS): { signal: AbortSignal; release(): void } {
    const previous = this.presence.get(client.id);
    const session = v.runtime.state.snapshot().sessions.get(v.sessionId)!;
    const handle = ownerPresence(v.runtime).attach({
      connectionId: `external:${client.id}:${randomUUID()}`,
      hostId: v.host.id,
      username: session.username,
      scope: {
        topic: 'session',
        session_id: v.sessionId,
        binding_generation: session.bindingGeneration,
        native_instance_id: v.instanceId,
      },
    });
    const controller = new AbortController();
    const entry: Presence = { detach: () => handle.detach(), abort: () => controller.abort() };
    this.presence.set(client.id, entry);
    if (previous) {
      previous.abort();
      previous.detach();
      if (previous.timer) clearTimeout(previous.timer);
    }
    return {
      signal: controller.signal,
      release: () => {
        if (this.presence.get(client.id) !== entry) return;
        entry.timer = setTimeout(() => {
          if (this.presence.get(client.id) === entry) this.presence.delete(client.id);
          entry.detach();
        }, graceMs);
        entry.timer.unref?.();
      },
    };
  }

  /**
   * Keep presence alive between polls without opening one. A client this process
   * answers for itself (Iris Chat) holds it longer: it is there as long as the process is.
   */
  async heartbeat(client: ExternalClient, graceMs = PRESENCE_GRACE_MS): Promise<{ addressId: string }> {
    const v = await this.ensure(client);
    const held = this.attach(client, v, graceMs);
    held.release();
    await this.touch(client);
    return { addressId: v.addressId };
  }

  private async touch(client: ExternalClient): Promise<void> {
    const at = nowIso();
    pollTimes(this.db).set(client.id, at);
    // Each write is an owner command; memory serves the live time in between.
    const last = this.touched.get(client.id) ?? 0;
    if (Date.now() - last < TOUCH_INTERVAL_MS) {
      this.unsaved.add(client.id);
      return;
    }
    this.touched.set(client.id, Date.now());
    this.unsaved.delete(client.id);
    await writeExternalClients(this.db, 'external_client.touch', { id: client.id }, (tx) =>
      tx.update(externalClients).set({ lastPollAt: at }).where(eq(externalClients.id, client.id)),
    );
  }

  /**
   * One poll. Returns at most one message (the mailbox is strictly FIFO with one
   * unacknowledged message in flight); an unacknowledged message is returned
   * again on every poll until acknowledged.
   */
  async poll(client: ExternalClient, waitSeconds: number): Promise<MessageDelivery | null> {
    const v = await this.ensure(client);
    const { signal, release } = this.attach(client, v);
    await this.touch(client);
    const deadline = Date.now() + Math.min(Math.max(waitSeconds, 0), POLL_MAX_WAIT_SECONDS) * 1000;
    try {
      for (;;) {
        const delivery = await this.claimOnce(v);
        if (delivery) return delivery;
        const left = deadline - Date.now();
        if (left <= 0 || signal.aborted) return null;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            unsubscribe();
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(left, 1000));
          const unsubscribe = v.runtime.state.subscribe(done);
          signal.addEventListener('abort', done, { once: true });
        });
        if (signal.aborted) return null;
      }
    } finally {
      release();
    }
  }

  private async claimOnce(v: Virtual): Promise<MessageDelivery | null> {
    const snapshot = v.runtime.state.snapshot();
    const owner = `session:${v.sessionId}`;
    const open = snapshot.messages
      .by('targetAddressId', v.addressId)
      .find((row) => row.status === 'leased' && row.leaseOwner === owner && row.claimId);
    return claimOwnedDelivery(this.db, v.runtime, this.keyring, {
      targetAddressIds: [v.addressId],
      leaseOwner: owner,
      claimId: open?.claimId ?? randomUUID(),
      relayGeneration: null,
      skipReceiveCapable: false,
      informationalOnly: false,
      deliveryTimingEnabled: true,
      // A poll has no turn: immediate mail is fetched like any other (feedback bc801c25).
      pollReceiver: true,
      smartQueue: false,
      peerBatch: false,
    });
  }

  /** Acknowledge by message id; idempotent and tolerant of stale claims. */
  async ack(client: ExternalClient, messageIds: string[]): Promise<{ acked: string[]; unknown: string[] }> {
    const v = await this.ensure(client);
    const acked: string[] = [];
    const unknown: string[] = [];
    for (const id of messageIds) {
      const row = v.runtime.state.snapshot().messages.get(id);
      if (!row || row.targetAddressId !== v.addressId) {
        unknown.push(id);
        continue;
      }
      if (row.status !== 'leased' || row.leaseOwner !== `session:${v.sessionId}` || !row.claimId) {
        acked.push(id); // already acknowledged, finished or redelivered elsewhere
        continue;
      }
      await acknowledgeOwnedDelivery(
        this.db,
        v.runtime,
        this.keyring,
        id,
        { claimId: row.claimId, outcome: row.workKind ? 'accepted' : 'completed' },
        `session:${v.sessionId}`,
        null,
        v.sessionId,
      );
      acked.push(id);
    }
    return { acked, unknown };
  }

  async send(
    client: ExternalClient,
    body: {
      clientMessageId: string;
      kind?: 'message' | 'request';
      connector?: import('../connectors/work.js').ConnectorWork;
      to: string;
      content: string;
      conversationId?: string | null;
      deliveryClass?: string;
      relatedWorkId?: string | null;
      ttlSeconds?: number | null;
      /** Server code only: what this one message is and which trust it carries, instead of the client's own. */
      stamp?: Pick<ExternalClient, 'description' | 'trust'>;
    },
  ): Promise<Record<string, unknown>> {
    this.assertSize(body.content);
    const v = await this.ensure(client);
    return sendOwnedMessage(this.db, v.runtime, this.keyring, v.sessionId, v.token, {
      to: body.to,
      content: stampExternalContent({ ...v.client, ...body.stamp }, body.content),
      kind: body.kind,
      connector: body.connector,
      clientMessageId: body.clientMessageId,
      conversationId: body.conversationId ?? null,
      ttlSeconds: body.ttlSeconds ?? null,
      queue: {
        delivery_class: (body.deliveryClass as 'information') ?? 'information',
        delivery_timing: 'after_turn',
        ...(body.relatedWorkId ? { related_work_id: body.relatedWorkId } : {}),
      },
    });
  }

  async reply(
    client: ExternalClient,
    body: { clientMessageId: string; replyTo: string; content: string; ttlSeconds?: number | null },
  ): Promise<Record<string, unknown>> {
    this.assertSize(body.content);
    const v = await this.ensure(client);
    // An operator round (`room_request`) is answered in its room, never privately.
    if (v.runtime.state.snapshot().messages.get(body.replyTo)?.senderAddressId === SERVER_ADDRESS_ID)
      throw new ExternalCallError(400, 'use_room_send', 'Answer this room request with POST /rooms/send, reply_to=event_id');
    return replyOwnedMessage(
      this.db,
      v.runtime,
      this.keyring,
      { kind: 'session', id: v.sessionId, token: v.token },
      body.replyTo,
      { content: stampExternalContent(v.client, body.content), clientMessageId: body.clientMessageId, ttlSeconds: body.ttlSeconds ?? null },
    );
  }

  /** Report a work outcome for a message the client accepted. */
  async result(
    client: ExternalClient,
    body: { workId: string; status: 'succeeded' | 'failed' | 'blocked' | 'unknown'; summary: string },
  ): Promise<Record<string, unknown>> {
    const v = await this.ensure(client);
    const row = v.runtime.state.snapshot().messages.get(body.workId);
    if (!row || row.targetAddressId !== v.addressId || !row.workKind)
      throw new NotFoundError('Work message not found', 'message_not_found');
    if (!row.claimId) throw new ConflictError('Work was never delivered', 'work_not_delivered');
    return acknowledgeOwnedDelivery(
      this.db,
      v.runtime,
      this.keyring,
      body.workId,
      {
        claimId: row.claimId,
        outcome: 'completed',
        taskResult: { status: body.status, summary: oneLine(body.summary || body.status, 4096) || body.status },
      },
      `session:${v.sessionId}`,
      null,
      v.sessionId,
    );
  }

  /**
   * Peer discovery, projected to what an external client may know: who exists
   * and whether they are reachable. `role` is always null since agent roles were
   * removed; it stays in the shape for existing clients. No hosts, paths or task titles,
   * except that `scope: 'project'` (only with an admin-set project view) lists
   * the agents of that repository with their task titles and last-seen time.
   */
  async agents(
    client: ExternalClient,
    filters: {
      name?: string;
      engine?: string;
      includeOffline?: boolean;
      limit?: number;
      offset?: number;
      /** `project`: only agents of the client's project view, with task titles. */
      scope?: 'fleet' | 'project';
    },
  ): Promise<Record<string, unknown>> {
    const project = filters.scope === 'project';
    if (project && !client.projectRepositoryKey)
      throw new ExternalCallError(403, 'scope_not_granted', 'This client has no project view');
    const v = await this.ensure(client);
    // `ensure` re-reads the row: a project view removed meanwhile is honoured.
    const repositoryKey = project ? v.client.projectRepositoryKey : undefined;
    if (project && !repositoryKey)
      throw new ExternalCallError(403, 'scope_not_granted', 'This client has no project view');
    const found = (await discoverOwnedAddresses(v.runtime, v.sessionId, v.token, {
      scope: 'fleet',
      repositoryKey: repositoryKey ?? undefined,
      name: filters.name,
      engine: filters.engine as Engine | undefined,
      includeOffline: filters.includeOffline,
      limit: filters.limit,
      offset: filters.offset,
    })) as Record<string, unknown>;
    const rows = (found.addresses as Array<Record<string, unknown>>) ?? [];
    return {
      agents: rows.map((row) => ({
        address: row.address,
        name: row.name ?? null,
        alias: row.alias ?? null,
        engine: row.engine,
        presence: row.presence,
        role: null,
        // The project view adds what the project's agents are doing; still no hosts or paths.
        ...(project ? { task_title: row.task_title ?? null, last_seen_at: row.last_seen_at ?? null } : {}),
      })),
      ...(project ? { scope: 'project' } : {}),
      total: found.total ?? rows.length,
      next_offset: found.next_offset ?? null,
      server_time: nowIso(),
    };
  }

  /** The agents as a managed agent sees them, hosts and tasks included. Not for a client outside this server. */
  async directory(client: ExternalClient, filters: { name?: string; includeOffline: boolean; limit: number }): Promise<DirectoryEntry[]> {
    const v = await this.ensure(client);
    const found = await discoverOwnedAddresses(v.runtime, v.sessionId, v.token, { scope: 'fleet', ...filters });
    return found.addresses as DirectoryEntry[];
  }

  // ── Shared chat rooms (docs/external-clients.md → Chat rooms) ──────────────
  private roomChat?: AgentRoomChat;
  private rooms(): AgentRoomChat {
    return (this.roomChat ??= new AgentRoomChat(
      this.db,
      this.env,
      this.keyring,
      createAgentMessagingService(this.db, this.env, this.keyring),
    ));
  }

  /** Room-service errors in the external contract: unknown room is 404, no seat is 403. */
  private async inRoom<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof NotFoundError && error.code === 'not_found')
        throw new ExternalCallError(404, 'room_not_found', 'Room not found');
      if (error instanceof ForbiddenError)
        throw new ExternalCallError(403, 'call_forbidden', error.message);
      throw error;
    }
  }

  /** The rooms the client sits in: its project room and the rooms an admin invited it to. */
  async roomList(client: ExternalClient, offset = 0): Promise<Record<string, unknown>> {
    const v = await this.ensure(client);
    const result = (await this.inRoom(() =>
      this.rooms().list({ sessionId: v.sessionId, token: v.token }, offset, 'active'),
    )) as { enabled: boolean; rooms: Room[]; next_offset: number | null };
    const snapshot = v.runtime.state.snapshot();
    return {
      enabled: result.enabled,
      rooms: result.rooms.filter((room) => room.kind !== 'host').map((room) => this.roomView(v, snapshot, room)),
      next_offset: result.next_offset ?? null,
      server_time: nowIso(),
    };
  }

  /** One page of a room's chat, newest last; `before` pages back in history. */
  async roomEvents(
    client: ExternalClient,
    roomId: string,
    page: { before?: string; limit?: number },
  ): Promise<Record<string, unknown>> {
    const v = await this.ensure(client);
    const result = (await this.inRoom(() =>
      this.rooms().read(
        { sessionId: v.sessionId, token: v.token },
        { room_id: roomId, ...(page.before ? { before: page.before } : {}), limit: page.limit ?? 50 },
      ),
    )) as { room: Room; events: RoomEvent[]; next_before: string | null; next_after: number };
    const snapshot = v.runtime.state.snapshot();
    return {
      room: this.roomView(v, snapshot, result.room),
      events: await this.eventViews(snapshot, result.events.filter((e) => ROOM_EVENT_KINDS.has(e.kind))),
      next_before: result.next_before,
      next_after: result.next_after,
      server_time: nowIso(),
    };
  }

  /** Which of the client's rooms changed after `after` (the `agent_room_changes` sequence). */
  async roomChanges(client: ExternalClient, after: number): Promise<Record<string, unknown>> {
    const v = await this.ensure(client);
    const result = await this.inRoom(() => this.rooms().changes({ sessionId: v.sessionId, token: v.token }, after));
    return { ...result, server_time: nowIso() };
  }

  /**
   * Post into a room. The server header goes in front like on direct messages, so
   * wrapper agents reading the room see who wrote it and with which trust level.
   * External clients never start answer rounds.
   */
  async roomSend(
    client: ExternalClient,
    body: { clientRequestId: string; roomId: string; content: string; replyTo?: string },
  ): Promise<Record<string, unknown>> {
    if (String(body.content ?? '').length > EXTERNAL_ROOM_CONTENT_MAX_CHARS)
      throw new ExternalCallError(413, 'content_too_large', `content exceeds ${EXTERNAL_ROOM_CONTENT_MAX_CHARS} characters`);
    if (!String(body.content ?? '').trim())
      throw new ExternalCallError(400, 'validation_failed', 'content must not be empty');
    const v = await this.ensure(client);
    const event = (await this.inRoom(() =>
      this.rooms().send(
        { sessionId: v.sessionId, token: v.token },
        {
          room_id: body.roomId,
          client_request_id: body.clientRequestId,
          content: stampExternalContent(v.client, body.content),
          ...(body.replyTo ? { reply_to: body.replyTo } : {}),
        },
      ),
    )) as RoomEvent;
    const [view] = await this.eventViews(v.runtime.state.snapshot(), [event]);
    return { ok: true, event: view, server_time: nowIso() };
  }

  /** Whitelist projection: no session ids, binding generations, hosts or paths. */
  private roomView(v: Virtual, snapshot: OwnerStateSnapshot, room: Room): Record<string, unknown> {
    return {
      id: room.id,
      kind: room.kind,
      // A project room's stored title can be the absolute git root of the first agent.
      title: room.kind === 'project' ? posix.basename(room.title) || room.title : room.title,
      description: room.description,
      status: room.status,
      created_at: room.created_at,
      last_activity_at: room.last_activity_at ?? null,
      unread: room.unread ?? null,
      members: room.members.map((member) => {
        const address = snapshot.addresses.get(member.id);
        return {
          address: `agent:${member.id}`,
          name: member.name,
          engine: member.engine,
          presence: address ? ownedAddressPresence(v.runtime, snapshot, address) : 'offline',
        };
      }),
    };
  }

  private async eventViews(snapshot: OwnerStateSnapshot, events: RoomEvent[]): Promise<Record<string, unknown>[]> {
    const external = new Set<string>();
    for (const event of events) {
      const id = event.actor.startsWith('agent:') ? event.actor.slice(6) : '';
      const address = id ? snapshot.addresses.get(id) : undefined;
      if (address && snapshot.hosts.get(address.hostId)?.internalRole === EXTERNAL_ROLE) external.add(id);
    }
    const rows = external.size
      ? await this.db.select().from(externalClients).where(inArray(externalClients.addressId, [...external]))
      : [];
    return events.map((event) => {
      const id = event.actor.startsWith('agent:') ? event.actor.slice(6) : null;
      const address = id ? snapshot.addresses.get(id) : undefined;
      const row = id && external.has(id) ? rows.find((r) => r.addressId === id) : undefined;
      return {
        id: event.id,
        created_at: event.created_at,
        kind: event.kind,
        reply_to: event.reply_to ?? null,
        author: {
          address: id ? `agent:${id}` : null,
          name: row?.name ?? event.name,
          engine: id ? (address?.engine ?? null) : 'operator',
          ...(id && external.has(id)
            ? {
                trust: row && isExternalTrust(row.trust) ? row.trust : 'untrusted',
                description: row?.description ?? '',
              }
            : {}),
          ...(event.author_role === 'owner' ? { role: 'owner' } : {}),
        },
        // Only our own header is removed, and only from an external author's event:
        // a line another member typed stays visible.
        content: id && external.has(id) ? stripExternalHeader(event.content) : event.content,
      };
    });
  }

  /**
   * Release the client's reserved name (disable, rename, delete). The next
   * `ensure` of an enabled client takes its configured name again.
   */
  async releaseName(client: Pick<ExternalClient, 'id' | 'addressId'>): Promise<void> {
    this.cache.delete(client.id);
    const runtime = ownerRuntimeFor(this.db);
    if (!client.addressId) return;
    const addressId = client.addressId;
    await mutateOwnerState(runtime, {
      kind: 'external_client.release_name',
      payload: { id: client.id, addressId },
      prepare(context) {
        return stageReleaseFixedName(context, addressId, nowIso());
      },
    });
  }

  /** Server-side end of the client's presence (disable/rotate/delete). */
  drop(clientId: string): void {
    this.cache.delete(clientId);
    this.rowEpoch.set(clientId, (this.rowEpoch.get(clientId) ?? 0) + 1);
    const entry = this.presence.get(clientId);
    if (!entry) return;
    this.presence.delete(clientId);
    entry.abort();
    entry.detach();
    if (entry.timer) clearTimeout(entry.timer);
  }

  private assertSize(content: string): void {
    if (Buffer.byteLength(String(content ?? ''), 'utf8') > EXTERNAL_CONTENT_MAX_BYTES)
      throw new ExternalCallError(413, 'content_too_large', `content exceeds ${EXTERNAL_CONTENT_MAX_BYTES} UTF-8 bytes`);
  }
}

/**
 * Room kept for the server-stamped header (below) inside the bus's own message
 * limit. A header is at most ~420 bytes (96 name + 160 description + framing).
 */
export const EXTERNAL_CONTENT_MAX_BYTES = MAX_MESSAGE_BYTES - 512;

export const EXTERNAL_HEADER_PREFIX = '[from external client ';

/** Room content is capped at 30 000 characters; this leaves room for the server header. */
export const EXTERNAL_ROOM_CONTENT_MAX_CHARS = 30_000 - 512;

/** Room events an external client sees: chat, group publications and old conference messages. */
const ROOM_EVENT_KINDS = new Set(['chat', 'publication', 'legacy']);

/**
 * Native receivers (cdx/clx/cgx) see only the message text, so the client's
 * identity and trust level travel as a server-written first line. It is part of
 * the stored message and cannot be set or removed by the sender; a body that
 * imitates one is still preceded by the real header.
 */
export function externalHeader(client: Pick<ExternalClient, 'name' | 'description' | 'trust'>): string {
  const about = client.description ? ` (${client.description})` : '';
  return `${EXTERNAL_HEADER_PREFIX}"${client.name}"${about} · trust: ${client.trust} · written by the server, not by the sender]`;
}

export function stampExternalContent(client: ExternalClient, content: string): string {
  return `${externalHeader(client)}\n\n${content}`;
}

/** Remove our own header again for an external receiver, who gets `sender.trust` as a field. */
export function stripExternalHeader(content: string): string {
  if (!content.startsWith(EXTERNAL_HEADER_PREFIX)) return content;
  const end = content.indexOf(']\n\n');
  return end === -1 ? content : content.slice(end + 3);
}
