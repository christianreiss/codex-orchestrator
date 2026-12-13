import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentMessagingService } from '../../../../src/services/agent-messaging.js';
import { AgentMessagingGroups } from '../../../../src/services/agent-messaging/groups.js';
import { emptyRoomHead } from '../../../../src/control-plane/state/room-heads.js';
import { ForbiddenError } from '../../../../src/http/errors.js';
import { createBareDbFake } from '../../../helpers/db-fake.js';
import { memoryOwner, persisted } from '../../../helpers/memory-owner.js';
import { bridgeSession, busAddress } from '../../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../../helpers/test-keyring.js';
import { OwnerStateSnapshot } from '../../../../src/control-plane/state/store.js';
import {
  assertOwnerRequestAuthority,
  bindOwnerRuntime,
  finalizeOwnerResponse,
  withOwnerRequestScope,
  type OwnerRuntime,
} from '../../../../src/control-plane/state/runtime.js';
import { agentBusMessages } from '../../../../src/db/schema.js';
import { sha256Hex } from '../../../../src/security/hash.js';

const open: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  open.splice(0).forEach((close) => close());
});

/** One publisher and two subscribers; the changes make the host of the second one unavailable. */
function fixture(engine: string, hostChanges: Record<string, unknown>) {
  const [sender, healthy, unavailable] = [busAddress(randomUUID(), 1), busAddress(randomUUID(), 2, { engine }), busAddress(randomUUID(), 3, { engine })];
  const session = bridgeSession(randomUUID(), 'bridge', { id: 1, apiKey: 'fixture-1' }, { agentBusAddressId: sender.id });
  const members = [sender, healthy, unavailable];
  const host = (id: number, changes: Record<string, unknown> = {}) => ({
    id, fqdn: `h${id}.example`, status: 'active', secure: 1, engines: `codex,${engine}`, apiKey: `fixture-${id}`, ...changes,
  });
  const { db, fake, state, close } = memoryOwner({
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    hosts: [host(1), host(2), host(3, hostChanges)],
    agentSessions: [session],
    agentBusAddresses: [{ ...sender, currentSessionId: session.id, bindingGeneration: 1 }, healthy, unavailable],
    agentBusGroups: [{ id: randomUUID(), slug: 'boundary', title: 'Boundary', createdByAddressId: sender.id, roomHead: emptyRoomHead() }],
    agentBusSubscriptions: members.map((row) => ({
      id: randomUUID(), topic: 'group:boundary', subscriberAddressId: row.id, createdAt: '2026-01-01T00:00:00Z',
    })),
  });
  open.push(close);
  const service = new AgentMessagingService(db, loadTestEnv(), testKeyring());
  const publish = () =>
    service.publish(session.id, 'bridge', { topic: 'group:boundary', content: 'one healthy recipient', clientMessageId: randomUUID() });
  return { publish, fake, state, healthy, unavailable };
}

describe('owned publication recipient eligibility', () => {
  for (const engine of ['codex', 'claude', 'grok', 'kimi']) {
    for (const [reason, host] of [
      ['inactive', { status: 'inactive' }],
      ['expired', { expiresAt: '2000-01-01T00:00:00Z' }],
      ['closed insecure window', { secure: 0, insecureEnabledUntil: null }],
    ] as const) {
      it(`skips ${engine} ${reason} recipients without blocking healthy subscribers`, async () => {
        const f = fixture(engine, host);
        const result = await f.publish();
        expect(result.recipient_count).toBe(1);
        expect(result.deliveries).toEqual([expect.objectContaining({ address_id: f.healthy.id })]);
        expect(result.skipped).toContainEqual({ address_id: f.unavailable.id, reason: 'address_ineligible' });
        expect(persisted(f.fake, agentBusMessages).map((row) => row.targetAddressId)).toEqual([f.healthy.id]);
      });
    }
  }
  it('propagates unrelated authorization failures and queues nothing', async () => {
    const f = fixture('grok', {});
    const error = new ForbiddenError('owner authority revoked', 'unrelated_authority');
    vi.spyOn(
      AgentMessagingService.prototype as unknown as { assertAddressEligibleLocked(): Promise<void> },
      'assertAddressEligibleLocked',
    ).mockRejectedValue(error);
    await expect(f.publish()).rejects.toBe(error);
    expect(persisted(f.fake, agentBusMessages)).toEqual([]);
    expect(f.state.snapshot().table('agentBusPublications').all()).toHaveLength(0);
  });
});

describe('group metadata response authorization', () => {
  for (const engine of ['codex', 'claude', 'grok', 'kimi']) {
    function setup() {
      const db = createBareDbFake(),
        sessionId = randomUUID(),
        addressId = randomUUID();
      const seed = (endedAt: string | null) => ({
        versions: [{ name: 'agent_messaging_enabled', version: '1' }],
        hosts: [{ id: 1, status: 'active', secure: 1, engines: engine, apiKey: 'fixture' }],
        agentSessions: [
          {
            id: sessionId,
            hostId: 1,
            engine,
            endedAt,
            bindingGeneration: 1,
            agentBusAddressId: addressId,
            bridgeTokenHash: sha256Hex('bridge'),
            hostAuthFingerprint: sha256Hex('fixture'),
            bridgeExpiresAt: '2099-01-01T00:00:00Z',
          },
        ],
        agentBusAddresses: [
          {
            id: addressId,
            hostId: 1,
            engine,
            enabled: 1,
            archivedAt: null,
            currentSessionId: sessionId,
            bindingGeneration: 1,
          },
        ],
      });
      const snapshot = (endedAt: string | null) =>
        new OwnerStateSnapshot(
          { epoch: '00000000-0000-4000-8000-000000000001', sequence: 0n },
          seed(endedAt) as unknown as ConstructorParameters<typeof OwnerStateSnapshot>[1],
        );
      let current = snapshot(null);
      const runtime = { state: { snapshot: () => current }, assertOwner() {} } as unknown as OwnerRuntime;
      bindOwnerRuntime(db, runtime);
      const groups = new AgentMessagingGroups({ db } as unknown as ConstructorParameters<
        typeof AgentMessagingGroups
      >[0]);
      return {
        groups,
        sessionId,
        runtime,
        revoke: () => {
          current = snapshot(new Date().toISOString());
        },
      };
    }
    it(`${engine}: rejects revocation during an awaited metadata read`, async () => {
      const f = setup();
      const internals = f.groups as unknown as { list(): Promise<unknown> };
      vi.spyOn(internals, 'list').mockImplementation(async () => {
        await Promise.resolve();
        f.revoke();
        return { groups: ['private metadata'] };
      });
      await expect(f.groups.listForAgent(f.sessionId, 'bridge')).rejects.toMatchObject({
        code: 'agent_session_finished',
      });
    });
    it(`${engine}: rejects revocation at the response boundary`, async () => {
      const f = setup();
      await withOwnerRequestScope(async () => {
        const result = await f.groups.listForAgent(f.sessionId, 'bridge');
        f.revoke();
        expect(() => assertOwnerRequestAuthority()).toThrow();
        expect(() => finalizeOwnerResponse(f.runtime, result)).toThrow();
      });
    });
  }
});
