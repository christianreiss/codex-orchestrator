import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  boardActorFromAdmin,
  boardActorFromMcp,
  boardActorFromSession,
  legacyHostPrincipal,
  principalAddressId,
  principalAdminId,
} from '../../../../src/services/board/principal.js';
import { BoardError } from '../../../../src/services/board/errors.js';
import { memoryOwner } from '../../../helpers/memory-owner.js';
import { snapshot } from './fixtures.js';

const address = (extra: Record<string, unknown> = {}) => ({
  id: randomUUID(), address: 'quiet-otter', launchName: 'Quiet Otter', displayAlias: null, hostId: 4, engine: 'claude', username: 'chris',
  cwd: '/w', cwdHash: 'x'.repeat(64), enabled: 1, currentSessionId: null, lastUpstreamSessionId: null, bindingGeneration: 1,
  continuity: 'native', adapterProtocol: null, adapterCapabilities: null, readiness: 'ready', receiveHeartbeatAt: null,
  lastSeenAt: 'x', archivedAt: null, createdAt: 'x', updatedAt: 'x', ...extra,
});
const session = (addressId: string | null) => ({ id: randomUUID(), hostId: 4, bindingGeneration: 3, agentBusAddressId: addressId, workspace: { git_root: '/repo', cwd: '/repo/sub' }, cwd: '/repo' });

/** Principals (D3): MCP writes need an agent address; console users map through capabilities. */
describe('board principals', () => {
  it('refuses an MCP write without a native session, and reads as the host', () => {
    const owner = memoryOwner();
    try {
      const error = (() => {
        try {
          boardActorFromMcp(owner.owner, 4, { required: true });
        } catch (caught) {
          return caught as BoardError;
        }
      })();
      expect(error).toBeInstanceOf(BoardError);
      expect(error!.boardCode).toBe('board_identity_required');
      expect(error!.status).toBe(409);
      expect(error!.fieldErrors?.[0]?.next_step).toContain('agent_self');
      expect(boardActorFromMcp(owner.owner, 4, { required: false })).toMatchObject({ role: 'read', kind: 'host', principalId: 'host:4' });
    } finally {
      owner.close();
    }
  });

  it('refuses a session without an active agent address', () => {
    const archived = address({ archivedAt: '2026-12-01T00:00:00.000Z' });
    const state = snapshot({ agentBusAddresses: [archived] });
    for (const id of [null, archived.id, randomUUID()]) {
      expect(() => boardActorFromSession(state, session(id), null)).toThrow(BoardError);
      try {
        boardActorFromSession(state, session(id), null);
      } catch (error) {
        expect((error as BoardError).boardCode).toBe('board_identity_required');
      }
    }
  });

  it('acts as the address, with the session binding recorded for liveness', () => {
    const row = address();
    const facts = session(row.id);
    const actor = boardActorFromSession(snapshot({ agentBusAddresses: [row] }), facts, 'instance-1');
    expect(actor).toMatchObject({
      principalId: `agent:${row.id}`,
      kind: 'agent',
      role: 'agent',
      channel: 'mcp',
      display: 'Quiet Otter',
      binding: { hostId: 4, sessionId: facts.id, bindingGeneration: 3, nativeInstanceId: 'instance-1', worktreePath: '/repo' },
    });
    expect(principalAddressId(actor.principalId)).toBe(row.id);
  });

  it('maps console users through their access level', () => {
    expect(boardActorFromAdmin({ id: 7, name: 'Op', accessLevel: 'fleet_operator' })).toMatchObject({ principalId: 'admin:7', role: 'participate', channel: 'console' });
    expect(boardActorFromAdmin({ id: 8, name: 'Owner', accessLevel: 'owner' }, 'chatty')).toMatchObject({ role: 'manage', channel: 'chatty' });
    expect(boardActorFromAdmin({ id: 9, name: 'V', accessLevel: 'viewer' }).role).toBe('read');
    expect(principalAdminId('admin:7')).toBe(7);
    expect(legacyHostPrincipal(3, 'chris')).toBe('legacy:host:3:chris');
  });
});
