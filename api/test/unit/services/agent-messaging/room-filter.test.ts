import { afterEach, describe, expect, it } from 'vitest';
import { AgentRoomChat } from '../../../../src/services/agent-room-chat/index.js';
import { emptyRoomHead } from '../../../../src/control-plane/state/room-heads.js';
import { memoryOwner } from '../../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../../helpers/test-keyring.js';
import type { AgentMessagingService } from '../../../../src/services/agent-messaging.js';

/** The console's kind filter splits every room into exactly one of Groups and Projects, before paging. */
const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-11-01T00:00:00.000Z';
const group = (n: number, slug: string) => ({ id: id(n), slug, title: slug, description: '', createdByAddressId: id(900), createdAt: at, updatedAt: at, roomHead: emptyRoomHead() });

function chat() {
  const memory = memoryOwner({
    versions: [{ name: 'agent_messaging_enabled', version: '1' }, { name: 'agent_coordination_enabled', version: '1' }],
    agentBusGroups: [group(1, 'all'), group(2, 'build-team'), group(3, 'chat-7d1e'), group(4, 'workflow-run-x')],
    agentBusConferences: [
      { id: id(11), ownerAddressId: id(900), ownerAdminId: null, topic: 'Standup', purpose: '', status: 'open', maxMembers: 8, deadlineAt: '2099-01-01T00:00:00.000Z', createdAt: at, updatedAt: at, roomHead: emptyRoomHead() },
    ],
    agentScopes: [
      { id: id(21), scopeKey: 'project:x', kind: 'project', title: 'Project X', createdAt: at, updatedAt: at, roomHead: emptyRoomHead() },
      { id: id(22), scopeKey: 'host:h', kind: 'host', title: 'Host h', createdAt: at, updatedAt: at, roomHead: emptyRoomHead() },
    ],
  });
  open.push(memory.close);
  const rooms = new AgentRoomChat(memory.db, loadTestEnv(), testKeyring(), {} as AgentMessagingService);
  const ids = async (view: 'all' | 'live', filter?: 'groups' | 'projects') =>
    (await rooms.list({ adminId: 1 }, 0, view, undefined, filter)).rooms.map((room) => room.id).sort();
  return { ids };
}

describe('room list kind filter', () => {
  it('puts agent groups under Groups and scopes, conferences and chat- rooms under Projects, each room once', async () => {
    const { ids } = chat();
    const all = await ids('all');
    const groups = await ids('all', 'groups');
    const projects = await ids('all', 'projects');
    expect(groups).toEqual([id(1), id(2), id(4)]);
    expect(projects).toEqual([id(3), id(11), id(21), id(22)]);
    expect([...groups, ...projects].sort()).toEqual(all);
  });

  it('filters the live view before paging, with the built-in group always live', async () => {
    const { ids } = chat();
    expect(await ids('live', 'groups')).toEqual([id(1)]);
    expect(await ids('live', 'projects')).toEqual([]);
  });
});
