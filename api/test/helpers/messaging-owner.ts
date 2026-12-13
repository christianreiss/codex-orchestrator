/**
 * `sqlOwner` for the messaging suites, with the connections a claim needs.
 *
 * In production a delivery belongs to a live connection: the wrapper's control
 * stream attaches the session, its receiver and the relay, and the owner offers
 * nothing without them. `connect` does the same around the services a test
 * drives, so every registered agent is online until the test detaches it.
 */
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { OWNER_RECONNECT_GRACE_MS, stopSessionActivity, trackSessionActivity } from '../../src/control-plane/state/owner-liveness.js';
import type { Database } from '../../src/db/client.js';
import { hostDaemons, versions } from '../../src/db/schema.js';
import { pollOwnedControl } from '../../src/control-plane/streams/native-control.js';
import { stageUpdate } from '../../src/control-plane/state/rows.js';
import { mutateOwnerState, type OwnerMutationContext } from '../../src/control-plane/state/runtime.js';
import type { OwnedTableName, Row, StateRow } from '../../src/control-plane/state/catalog.js';
import type { OwnerStateSnapshot } from '../../src/control-plane/state/store.js';
import { AgentMessagingService } from '../../src/services/agent-messaging.js';
import { maintainOwnedMessaging } from '../../src/services/agent-messaging/owned-maintenance.js';
import { AgentReceiverService } from '../../src/services/agent-receiver.js';
import { loadTestEnv, testKeyring } from './test-keyring.js';
import { sqlOwner, type SqlOwner } from './test-owner.js';

interface ConnectOptions {
  /** Makes the user of every relay the host's persistent account first, for suites with relays of several users. */
  persistRelayUsers?: boolean;
}

export interface MessagingOwner extends SqlOwner {
  snapshot(): OwnerStateSnapshot;
  /** Runs one command against the owner, as a service would. */
  change(prepare: (context: OwnerMutationContext) => void): Promise<void>;
  /**
   * Changes one stored row in state and MySQL together. Prefer it to a raw
   * update plus `sync()`: a sync is an owner restart and forgets what only
   * lives in memory, such as a registered receiver.
   */
  patch<K extends OwnedTableName>(table: K, id: string | number, values: Partial<Row<K>>): Promise<void>;
  setting(name: string, value: string): Promise<void>;
  /** Keeps the owner inside one command, so later commands queue behind it in call order. The result lets go. */
  hold(): Promise<() => Promise<void>>;
  /** Makes `username` the host's persistent account, which its relay needs. */
  persistentUser(hostId: number, username: string): Promise<void>;
  /** Attaches every session, receiver and relay the service registers. */
  connect<T extends AgentMessagingService | AgentReceiverService>(service: T, options?: ConnectOptions): T;
  /** Opens the control stream of a session under its current binding. */
  attachSession(sessionId: string): Promise<void>;
  attachReceiver(sessionId: string): void;
  attachRelay(relayId: string): void;
  /** Ends every connection of a session or relay, or only the named one. */
  detach(id: string, only?: 'session' | 'receiver'): void;
  /** Moves the clock (`Date` only) forward; `close` sets it back. */
  advance(ms: number): void;
  /** The holder stays away past the reconnect grace and maintenance settles what it held. */
  loseHolder(id: string): Promise<void>;
}

export async function messagingOwner(raw: Database): Promise<MessagingOwner> {
  const owner = await sqlOwner(raw);
  const { runtime, presence } = owner;
  // Like at boot: how long a holder is away counts from the moment it left.
  trackSessionActivity(runtime);
  const instances = new Map<string, string>();
  const messaging = new AgentMessagingService(owner.db, loadTestEnv(), testKeyring());
  const snapshot = () => runtime.state.snapshot();
  const change = async (prepare: (context: OwnerMutationContext) => void) => {
    await mutateOwnerState(runtime, {
      kind: 'fixture.change',
      payload: {},
      prepare(context) {
        prepare(context);
        return null;
      },
    });
  };
  const attached = (id: string, topic: string) =>
    presence.all().filter(({ scope }) => scope.topic === topic && (scope.session_id === id || scope.relay_id === id));
  const drop = (id: string, topic: string) => {
    for (const { connectionId } of attached(id, topic)) presence.disconnect(connectionId);
  };

  async function attachSession(id: string): Promise<void> {
    const session = snapshot().sessions.get(id);
    if (!session || session.endedAt) return;
    if (attached(id, 'session').some(({ scope }) => scope.binding_generation === session.bindingGeneration)) return;
    drop(id, 'session');
    const instance = instances.get(id) ?? randomUUID();
    instances.set(id, instance);
    await pollOwnedControl(runtime, id, instance);
    presence.attach({
      connectionId: randomUUID(),
      hostId: session.hostId,
      username: session.username,
      scope: { topic: 'session', session_id: id, binding_generation: session.bindingGeneration, native_instance_id: instance },
    });
  }
  function attachReceiver(id: string): void {
    const session = snapshot().sessions.get(id)!;
    const generation = (session.receiver as { generation: string }).generation;
    if (presence.hasReceiver(id, session.bindingGeneration, generation)) return;
    drop(id, 'receiver');
    presence.attach({
      connectionId: randomUUID(),
      hostId: session.hostId,
      username: session.username,
      scope: {
        topic: 'receiver',
        session_id: id,
        binding_generation: session.bindingGeneration,
        receiver_generation: generation,
      },
    });
  }
  function attachRelay(id: string): void {
    const relay = snapshot().table('agentBusRelays').get(id)!;
    drop(id, 'relay');
    presence.attach({
      connectionId: randomUUID(),
      hostId: relay.hostId,
      username: relay.username,
      scope: { topic: 'relay', relay_id: id, binding_generation: relay.generation, native_instance_id: relay.instanceId },
    });
  }
  function detach(id: string, only?: 'session' | 'receiver'): void {
    for (const topic of only ? [only] : ['session', 'receiver', 'relay']) drop(id, topic);
  }

  async function persistentUser(hostId: number, username: string): Promise<void> {
    const row = {
      hostId,
      settings: {
        enabled: false, resident_enabled: true, username, default_cwd: '',
        max_parallel: 8, idle_minutes: 60, question_minutes: 1440,
      },
      updatedAt: new Date().toISOString(),
    };
    await change((context) => {
      context.draft.upsert('hostDaemons', { ...snapshot().daemons.get(hostId), ...row } as StateRow<'hostDaemons'>);
      context.write((tx) => tx.insert(hostDaemons).values(row).onDuplicateKeyUpdate({ set: { settings: row.settings } }));
    });
  }

  function connect<T extends AgentMessagingService | AgentReceiverService>(service: T, options: ConnectOptions = {}): T {
    if (service instanceof AgentMessagingService) {
      const { registerSession, heartbeatSession, finishSession, registerRelay } = service;
      service.registerSession = async (...args) => {
        const result = await registerSession.apply(service, args);
        if (result.enabled) await attachSession(String(result.session_id));
        return result;
      };
      // A native identity change moves the session to another address; its wrapper reconnects there.
      service.heartbeatSession = async (...args) => {
        const result = await heartbeatSession.apply(service, args);
        await attachSession(args[0]);
        return result;
      };
      service.finishSession = async (...args) => {
        const result = await finishSession.apply(service, args);
        detach(args[0]);
        return result;
      };
      service.registerRelay = async (...args) => {
        if (options.persistRelayUsers) await persistentUser(args[0].id, args[1].username.replace(/:daemon$/, ''));
        const result = await registerRelay.apply(service, args);
        attachRelay(String(result.relay_id));
        return result;
      };
    } else {
      const { register, update } = service;
      service.register = async (...args) => {
        const result = await register.apply(service, args);
        await attachSession(args[0]);
        attachReceiver(args[0]);
        await messaging.notifyPresenceReturn(args[0]); // As owner-composition.ts does when a receiver connects.
        return result;
      };
      service.update = async (...args) => {
        const result = await update.apply(service, args);
        if (args[3] === 'stop') drop(args[0], 'receiver');
        return result;
      };
    }
    return service;
  }

  const advance = (ms: number) => void vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

  return {
    ...owner,
    close() {
      vi.useRealTimers();
      stopSessionActivity(runtime);
      owner.close();
    },
    advance,
    async loseHolder(id) {
      detach(id);
      advance(OWNER_RECONNECT_GRACE_MS + 1000);
      await maintainOwnedMessaging(runtime);
    },
    snapshot,
    change,
    patch: (table, id, values) => change((context) => void stageUpdate(context, table, id, values)),
    setting: (name, value) =>
      change((context) => {
        const row = { name, version: value, updatedAt: new Date().toISOString() };
        context.draft.upsert('versions', row);
        context.write((tx) => tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: value } }));
      }),
    async hold() {
      let entered!: () => void, release!: () => void;
      const running = new Promise<void>((resolve) => (entered = resolve)),
        released = new Promise<void>((resolve) => (release = resolve));
      const command = mutateOwnerState(runtime, {
        kind: 'fixture.hold',
        payload: {},
        async prepare() {
          entered();
          await released;
          return null;
        },
      });
      await running;
      return async () => {
        release();
        await command;
      };
    },
    persistentUser,
    connect,
    attachSession,
    attachReceiver,
    attachRelay,
    detach,
  };
}
