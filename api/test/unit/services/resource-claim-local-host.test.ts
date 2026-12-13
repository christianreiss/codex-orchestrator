import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { agentResourceClaims } from '../../../src/db/schema.js';
import type { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sha256Hex } from '../../../src/security/hash.js';

const TOKEN = 'fixture-token';
const owners: MemoryOwner[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
});
/** One connected session of `engine` on host 32, and a second host 77. */
const fixture = (engine: string) => {
  const id = randomUUID(),
    address = randomUUID(),
    now = new Date().toISOString(),
    host = { status: 'active', secure: 1, engines: 'codex,claude,grok,kimi', apiKey: 'fixture-host', apiKeyHash: null, internalRole: null, expiresAt: null };
  const memory = memoryOwner({
    hosts: [
      { id: 32, fqdn: 'local.example.test', ...host },
      { id: 77, fqdn: 'other.example.test', ...host },
    ],
    versions: ['agent_messaging_enabled', 'agent_coordination_enabled'].map((name) => ({ name, version: '1', updatedAt: now })),
    agentSessions: [{
      id, hostId: 32, engine, username: 'fixture', cwd: '/srv', workspace: null, launchName: 'Fixture', status: 'active',
      agentBusAddressId: address, bindingGeneration: 1, bridgeTokenHash: sha256Hex(TOKEN), hostAuthFingerprint: sha256Hex('fixture-host'),
      bridgeExpiresAt: '2099-01-01T00:00:00Z', heartbeatAt: now, startedAt: now, endedAt: null, expiresAt: null,
      adapterCapabilities: { scope_protocol_version: 1 },
    }],
    agentBusAddresses: [{
      id: address, address: `agent:${address}`, hostId: 32, engine, username: 'fixture', launchName: 'Fixture',
      currentSessionId: id, bindingGeneration: 1, enabled: 1, archivedAt: null,
    }],
  });
  owners.push(memory);
  memory.presence.attach({
    connectionId: randomUUID(), hostId: 32, username: 'fixture',
    scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: randomUUID() },
  });
  const coordination = new AgentCoordination(memory.db, loadTestEnv(), testKeyring(), {} as AgentMessagingService);
  return { id, claims: () => persisted(memory.fake, agentResourceClaims), service: coordination.claims };
};
const resource = (kind: string) =>
  kind === 'path'
    ? { kind, path: '/tmp/claim-default' }
    : kind === 'git'
      ? { kind, common_dir: '/tmp/claim-default/.git', branch: 'main' }
      : { kind, service: 'claim-fixture' };
describe('authenticated current-host resource defaults', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'])(
    '%s defaults local resource host and preserves idempotent explicit retry',
    async (engine) => {
      for (const kind of ['path', 'git', 'service']) {
        const f = fixture(engine),
          client_request_id = randomUUID(),
          r = resource(kind),
          input = { client_request_id, purpose: 'local default contract', resources: [r] };
        const first = await f.service.acquire(f.id, TOKEN, input);
        expect(first.resources).toEqual([{ ...r, host_id: 32 }]);
        const retry = await f.service.acquire(f.id, TOKEN, {
          ...input,
          resources: [{ ...r, host_id: 32 }],
        });
        expect(retry.id).toBe(first.id);
        expect(input.resources).toEqual([r]);
        expect(f.claims()).toMatchObject([{ id: first.id, resources: [{ ...r, host_id: 32 }] }]);
      }
    },
  );
  it.each(['codex', 'claude', 'grok', 'kimi'])(
    '%s keeps explicit fleet targets and remote targets distinct',
    async (engine) => {
      const f = fixture(engine);
      const out = await f.service.acquire(f.id, TOKEN, {
        client_request_id: randomUUID(),
        purpose: 'explicit targets',
        resources: [
          { kind: 'path', host_id: 77, path: '/tmp/other-host' },
          { kind: 'remote', fqdn: 'BOX.EXAMPLE.TEST.', service: 'emulator' },
        ],
      });
      expect(out.resources).toEqual([
        { kind: 'path', host_id: 77, path: '/tmp/other-host' },
        { kind: 'remote', fqdn: 'box.example.test', service: 'emulator' },
      ]);
    },
  );
  it.each([null, 0, -1, '32'])(
    'rejects explicit invalid host value %s instead of defaulting it',
    async (host_id) => {
      const f = fixture('codex');
      await expect(
        f.service.acquire(f.id, TOKEN, {
          client_request_id: randomUUID(),
          purpose: 'invalid host',
          resources: [{ kind: 'path', host_id, path: '/tmp/invalid' }],
        }),
      ).rejects.toThrow();
      expect(f.claims()).toEqual([]);
    },
  );
});
