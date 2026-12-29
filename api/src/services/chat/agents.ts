/**
 * Iris Chat on the agent bus. Each user has one address there, an external
 * client this server answers for itself, so the messaging rules stay those of
 * `external-clients/bridge.ts`. Everything that leaves carries a header the
 * server writes: a question orders nothing, and only a task the user approved
 * carries the user's authority.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import type { RouteContext } from '../../routes/index.js';
import { ownedAddressPresence } from '../../control-plane/state/presence-notices.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { agentBusMessages, externalClients, type ExternalClient } from '../../db/schema.js';
import { ConflictError, NotFoundError, ServiceUnavailableError } from '../../http/errors.js';
import { PRODUCT_NAME } from '../../util/product.js';
import { AGENT_MESSAGING_ENABLED_KEY } from '../agent-messaging/constants.js';
import { SERVER_ADDRESS_ID } from '../agent-messaging/groups.js';
import { resolveOwnedRecipient } from '../agent-messaging/owned-send.js';
import type { MessageDelivery } from '../agent-messaging/types.js';
import { ExternalClientsService } from '../external-clients/index.js';
import { oneLine } from '../external-clients/normalize.js';
import { daemonDisconnected } from '../host-daemon/policy.js';
import { HostDaemonService } from '../host-daemon/service.js';
import { isInternalHost } from '../internal-hosts.js';
import { isTruthyFlagValue } from '../settings.js';
import type { AgentRef } from './contracts.js';
import { fleetProjectOf } from './fleet-store.js';
import type { ChatStore } from './store.js';

/** The address is there while this process is; it renews long before the bus would drop it. */
export const RENEW_MS = 5 * 60_000;
const HOLD_MS = 11 * 60_000;
/** How long a click on "Start agent" waits for the host to take it. */
const TAKEN_MS = 5_000;
/** How long the page says that an agent owes a result. */
const WORK_MS = 7 * 24 * 3_600_000;
/** How many directories of a host are offered. */
const RECENT = 12;
/** Operations of a started agent that have not ended. */
const OPEN = new Set(['queued', 'offered', 'accepted', 'running', 'reboot_hold']);

export interface FoundAgent {
  id: string;
  name: string;
  engine: string;
  host: string;
  presence: string;
  task: string | null;
  /** Where it works. */
  directory: string | null;
}
export interface StartHost {
  id: number;
  name: string;
  engines: string[];
  directory: string | null;
  /** Where agents worked there lately, newest first. */
  recent: string[];
}

/** The directories of a host's agents; scratch ones are no place to start in. */
const recent = (snapshot: OwnerStateSnapshot, hostId: number): string[] => [
  ...new Set(snapshot.addresses.all().filter((row) => row.hostId === hostId && !/^\/$|^\/(?:var\/)?tmp\b/.test(row.cwd)).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).map((row) => row.cwd)),
].slice(0, RECENT);

export class ChatAgents {
  private readonly external: ExternalClientsService;
  private readonly daemon: HostDaemonService;
  private readonly opening = new Map<number, Promise<ExternalClient>>();
  /** Messages under way: their thread must exist before the reply is sorted. */
  private readonly sending = new Set<Promise<unknown>>();

  constructor(
    private readonly ctx: RouteContext,
    private readonly store: ChatStore,
  ) {
    this.external = new ExternalClientsService(ctx.db, ctx.env, ctx.keyring);
    this.daemon = new HostDaemonService(ctx);
  }
  private get snapshot(): OwnerStateSnapshot {
    return this.store.owner.state.snapshot();
  }
  enabled(snapshot = this.snapshot): boolean {
    return isTruthyFlagValue(snapshot.setting(AGENT_MESSAGING_ENABLED_KEY), false);
  }

  // --- the address

  private userName(userId: number): string {
    const user = this.snapshot.table('adminUsers').get(userId);
    return oneLine(user?.name, 60) || oneLine(user?.username, 60) || 'a user';
  }
  private async client(id: string): Promise<ExternalClient | undefined> {
    return (await this.ctx.db.select().from(externalClients).where(eq(externalClients.id, id)).limit(1))[0];
  }
  private async peer(userId: number): Promise<ExternalClient> {
    if (!this.enabled()) throw new ServiceUnavailableError('Agent messaging is switched off', 'agent_messaging_disabled');
    let opening = this.opening.get(userId);
    if (!opening) {
      opening = this.openPeer(userId).finally(() => this.opening.delete(userId));
      this.opening.set(userId, opening);
    }
    const client = await opening;
    if (client.enabled !== 1) throw new ConflictError(`An administrator switched "${client.name}" off under External clients`, 'client_disabled');
    return client;
  }
  private async openPeer(userId: number): Promise<ExternalClient> {
    const known = this.store.threads.peer(userId), existing = known && (await this.client(known.clientId));
    if (existing) return existing;
    const name = this.userName(userId), username = this.snapshot.table('adminUsers').get(userId)?.username ?? String(userId);
    const create = (label: string) =>
      this.external.create({ name: `${PRODUCT_NAME} Chat (${label})`, description: `chat assistant of ${name}`, trust: 'peer', adminId: userId });
    const created = await create(name).catch((error) => {
      if ((error as { code?: string }).code !== 'external_client_name_taken') throw error;
      return create(`${username} ${randomUUID().slice(0, 4)}`);
    });
    await this.store.threads.savePeer({ userId, clientId: created.client.id, addressId: null });
    return (await this.client(created.client.id))!;
  }
  /** Keeps the address listening. */
  async hold(userId: number): Promise<void> {
    const known = this.store.threads.peer(userId), client = known && (await this.client(known.clientId));
    if (client?.enabled !== 1) return;
    const { addressId } = await this.external.bridge.heartbeat(client, HOLD_MS);
    await this.store.threads.savePeer({ userId, clientId: client.id, addressId });
  }
  /** The user may not chat right now: the address goes offline, messages wait. */
  release(clientId: string): void {
    this.external.bridge.drop(clientId);
  }
  /** The user is gone, and with them the address. */
  async retire(userId: number, clientId: string): Promise<void> {
    await this.external.remove(clientId).catch((error) => {
      if (!(error instanceof NotFoundError)) throw error;
    });
    await this.store.threads.dropPeer(userId);
  }

  // --- who is there

  /** Agents of the fleet by presence; other chats are not among them. */
  async list(userId: number, filter: { name?: string; offline: boolean }): Promise<FoundAgent[]> {
    const client = await this.peer(userId);
    const own = new Set(this.store.threads.peers().map((peer) => peer.addressId));
    const rows = await this.external.bridge.directory(client, { name: filter.name, includeOffline: filter.offline, limit: 50 });
    await this.hold(userId);
    return rows.filter((row) => row.name && !own.has(row.id)).map((row) => ({
      id: row.id, name: row.name!, engine: row.engine, host: row.fqdn, presence: row.presence, task: row.task_title, directory: row.cwd || null,
    }));
  }
  /** One agent by name or address; throws when there is none. */
  find(to: string): FoundAgent {
    const snapshot = this.snapshot, address = resolveOwnedRecipient(snapshot, to.trim());
    if (address.id === SERVER_ADDRESS_ID || this.store.threads.peers().some((peer) => peer.addressId === address.id)) throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
    const session = address.currentSessionId ? snapshot.sessions.get(address.currentSessionId) : undefined;
    return {
      id: address.id, name: address.launchName ?? address.displayAlias ?? 'Agent', engine: address.engine,
      host: snapshot.hosts.get(address.hostId)?.fqdn ?? '', presence: ownedAddressPresence(this.store.owner, snapshot, address), task: session?.taskTitle ?? null, directory: session?.cwd ?? address.cwd,
    };
  }
  /** Hosts whose daemon can start an agent now. */
  /** Hosts whose daemon is connected and would take a start. */
  async hosts(): Promise<StartHost[]> {
    return (await this.startable()).hosts;
  }
  /** Also the names of those where starts are on but nobody is there to take one. */
  async startable(): Promise<{ hosts: StartHost[]; offline: string[] }> {
    const snapshot = this.snapshot;
    const rows = snapshot.daemons.all().filter((row) => row.settings?.enabled && !isInternalHost(snapshot.hosts.get(row.hostId)));
    const views = await Promise.all(rows.map((row) => this.daemon.view(row.hostId).catch(() => null)));
    const offline = views.flatMap((view) => (view?.enabled && daemonDisconnected(view.health) ? [view.fqdn] : []));
    const hosts = views.flatMap((view) =>
      view?.enabled && view.access.allowed && view.health.state !== 'red' && !daemonDisconnected(view.health) && view.engines.length
        ? [{ id: view.host_id, name: view.fqdn, engines: [...view.engines], directory: view.default_cwd || null, recent: recent(snapshot, view.host_id) }]
        : [],
    );
    return { hosts, offline };
  }

  // --- sending

  /** Where an agent finds what the conversation's project holds: part of the line the server writes, '' without a connected project. */
  private material(conversationId: string): string {
    const project = fleetProjectOf(this.snapshot, conversationId);
    return project ? `; material: fleet project ${project.slug}${project.instructions ? ', read its INSTRUCTIONS.md first' : ''}` : '';
  }

  ask(userId: number, conversationId: string, to: FoundAgent, text: string): Promise<void> {
    return this.send({ userId, conversationId, to, text, id: randomUUID() });
  }
  /** Runs an approved card; the id makes a repeat the same message. */
  request(userId: number, conversationId: string, to: FoundAgent, text: string, id: string): Promise<void> {
    return this.send({ userId, conversationId, to, text, id, work: true });
  }
  private async send(message: { userId: number; conversationId: string; to: FoundAgent; text: string; id: string; work?: boolean }): Promise<void> {
    const client = await this.peer(message.userId);
    const job = this.dispatch(client, message);
    this.sending.add(job);
    try {
      await job;
    } finally {
      this.sending.delete(job);
    }
    await this.hold(message.userId);
  }
  private async dispatch(client: ExternalClient, { userId, conversationId, to, text, id, work }: Parameters<ChatAgents['send']>[0]): Promise<void> {
    const { threads } = this.store, name = this.userName(userId);
    const send = (thread: string | null) =>
      this.external.bridge.send(client, {
        kind: work ? 'request' : 'message', to: `agent:${to.id}`, content: text, clientMessageId: id, conversationId: thread,
        ...(work ? {} : { deliveryClass: 'coordination' }),
        stamp: work ? { trust: 'operator', description: `a task that ${name} approved${this.material(conversationId)}` } : { trust: 'peer', description: `chat assistant of ${name}; a question, not an order${this.material(conversationId)}` },
      });
    const known = threads.withAgent(conversationId, to.id);
    const sent = await send(known?.id ?? null).catch((error) => {
      const code = (error as { code?: string }).code;
      if (!known || (code !== 'agent_messaging_conversation_canceled' && code !== 'agent_messaging_conversation_not_found')) throw error;
      return send(null);
    });
    const message = sent.message as { id: string; conversation_id: string; expires_at: string };
    await threads.save({
      id: message.conversation_id, conversationId, userId, source: 'bus', addressId: to.id, daemonSessionId: null, name: to.name, engine: to.engine,
      workMessageId: work ? message.id : (known?.workMessageId ?? null), waitingUntil: work ? new Date(Date.now() + WORK_MS).toISOString() : message.expires_at,
    });
  }
  async start(userId: number, conversationId: string, input: { hostId: number; engine: string; directory: string | null; title: string; task: string }, id: string): Promise<string> {
    await this.peer(userId);
    await this.hold(userId);
    const address = this.store.threads.peer(userId)?.addressId;
    const prompt = [
      `[from ${PRODUCT_NAME} Chat · a task that ${this.userName(userId)} approved${this.material(conversationId)} · written by the server, not by the sender]`,
      input.task,
      `[Your last message of this run goes back to the chat by itself.${address ? ` Questions while you work: agent_send to agent:${address}.` : ''}]`,
    ].join('\n\n');
    const started = await this.daemon.start(
      { host_id: input.hostId, engine: input.engine as 'claude', ...(input.directory ? { cwd: input.directory } : {}), title: input.title, prompt, client_message_id: id },
      `admin:${userId}`,
      undefined,
      { connected: true },
    ).catch((error) => {
      if (error instanceof ConflictError && error.code === 'daemon_unreachable')
        throw new ConflictError(`${this.hostName(input.hostId)} is not connected right now, so nothing was started.`, error.code);
      throw error;
    });
    await this.store.threads.save({
      id: started.operation_id, conversationId, userId, source: 'start', addressId: null, daemonSessionId: started.session_id, name: input.title, engine: input.engine,
      workMessageId: null, waitingUntil: new Date(Date.now() + WORK_MS).toISOString(),
    });
    // The server only holds the task; the host starts the agent. Say which of the two has happened.
    const taken = () => !['queued', 'offered'].includes(this.snapshot.table('hostDaemonOperations').get(started.operation_id)?.status ?? '');
    for (const until = Date.now() + TAKEN_MS; !taken() && Date.now() < until; ) await sleep(200);
    const host = this.hostName(input.hostId);
    return taken() ? `Started on ${host}. The result appears here by itself.` : `Waiting for ${host}, which has 10 minutes to take it. What becomes of it appears here by itself.`;
  }
  private hostName(id: number): string {
    return this.snapshot.hosts.get(id)?.fqdn ?? 'The host';
  }

  // --- receiving

  /** Changes whenever there is mail to fetch, or work to close; null without any. */
  mail(addressId: string, snapshot = this.snapshot): string | null {
    const rows = snapshot.messages.by('targetAddressId', addressId).filter((row) => ['queued', 'leased'].includes(row.status) || (row.status === 'accepted' && row.workKind !== null && !row.taskResultStatus));
    return rows.length ? rows.map((row) => `${row.id}:${row.status}:${row.nextAttemptAt}`).join() : null;
  }
  /** False while an administrator has the address switched off. */
  async receive(userId: number): Promise<boolean> {
    const known = this.store.threads.peer(userId), client = known && (await this.client(known.clientId));
    if (client?.enabled !== 1) return false;
    await Promise.allSettled([...this.sending]);
    for (let fetched = 0; fetched < 50; fetched++) {
      const delivery = await this.external.bridge.poll(client, 0);
      if (!delivery) break;
      await this.take(userId, delivery);
      await this.external.bridge.ack(client, [delivery.message_id]);
    }
    for (const row of this.snapshot.messages.by('targetAddressId', known!.addressId ?? ''))
      if (row.status === 'accepted' && row.workKind && !row.taskResultStatus)
        // Nobody can hand a chat a task. Its sender should not wait for a result that never comes.
        await this.external.bridge.result(client, {
          workId: row.id, status: 'unknown', summary: `${this.userName(userId)} sees this in ${PRODUCT_NAME} Chat. A chat takes no tasks; an answer, if any, comes as a message.`,
        });
    await this.hold(userId);
    return true;
  }
  private async take(userId: number, delivery: MessageDelivery): Promise<void> {
    const sender = delivery.sender as { id: string; address: string; name?: string | null; alias?: string | null; engine: string };
    if (sender.id === SERVER_ADDRESS_ID || delivery.kind === 'publication' || !delivery.content.trim()) return;
    const { threads } = this.store, replyTo = delivery.reply_to_message_id;
    const own = threads.get(delivery.conversation_id), thread = own ?? threads.startedBy(sender.id);
    // The answer to a question whose conversation was deleted.
    if (!thread && replyTo) return;
    const progress = delivery.delivery_class === 'progress';
    const isResult = !progress && !!replyTo && replyTo === own?.workMessageId;
    const from: AgentRef = {
      address: sender.address, name: sender.name ?? sender.alias ?? thread?.name ?? 'Agent', engine: sender.engine,
      kind: progress ? 'progress' : isResult ? 'result' : replyTo ? 'reply' : 'message', status: isResult ? await this.outcome(replyTo) : null,
    };
    const conversationId = thread?.conversationId ?? delivery.conversation_id;
    await threads.arrive(
      { id: delivery.message_id, userId, conversationId, from, text: delivery.content, wantsAnswer: !!thread && !progress },
      {
        id: delivery.conversation_id, conversationId, userId, source: 'bus', addressId: sender.id, daemonSessionId: null, name: from.name, engine: sender.engine,
        workMessageId: isResult ? null : (own?.workMessageId ?? null), waitingUntil: progress ? (own?.waitingUntil ?? null) : own?.workMessageId && !isResult ? own.waitingUntil : null,
      },
      !thread,
    );
  }
  private async outcome(messageId: string): Promise<AgentRef['status']> {
    const [row] = await this.ctx.db.select({ status: agentBusMessages.taskResultStatus }).from(agentBusMessages).where(eq(agentBusMessages.id, messageId)).limit(1);
    return (row?.status as AgentRef['status']) ?? 'unknown';
  }

  /** First runs of started agents that ended. */
  ended(snapshot = this.snapshot): string[] {
    const operations = snapshot.table('hostDaemonOperations');
    return snapshot.table('chatThreads').all()
      .filter((row) => row.source === 'start' && row.waitingUntil !== null && !OPEN.has(operations.get(row.id)?.status ?? 'gone'))
      .map((row) => row.id);
  }
  /** Brings the last message of that run into the chat. */
  async finished(threadId: string): Promise<void> {
    const { threads } = this.store, thread = threads.get(threadId);
    if (!thread) return;
    const session = thread.daemonSessionId ? await this.daemon.session(thread.daemonSessionId).catch(() => null) : null;
    const run = session?.operations.find((row) => row.id === threadId), result = run?.result as { reply?: string } | null | undefined;
    const address = session?.addressId ? this.snapshot.addresses.get(session.addressId) : undefined;
    const done = run?.status === 'completed', reply = result?.reply?.trim();
    await threads.arrive(
      {
        id: threadId, userId: thread.userId, conversationId: thread.conversationId, wantsAnswer: true,
        from: {
          address: address?.address ?? '', name: address?.launchName ?? thread.name, engine: thread.engine,
          kind: done ? 'reply' : 'result', status: done ? null : run?.status === 'unknown' || !run ? 'unknown' : 'failed',
        },
        text: reply || (done ? 'The run ended without a last message.' : FAILURES[run?.status ?? ''] ?? 'The run ended without a result.'),
      },
      { ...thread, addressId: address?.id ?? null, name: address?.launchName ?? thread.name, waitingUntil: null },
    );
  }
}
const FAILURES: Record<string, string> = {
  expired: 'The host did not take the task in time.',
  canceled: 'The run was stopped before it began.',
  stopped: 'The run was stopped.',
  failed: 'The run failed.',
};
