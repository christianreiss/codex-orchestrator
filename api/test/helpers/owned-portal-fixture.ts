import { randomUUID } from 'node:crypto';
import * as schema from '../../src/db/schema.js';
import { OwnerStateSnapshot, OwnerStateStore, type PreparedOwnerState } from '../../src/control-plane/state/store.js';
import { CommandExecutor } from '../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../src/control-plane/deadlines.js';
import { ConnectionPresence, bindOwnerPresence } from '../../src/control-plane/presence.js';
import type { OwnerRuntime } from '../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../src/control-plane/persistence.js';
import type { OwnedTableName, StateSeed } from '../../src/control-plane/state/catalog.js';
import { OwnedPortal } from '../../src/services/agent-portal/owned.js';
import { recordMessagingRowChange } from '../../src/control-plane/state/messaging-totals.js';
import type { PortalActor } from '../../src/services/agent-portal.js';
import { sha256 } from '../../src/security/hash.js';
import { decrypt, encrypt } from '../../src/security/secret-box.js';
import type { Database } from '../../src/db/client.js';
import type { Env } from '../../src/env.js';
import { createDbFake } from './db-fake.js';
import { testKeyring } from './test-keyring.js';

/**
 * An in-memory owner runtime with one connected Codex Portal session, for unit
 * tests of `OwnedPortal`. Call `cleanupOwnedPortalFixtures()` after each test.
 */
const cleanup: Array<() => Promise<void> | void> = [];
export async function cleanupOwnedPortalFixtures(): Promise<void> {
  for (const stop of cleanup.splice(0)) await stop();
}

export const token = 'fixture-bridge-token';
export const operator: PortalActor = { kind: 'admin', user: { id: 7, displayName: 'Operator' } };

/** Owner runtime with one connected Codex session; `receiver` decides portal readiness. */
export function fixture(options: { receiver?: Record<string, unknown> | null; receiverAttached?: boolean } = {}) {
  const id = randomUUID(),
    instance = randomUUID(),
    generation = randomUUID(),
    now = new Date().toISOString(),
    keyring = testKeyring();
  const receiver =
    options.receiver === null
      ? null
      : {
          generation,
          native_session_id: randomUUID(),
          protocol: 'codex-queue-v1',
          heartbeat_at: now,
          failure: null,
          probes: { portal: {} },
          ...options.receiver,
        };
  const seed = {
    versions: [{ name: 'agent_portal_enabled', version: '1' }],
    hosts: [{ id: 1, fqdn: 'fixture', status: 'active', secure: 1, engines: 'codex', apiKey: 'fixture-host' }],
    adminUsers: [{ id: 7, username: 'operator', name: 'Operator', active: 1, accessLevel: 'owner' }],
    agentSessions: [
      {
        id,
        hostId: 1,
        engine: 'codex',
        status: 'active',
        endedAt: null,
        expiresAt: null,
        closeRequestedAt: null,
        activeTurnId: null,
        bindingGeneration: 1,
        relayEnabled: receiver ? 1 : 0,
        bridgeTokenHash: sha256(token),
        hostAuthFingerprint: sha256('fixture-host'),
        bridgeExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        receiver,
      },
    ],
    agentNativeControls: [{ sessionId: id, instanceId: instance, bindingGeneration: 1, status: 'ready' }],
  } as unknown as StateSeed;
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed));
  const db = createDbFake(new Map());
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(error) {
      throw error;
    },
    notificationError(error) {
      throw error;
    },
    committed() {},
    persistence: {
      async receipt() {
        return undefined;
      },
      async reserve() {},
      async record() {},
      async transaction(run) {
        await run(db as unknown as PersistenceTransaction);
      },
    },
  });
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  const runtime = { state, deadlines, assertOwner() {}, execute: (c) => executor.execute(c) } as OwnerRuntime;
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(runtime, presence);
  const sessionAttachment = presence.attach({
    connectionId: randomUUID(),
    hostId: 1,
    username: 'fixture',
    scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: instance },
  });
  const attachReceiver = () =>
    presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'fixture',
      scope: { topic: 'receiver', session_id: id, binding_generation: 1, receiver_generation: generation },
    });
  if (options.receiverAttached) attachReceiver();
  cleanup.push(async () => {
    await executor.drain();
    deadlines.close();
    presence.close();
  });
  const portal = new OwnedPortal(runtime, db as unknown as Database, {} as Env, keyring);
  const send = (content = 'hello', kind: 'message' | 'answer' | 'close' = 'message', extra = {}) =>
    portal.enqueue(operator, { sessionId: id, clientMessageId: randomUUID(), content, ...extra }, kind) as Promise<
      Record<string, unknown>
    >;
  const events = () =>
    ((db.tables.get(schema.agentEvents) ?? []) as Array<{ eventType: string; clientEventId: string; payloadEnc: string }>).map(
      (row) => ({ type: row.eventType, id: row.clientEventId, payload: JSON.parse(decrypt(row.payloadEnc, keyring)) }),
    );
  const message = (messageId: string) => state.snapshot().table('agentMessages').by('messageId', messageId)[0];
  /** The db fake ignores select projections; expose the body under the claim's aliases. */
  const aliasBodies = () => {
    for (const row of (db.tables.get(schema.agentMessages) ?? []) as Array<Record<string, unknown>>) {
      row.content = row.contentEnc;
      row.metadata = row.metadataEnc;
    }
  };
  /** Insert a queued row directly, as if accepted long ago. */
  const seedQueued = (createdAt: string, content = 'old') => {
    const messageId = randomUUID(),
      rows = (db.tables.get(schema.agentMessages) ?? []) as Array<Record<string, unknown>>,
      row = {
        id: rows.length + 100,
        messageId,
        sessionId: id,
        portalUserId: null,
        adminUserId: 7,
        kind: 'message',
        promptId: null,
        clientMessageId: randomUUID(),
        contentEnc: encrypt(content, keyring),
        metadataEnc: encrypt('{}', keyring),
        status: 'queued',
        ownershipMode: 'connection',
        ownerInstanceId: null,
        ownerBindingGeneration: null,
        attempts: 0,
        nextAttemptAt: createdAt,
        leaseOwner: null,
        leaseUntil: null,
        upstreamId: null,
        lastError: null,
        acceptedAt: null,
        canceledAt: null,
        createdAt,
        updatedAt: createdAt,
      };
    rows.push(row);
    db.tables.set(schema.agentMessages, rows);
    const draft = state.begin();
    recordMessagingRowChange(draft, 'agentMessages', null, row as never);
    draft.upsert('agentMessages', row as never);
    state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
    return messageId;
  };
  const patchSession = (patch: Record<string, unknown>) => {
    const draft = state.begin();
    draft.upsert('agentSessions', { ...draft.table('agentSessions').get(id)!, ...patch } as never);
    state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
  };
  /** Put any owned row into RAM (no cold body), as if hydrated. */
  const upsert = (table: OwnedTableName, row: Record<string, unknown>) => {
    const draft = state.begin();
    draft.upsert(table as never, row as never);
    state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
  };
  return {
    id,
    generation,
    runtime,
    state,
    db,
    keyring,
    upsert,
    portal,
    send,
    events,
    message,
    aliasBodies,
    seedQueued,
    patchSession,
    attachReceiver,
    sessionAttachment,
    claim: () => portal.claim(id, token, randomUUID(), 1, generation),
  };
}

